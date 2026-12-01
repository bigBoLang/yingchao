import { config } from '../config.js';
import {
  getRuntimeSettings,
  getResourceChannelStats,
  getSubject,
  getSubjectSearchState,
  listChannels,
  listResourcesForSubject,
  markSubjectSearched,
  now,
  upsertResource,
} from '../db.js';
import { dedupeLinks, runChannelSearches } from '../channels/index.js';
import { titleMatchScore, urlKeyFor } from '../channels/shared.js';
import { validateResources } from '../validator.js';
import type {
  Channel,
  ChannelSearchResult,
  CloudType,
  NormalizedLink,
  Resource,
  SearchQuery,
  SearchResponse,
  Subject,
} from '../types.js';

const MAX_RESOURCES = 80;
// 低于这个相关度基本是「同名不同片」或无关结果，直接不落库。
const RELEVANCE_THRESHOLD = 0.3;
// 公开索引里同一标题常见几十份分享，展示时按标题限制，避免刷屏。
const TITLE_COPY_LIMIT = 5;
// 新结果的可用性检测只占一小段预算，超时就让它在后台继续，不拖着页面。
const VALIDATE_BUDGET_MS = 1200;
const VALIDATE_LIMIT = 8;
// 首选渠道结果太少时，再用「备用源」（渠道配置 fallbackOnly）在后台补一轮。
const FALLBACK_MIN_RESULTS = 10;

// 同一个条目 + 网盘类型的检索只跑一次：详情页自动检索和用户点「重新检索」很容易重叠。
const inflight = new Map<string, Promise<SearchResponse>>();
// 正在后台补充资源的条目，避免同一部片被反复触发。
const enriching = new Set<string>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFallbackChannel(channel: Channel): boolean {
  return (channel.config as { fallbackOnly?: boolean } | undefined)?.fallbackOnly === true;
}

/** 同一标题的分享通常有几十份，排序后只留最靠前的几份。 */
function capByTitle<T extends { link: { title: string; url: string } }>(items: T[]): T[] {
  const counts = new Map<string, number>();
  return items.filter(({ link }) => {
    const key = (link.title || link.url).replace(/\s+/g, '').toLowerCase();
    const count = counts.get(key) || 0;
    if (count >= TITLE_COPY_LIMIT) return false;
    counts.set(key, count + 1);
    return true;
  });
}

async function validateWithinBudget(resources: Resource[]): Promise<void> {
  if (!resources.length) return;
  const job = validateResources(resources, 4).catch((error) => {
    console.warn('[search] 资源校验失败：', error);
  });
  await Promise.race([job, delay(VALIDATE_BUDGET_MS)]);
}

function selectLinks(
  results: ChannelSearchResult[],
  title: string,
  year?: string,
): Array<{ link: NormalizedLink; score: number }> {
  return capByTitle(
    dedupeLinks(results, title, { year })
      .filter((item) => item.score >= RELEVANCE_THRESHOLD)
      .sort((a, b) => b.score - a.score),
  ).slice(0, MAX_RESOURCES);
}

function persistLinks(
  subject: Subject,
  links: Array<{ link: NormalizedLink; score: number }>,
): Resource[] {
  return links.map(({ link, score }) =>
    upsertResource(link, {
      urlKey: urlKeyFor(link.url, link.password),
      subjectId: subject.id,
      query: subject.title,
      mediaType: subject.type,
      year: subject.year,
      matchScore: Math.round(score * 1000) / 1000,
    }),
  );
}

/**
 * 备用源补充：不阻塞当前请求，把结果写进数据库，用户下次刷新就能看到。
 * 公共节点通常要 10s 以上才返回，放在主链路里会明显拖慢详情页。
 */
async function enrichSubject(
  subject: Subject,
  cloudType: CloudType | 'all',
  channels: Channel[],
  searchCacheHours: number,
): Promise<void> {
  const key = `${subject.id}:${cloudType}`;
  if (enriching.has(key)) return;
  const state = getSubjectSearchState(subject.id);
  const staleAfter = Math.max(1, searchCacheHours) * 3600;
  const pending = channels.filter((channel) => {
    const prev = state.channels.find((item) => item.channelId === channel.id);
    return !prev || now() - prev.searchedAt >= staleAfter;
  });
  if (!pending.length) return;
  enriching.add(key);
  try {
    const query: SearchQuery = {
      title: subject.title,
      year: subject.year,
      type: subject.type,
      subjectId: subject.id,
      cloudType,
      maxResults: MAX_RESOURCES,
    };
    const results = await runChannelSearches(query, pending);
    const persisted = persistLinks(subject, selectLinks(results, subject.title, subject.year));
    for (const result of results) {
      markSubjectSearched(
        subject.id,
        result.channel.id,
        subject.title,
        !result.error,
        result.error || '',
      );
    }
    await validateResources(
      persisted.filter((resource) => resource.status === 'unknown').slice(0, VALIDATE_LIMIT),
      3,
    );
    console.log(`[search] 备用源补充「${subject.title}」：+${persisted.length} 条`);
  } catch (error) {
    console.warn('[search] 备用源补充失败：', error);
  } finally {
    enriching.delete(key);
  }
}

export async function searchSubjectResources(
  subject: Subject,
  opts: { force?: boolean; cloudType?: CloudType | 'all' } = {},
): Promise<SearchResponse> {
  const cloudType = opts.cloudType || 'quark';
  const key = `${subject.id}:${cloudType}`;
  const running = inflight.get(key);
  if (running) return running;
  const task = runSubjectSearch(subject, { ...opts, cloudType });
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    if (inflight.get(key) === task) inflight.delete(key);
  }
}

