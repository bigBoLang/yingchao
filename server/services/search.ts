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
import {
  canonicalizeUrl,
  normalizeText,
  titleMatchScore,
  urlKeyFor,
} from '../channels/shared.js';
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
// 同步检测之后，剩下的「未检测」链接继续在后台检测；前端会轮询刷新状态。
const BACKGROUND_VALIDATE_LIMIT = 24;
// 首选渠道结果太少时，再用「备用源」（渠道配置 fallbackOnly）在后台补一轮。
const FALLBACK_MIN_RESULTS = 10;

// 同一个条目 + 网盘类型的检索只跑一次：详情页自动检索和用户点「重新检索」很容易重叠。
const inflight = new Map<string, Promise<SearchResponse>>();
// 正在后台补充资源的条目，避免同一部片被反复触发。
const enriching = new Set<string>();
const expanding = new Set<string>();
const backgroundChecking = new Set<string>();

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

interface SearchVariant {
  text: string;
  /**
   * 截短后的「主标题」变体（冒号前那一段）。
   * 「饥饿游戏：收获日出」→「饥饿游戏」这种词很宽，容易把整个系列都带回来，
   * 所以还要用副标题关键词再过滤一遍；原名/又名是完整片名，不需要。
   */
  broad: boolean;
}

const VARIANT_STOPWORDS = new Set([
  'the',
  'and',
  'of',
  'for',
  'with',
  'part',
  'chapter',
  'season',
  'movie',
  'film',
]);

/** 从条目元数据里提取少量「更短 / 原名」检索词，用于结果偏少时补充召回。 */
function searchVariants(subject: Subject): SearchVariant[] {
  const primary = subject.title.trim();
  const seen = new Set<string>([primary.toLowerCase()]);
  const out: SearchVariant[] = [];
  const add = (value: string | undefined, broad: boolean) => {
    const text = (value || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ text, broad });
  };
  // 「沙丘2：救世主」这类标题，主标题往往才是资源站使用的关键词。
  add(primary.split(/[：:]/)[0], true);
  add(subject.originalTitle, false);
  for (const name of subject.aka || []) {
    if (out.length >= 2) break;
    add(name, false);
  }
  return out.slice(0, 2);
}

/** 冒号后的副标题关键词，用来收紧「主标题」变体的结果。 */
function subtitleTokens(subject: Subject): string[] {
  const tokens = new Set<string>();
  const collect = (value: string) => {
    const parts = value.split(/[：:]/);
    if (parts.length < 2) return;
    const tail = parts.slice(1).join(' ');
    const whole = normalizeText(tail);
    if (whole.length >= 2) tokens.add(whole);
    for (const raw of tail.split(/[\s·・,，、/&]+/)) {
      const token = normalizeText(raw);
      if (token.length >= 2 && !VARIANT_STOPWORDS.has(token)) tokens.add(token);
    }
  };
  collect(subject.title);
  collect(subject.originalTitle || '');
  return [...tokens];
}

/**
 * 宽变体（主标题）的结果必须能对上副标题，否则「饥饿游戏」会把
 * 前作、外传、整个系列合集全都扫进来。带序号的短标题（如「沙丘2」）
 * 本身已经够具体，不再额外要求。
 */
function variantLinkAllowed(
  link: NormalizedLink,
  variant: SearchVariant,
  tokens: string[],
): boolean {
  if (!variant.broad) return true;
  if (/\d$/.test(normalizeText(variant.text))) return true;
  if (!tokens.length) return true;
  const title = normalizeText(link.title);
  return tokens.some((token) => title.includes(token));
}

function mergeScoredLinks(
  target: Map<string, { link: NormalizedLink; score: number }>,
  items: Array<{ link: NormalizedLink; score: number }>,
): void {
  for (const item of items) {
    const key = canonicalizeUrl(item.link.url) || urlKeyFor(item.link.url, item.link.password);
    const existing = target.get(key);
    if (!existing) {
      target.set(key, item);
      continue;
    }
    if (item.score > existing.score) {
      target.set(key, item);
      continue;
    }
    if (item.score === existing.score) {
      const quality = (link: NormalizedLink) =>
        (link.title ? 2 : 0) + (link.password ? 1 : 0) + (link.note ? 1 : 0);
      if (quality(item.link) > quality(existing.link)) target.set(key, item);
    }
  }
}