async function runSubjectSearch(
  subject: Subject,
  opts: { force?: boolean; cloudType?: CloudType | 'all' },
): Promise<SearchResponse> {
  const runtime = getRuntimeSettings();
  const cloudType = opts.cloudType || 'quark';
  const state = getSubjectSearchState(subject.id);
  const cachedResources = listResourcesForSubject(subject.id, cloudType, false);
  const age = state.lastSearchedAt > 0 ? now() - state.lastSearchedAt : Number.POSITIVE_INFINITY;
  // 渠道全部正常但确实没有资源时也算「搜过了」，否则每次打开详情页都会重新全量检索。
  const allChannelsOk = state.channels.length > 0 && state.channels.every((item) => item.ok);
  const fresh =
    state.lastSearchedAt > 0 &&
    age < runtime.searchCacheHours * 3600 &&
    (cachedResources.length > 0 || allChannelsOk);

  if (!opts.force && fresh) {
    return {
      query: subject.title,
      resources: cachedResources,
      channels: state.channels.map((channel) => ({
        channel:
          listChannels().find((item) => item.id === channel.channelId) ||
          ({
            id: channel.channelId,
            name: channel.channelId,
            type: 'http',
            baseUrl: '',
            enabled: true,
            priority: 999,
            config: {},
            lastOkAt: null,
            lastError: null,
            createdAt: 0,
            updatedAt: 0,
          } as ChannelSearchResult['channel']),
        links: [],
        error: channel.ok ? undefined : channel.error,
        ms: 0,
        linkCount: 0,
      })),
      channelStats: getResourceChannelStats(subject.id),
      cached: true,
      searchedAt: state.lastSearchedAt,
    };
  }

  const query: SearchQuery = {
    title: subject.title,
    year: subject.year,
    type: subject.type,
    subjectId: subject.id,
    cloudType,
    maxResults: MAX_RESOURCES,
  };
  const channels = listChannels(true);
  const primaryChannels = channels.filter((channel) => !isFallbackChannel(channel));
  const fallbackChannels = channels.filter(isFallbackChannel);
  const results = await runChannelSearches(query, primaryChannels);
  const deduped = dedupeLinks(results, subject.title, { year: subject.year });
  // 只保留标题确实相关的链接；搜索源在关键词命不中时经常返回频道里的无关内容。
  // 先按相关度排序再截断，否则会按渠道优先级把高分结果挤掉。
  const relevant = deduped
    .filter((item) => item.score >= RELEVANCE_THRESHOLD)
    .sort((a, b) => b.score - a.score);

  // 首选渠道结果太少时，后台用备用源补一轮；本次请求不等它。
  const enrichingNow = relevant.length < FALLBACK_MIN_RESULTS && fallbackChannels.length > 0;
  if (enrichingNow) {
    void enrichSubject(subject, cloudType, fallbackChannels, runtime.searchCacheHours);
  }

  const selected = capByTitle(relevant).slice(0, MAX_RESOURCES);
  const persisted = persistLinks(subject, selected);

  for (const result of results) {
    markSubjectSearched(
      subject.id,
      result.channel.id,
      subject.title,
      !result.error,
      result.error || '',
    );
  }

  // 新结果先同步检测一小批，让详情页立刻能显示有效/失效状态；超出预算的部分后台继续。
  const toCheck = persisted.filter((resource) => resource.status === 'unknown').slice(0, VALIDATE_LIMIT);
  await validateWithinBudget(toCheck);

  return {
    query: subject.title,
    resources: listResourcesForSubject(subject.id, cloudType, false),
    channels: results,
    channelStats: getResourceChannelStats(subject.id),
    cached: false,
    searchedAt: now(),
    enriching: enrichingNow,
  };
}

export async function searchOtherSubject(
  title: string,
  opts: { force?: boolean; cloudType?: CloudType | 'all'; year?: string; type?: string } = {},
): Promise<SearchResponse> {
  const query: SearchQuery = {
    title,
    year: opts.year,
    type: (opts.type as SearchQuery['type']) || '',
    cloudType: opts.cloudType || 'quark',
    maxResults: MAX_RESOURCES,
  };
  const results = await runChannelSearches(query, listChannels(true));
  const deduped = dedupeLinks(results, title, { year: opts.year });
  const resources: Resource[] = deduped
    .filter((item) => item.score >= RELEVANCE_THRESHOLD)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESOURCES)
    .map(({ link, score }) =>
      upsertResource(link, {
        urlKey: urlKeyFor(link.url, link.password),
        query: title,
        year: opts.year || '',
        mediaType: opts.type || '',
        matchScore: Math.round(score * 1000) / 1000,
      }),
    );
  if (resources.length) {
    await validateWithinBudget(resources.filter((item) => item.status === 'unknown').slice(0, VALIDATE_LIMIT));
  }
  return {
    query: title,
    resources,
    channels: results,
    channelStats: [],
    cached: false,
    searchedAt: now(),
  };
}

export async function getSubjectBundle(id: string): Promise<{
  subject: Subject | null;
  resources: Resource[];
  searchState: ReturnType<typeof getSubjectSearchState>;
  ttlHours: number;
}> {
  const subject = getSubject(id);
  const resources = subject ? listResourcesForSubject(subject.id, 'all', false) : [];
  return {
    subject,
    resources,
    searchState: getSubjectSearchState(id),
    ttlHours: config.searchCacheHours,
  };
}

export { titleMatchScore };