/** 同步预算之外的未检测链接继续在后台检测，前端轮询即可看到状态变化。 */
function startBackgroundValidation(key: string, resources: Resource[]): void {
  if (!resources.length || backgroundChecking.has(key)) return;
  backgroundChecking.add(key);
  void validateResources(resources, 3)
    .catch((error) => console.warn('[search] 后台链接检测失败：', error))
    .finally(() => backgroundChecking.delete(key));
}

/**
 * 别名补充：标题直接命中太少时，用「主标题 / 原名 / 又名」再搜一轮。
 * 不阻塞当前请求，结果写库后由前端轮询展示。
 */
async function expandSubject(
  subject: Subject,
  cloudType: CloudType | 'all',
  channels: Channel[],
): Promise<void> {
  const key = `${subject.id}:${cloudType}`;
  if (expanding.has(key)) return;
  const variants = searchVariants(subject);
  if (!variants.length) return;
  expanding.add(key);
  try {
    const tokens = subtitleTokens(subject);
    const searches = await Promise.all(
      variants.map((variant) =>
        runChannelSearches(
          {
            title: variant.text,
            year: subject.year,
            type: subject.type,
            subjectId: subject.id,
            cloudType,
            maxResults: MAX_RESOURCES,
          },
          channels,
        ),
      ),
    );
    const merged = new Map<string, { link: NormalizedLink; score: number }>();
    variants.forEach((variant, index) => {
      const items = dedupeLinks(searches[index], variant.text, { year: subject.year }).filter(
        (item) => variantLinkAllowed(item.link, variant, tokens),
      );
      mergeScoredLinks(merged, items);
    });
    // 同一个链接可能被主标题和变体同时命中，取较高分，避免把已有的高分降下来。
    const scored = [...merged.values()]
      .map((item) => ({
        ...item,
        score: Math.max(item.score, titleMatchScore(subject.title, item.link.title, subject.year)),
      }))
      .filter((item) => item.score >= RELEVANCE_THRESHOLD)
      .sort((a, b) => b.score - a.score);
    const persisted = persistLinks(subject, capByTitle(scored).slice(0, MAX_RESOURCES));
    await validateResources(
      persisted.filter((resource) => resource.status === 'unknown').slice(0, VALIDATE_LIMIT),
      3,
    );
    startBackgroundValidation(
      `${key}:expand`,
      persisted
        .filter((resource) => resource.status === 'unknown')
        .slice(VALIDATE_LIMIT, VALIDATE_LIMIT + BACKGROUND_VALIDATE_LIMIT),
    );
    console.log(
      `[search] 别名补充「${subject.title}」(${variants.map((item) => item.text).join(' / ')})：+${persisted.length} 条`,
    );
  } catch (error) {
    console.warn('[search] 别名补充失败：', error);
  } finally {
    expanding.delete(key);
  }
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
    startBackgroundValidation(
      `${key}:fallback`,
      persisted
        .filter((resource) => resource.status === 'unknown')
        .slice(VALIDATE_LIMIT, VALIDATE_LIMIT + BACKGROUND_VALIDATE_LIMIT),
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
  // 目前只做夸克：忽略调用方传入的云盘类型，缓存 key 也统一成 quark。
  const cloudType: CloudType = 'quark';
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
  const cloudType: CloudType = 'quark';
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

  // 首选渠道结果太少时，后台用备用源 / 别名再补一轮；本次请求不等它。
  const enrichingNow = relevant.length < FALLBACK_MIN_RESULTS && fallbackChannels.length > 0;
  if (enrichingNow) {
    void enrichSubject(subject, cloudType, fallbackChannels, runtime.searchCacheHours);
  }
  const expandingNow = relevant.length < FALLBACK_MIN_RESULTS && searchVariants(subject).length > 0;
  if (expandingNow) {
    void expandSubject(subject, cloudType, primaryChannels);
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
  startBackgroundValidation(
    `${subject.id}:${cloudType}:primary`,
    persisted
      .filter((resource) => resource.status === 'unknown')
      .slice(VALIDATE_LIMIT, VALIDATE_LIMIT + BACKGROUND_VALIDATE_LIMIT),
  );

  return {
    query: subject.title,
    resources: listResourcesForSubject(subject.id, cloudType, false),
    channels: results,
    channelStats: getResourceChannelStats(subject.id),
    cached: false,
    searchedAt: now(),
    enriching: enrichingNow,
    expanding: expandingNow,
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
