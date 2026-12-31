import { config } from './config.js';
import { smartFetch } from './direct-fetch.js';
import {
  getCollectionSubjects,
  getCollectionTotal,
  getCollectionUpdatedAt,
  getSetting,
  getSubject,
  now,
  saveCollection,
  upsertSubject,
} from './db.js';
import type { CollectionItem, MediaType, Subject } from './types.js';

export type CollectionGroupKey = 'hot' | 'best' | 'genre' | 'list' | 'soon';

interface CollectionDef {
  title: string;
  subtitle: string;
  type: MediaType;
  count: number;
  group: CollectionGroupKey;
  /** 这个榜单自身的缓存时长；不填则用全局 collectionRefreshHours。 */
  ttlHours?: number;
  /** 有 tag 时走「选电影」接口，按豆瓣标签拉片单。 */
  tag?: string;
}

export const COLLECTION_GROUPS: Array<{
  key: CollectionGroupKey;
  title: string;
  subtitle: string;
}> = [
  { key: 'hot', title: '热榜', subtitle: '正在被讨论和追更的作品' },
  { key: 'best', title: '口碑榜', subtitle: '评分与时间筛出来的好片' },
  { key: 'genre', title: '分类榜', subtitle: '按地区和类型慢慢逛' },
  { key: 'list', title: '类型片单', subtitle: '按豆瓣评分排序的类别排行榜' },
  { key: 'soon', title: '即将上映', subtitle: '先收进待看，等资源出现' },
];

// 全部都是 2026-12 实测可用的 rexxar collection key。
// 注意 movie_coming_soon / movie_animation / movie_documentary / tv_british 已经 404。
export const COLLECTIONS: Record<string, CollectionDef> = {
  movie_showing: {
    title: '正在热映',
    subtitle: '大银幕上的新鲜故事',
    type: 'movie',
    count: 30,
    group: 'hot',
    ttlHours: 3,
  },
  movie_real_time_hotest: {
    title: '实时热门电影',
    subtitle: '此刻大家正在看的电影',
    type: 'movie',
    count: 10,
    group: 'hot',
    ttlHours: 1,
  },
  tv_real_time_hotest: {
    title: '实时热门剧集',
    subtitle: '此刻大家正在追的剧',
    type: 'tv',
    count: 10,
    group: 'hot',
    ttlHours: 1,
  },
  tv_hot: {
    title: '热门剧集',
    subtitle: '最近大家都在追',
    type: 'tv',
    count: 48,
    group: 'hot',
    ttlHours: 3,
  },
  movie_weekly_best: {
    title: '一周口碑榜',
    subtitle: '本周观众选出的好片',
    type: 'movie',
    count: 10,
    group: 'best',
    ttlHours: 12,
  },
  tv_chinese_best_weekly: {
    title: '华语口碑剧集周榜',
    subtitle: '本周华语剧集里最值得看的',
    type: 'tv',
    count: 10,
    group: 'best',
    ttlHours: 12,
  },
  tv_global_best_weekly: {
    title: '全球口碑剧集周榜',
    subtitle: '本周海外剧集口碑精选',
    type: 'tv',
    count: 10,
    group: 'best',
    ttlHours: 12,
  },
  movie_top250: {
    title: '豆瓣电影 Top 250',
    subtitle: '时间验证过的经典',
    type: 'movie',
    count: 250,
    group: 'best',
    ttlHours: 24,
  },
  tv_domestic: {
    title: '国产剧集',
    subtitle: '华语剧集精选',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_american: {
    title: '欧美剧集',
    subtitle: '来自大洋彼岸的故事',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_japanese: {
    title: '日剧',
    subtitle: '日式日常与悬疑',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_korean: {
    title: '韩剧',
    subtitle: '最近热度很高的韩剧',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_variety_show: {
    title: '综艺',
    subtitle: '真人秀、脱口秀与音乐现场',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_documentary: {
    title: '纪录片',
    subtitle: '真实世界值得被记录',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  tv_animation: {
    title: '动画剧集',
    subtitle: '番剧与动画作品',
    type: 'tv',
    count: 50,
    group: 'genre',
    ttlHours: 24,
  },
  list_horror: {
    title: '恐怖片榜',
    subtitle: '高分与热门恐怖片',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '恐怖',
  },
  list_disaster: {
    title: '灾难片榜',
    subtitle: '天灾人祸与末日求生',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '灾难',
  },
  list_mystery: {
    title: '悬疑片榜',
    subtitle: '反转、烧脑与真相',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '悬疑',
  },
  list_crime: {
    title: '犯罪片榜',
    subtitle: '罪案、黑帮与人性',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '犯罪',
  },
  list_scifi: {
    title: '科幻片榜',
    subtitle: '太空、未来与想象力',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '科幻',
  },
  list_comedy: {
    title: '喜剧片榜',
    subtitle: '轻松一下，笑出来',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '喜剧',
  },
  list_action: {
    title: '动作片榜',
    subtitle: '追车、枪战与硬汉',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '动作',
  },
  list_romance: {
    title: '爱情片榜',
    subtitle: '心动、遗憾与重逢',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '爱情',
  },
  list_animation: {
    title: '动画片榜',
    subtitle: '动画电影与剧场版',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '动画',
  },
  list_war: {
    title: '战争片榜',
    subtitle: '战场、历史与代价',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '战争',
  },
  list_fantasy: {
    title: '奇幻片榜',
    subtitle: '魔法、异世界与冒险',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '奇幻',
  },
  list_adventure: {
    title: '冒险片榜',
    subtitle: '远行、寻宝与未知',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '冒险',
  },
  list_documentary: {
    title: '纪录片单',
    subtitle: '真实世界比电影更离奇',
    type: 'movie',
    count: 20,
    group: 'list',
    ttlHours: 24,
    tag: '纪录片',
  },
  movie_soon: {
    title: '即将上映',
    subtitle: '还没上，但可以先收藏',
    type: 'movie',
    count: 20,
    group: 'soon',
    ttlHours: 6,
  },
};

/** 首页默认展示的榜单；用户可以在设置里增减和排序。 */
export const HOME_SECTION_KEYS = [
  'movie_showing',
  'tv_real_time_hotest',
  'movie_weekly_best',
  'tv_chinese_best_weekly',
  'movie_top250',
  'tv_domestic',
  'list_horror',
  'list_disaster',
];

const MAX_HOME_SECTIONS = 16;
const HOME_SECTIONS_SETTING = 'home_sections';

let lastRequestAt = 0;
let queue: Promise<void> = Promise.resolve();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Douban 对频率比较敏感，这里用轻量串行队列控制请求间隔。 */
function schedule<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = Math.max(0, 140 - (Date.now() - lastRequestAt));
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      lastRequestAt = Date.now();
    }
  });
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function doubanFetch(url: string, timeoutMs = 12000): Promise<Response> {
  const response = await smartFetch(url, {
    headers: {
      'User-Agent': config.userAgent,
      Referer: 'https://movie.douban.com/',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`豆瓣接口 ${response.status}`);
  }
  return response;
}

function parseCardSubtitle(card: string | undefined): {
  year: string;
  countries: string[];
  genres: string[];
  directors: string[];
  actors: string[];
} {
  if (!card) return { year: '', countries: [], genres: [], directors: [], actors: [] };
  const parts = card.split(' / ');
  const year = parts[0]?.match(/\d{4}/)?.[0] || '';
  const countries = (parts[1] || '').split(/\s+/).filter(Boolean);
  const genres = (parts[2] || '').split(/\s+/).filter(Boolean);
  const directors = (parts[3] || '').split(/\s+/).filter(Boolean);
  const actors = (parts[4] || '').split(/\s+/).filter(Boolean);
  return { year, countries, genres, directors, actors };
}

function normalizeCollectionItem(raw: Record<string, any>): CollectionItem {
  const parsed = parseCardSubtitle(raw.card_subtitle);
  const rating = raw.rating || {};
  const cover = raw.cover_url || raw.pic?.large || raw.pic?.normal || raw.cover?.url || '';
  const type: MediaType = raw.type === 'tv' || raw.subtype === 'tv' ? 'tv' : 'movie';
  return {
    id: String(raw.id),
    type,
    title: String(raw.title || ''),
    originalTitle: '',
    year: String(raw.year || parsed.year || ''),
    poster: cover,
    rating: Number(rating.value || 0),
    ratingCount: Number(rating.count || 0),
    genres: parsed.genres,
    countries: parsed.countries,
    directors: parsed.directors,
    actors: parsed.actors,
    aka: [],
    intro: String(raw.description || raw.comment || ''),
    episodes: 0,
    episodesInfo: String(raw.episodes_info || ''),
    duration: '',
    pubdate: [],
    rank: raw.rank == null ? null : Number(raw.rank),
    detailFetchedAt: 0,
  };
}

export async function fetchCollection(
  key: string,
  opts: { start?: number; count?: number; persist?: boolean } = {},
): Promise<{ items: CollectionItem[]; total: number }> {
  const def = COLLECTIONS[key];
  if (!def) throw new Error(`未知的豆瓣榜单：${key}`);
  const start = opts.start || 0;
  const count = Math.min(250, opts.count || def.count);

  let url: string;
  if (def.tag) {
    // 片单走「选电影」接口：按豆瓣标签取高分/热门条目（sort=T 综合排序）。
    const params = new URLSearchParams({
      refresh: '0',
      start: String(start),
      count: String(count),
      selected_categories: '{}',
      uncollect: 'false',
      tags: def.tag,
      sort: 'S',
    });
    url = `https://m.douban.com/rexxar/api/v2/${def.type}/recommend?${params.toString()}`;
  } else {
    url = `https://m.douban.com/rexxar/api/v2/subject_collection/${key}/items?start=${start}&count=${count}`;
  }

  const response = await schedule(() => doubanFetch(url));
  const data = (await response.json()) as {
    subject_collection_items?: Record<string, any>[];
    items?: Record<string, any>[];
    total?: number;
  };
  const rawItems = def.tag
    ? (data.items || []).filter(
        (item) => item.item_type === def.type && /^\d+$/.test(String(item.id || '')),
      )
    : data.subject_collection_items || [];
  const items = rawItems
    .map(normalizeCollectionItem)
    .filter((item) => item.id && item.title);
  // 标签片单接口返回的 total 是豆瓣全库匹配数（常被截到 501），
  // 不是这个 20 部小榜单的长度，所以用实际条数，避免卡片上「共 501 部」却只列 20 部。
  const total = def.tag ? items.length : Number(data.total || items.length);
  if (opts.persist !== false && start === 0) {
    saveCollection(key, items, total);
  }
  return { items, total };
}

export async function refreshAllCollections(
  onProgress?: (key: string, count: number, error?: string) => void,
): Promise<void> {
  for (const key of Object.keys(COLLECTIONS)) {
    try {
      const result = await fetchCollection(key, { count: COLLECTIONS[key].count });
      onProgress?.(key, result.items.length);
    } catch (error) {
      onProgress?.(key, 0, error instanceof Error ? error.message : String(error));
    }
  }
}

export async function ensureCollection(key: string, maxAgeHours: number): Promise<Subject[]> {
  const def = COLLECTIONS[key];
  const ttlHours = def?.ttlHours ?? maxAgeHours;
  const updatedAt = getCollectionUpdatedAt(key);
  if (now() - updatedAt > ttlHours * 3600) {
    try {
      await fetchCollection(key, { count: def?.count || 30 });
    } catch (error) {
      console.error(`[douban] 刷新榜单 ${key} 失败：`, error);
    }
  }
  return getCollectionSubjects(key, 30);
}

/** 首页要展示哪些榜单：读设置 → 过滤失效 key → 兜底默认值。 */
export function getHomeSectionKeys(): string[] {
  const saved = getSetting<string[]>(HOME_SECTIONS_SETTING);
  // 没保存过设置才用默认值；显式保存空数组表示首页不展示榜单。
  if (saved === undefined) return HOME_SECTION_KEYS.slice(0, MAX_HOME_SECTIONS);
  const keys = Array.isArray(saved) ? saved.filter((key) => COLLECTIONS[key]) : [];
  return keys.slice(0, MAX_HOME_SECTIONS);
}

export function normalizeHomeSectionKeys(input: unknown): string[] | null {
  if (!Array.isArray(input)) return null;
  const keys: string[] = [];
  for (const value of input) {
    const key = String(value);
    if (!COLLECTIONS[key] || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= MAX_HOME_SECTIONS) break;
  }
  return keys;
}

export { HOME_SECTIONS_SETTING, MAX_HOME_SECTIONS };

interface SectionShape {
  key: string;
  title: string;
  subtitle: string;
  type: MediaType;
  items: Subject[];
  /** 豆瓣榜单总数；缓存里没有时退回本地条目数。 */
  total: number;
}

async function buildSections(keys: string[]): Promise<SectionShape[]> {
  const result: SectionShape[] = [];
  for (const key of keys) {
    const items = await ensureCollection(key, config.collectionRefreshHours);
    const def = COLLECTIONS[key];
    if (items.length) {
      result.push({
        key,
        title: def.title,
        subtitle: def.subtitle,
        type: def.type,
        items,
        total: getCollectionTotal(key) || items.length,
      });
    }
  }
  return result;
}

export async function getHomeSections(): Promise<SectionShape[]> {
  return buildSections(getHomeSectionKeys());
}

/** 全部榜单，按组返回，供 /charts 页面使用。 */
export async function getChartGroups(): Promise<
  Array<{
    key: CollectionGroupKey;
    title: string;
    subtitle: string;
    sections: SectionShape[];
  }>
> {
  const groups = [];
  for (const group of COLLECTION_GROUPS) {
    const keys = Object.keys(COLLECTIONS).filter((key) => COLLECTIONS[key].group === group.key);
    const sections = await buildSections(keys);
    if (sections.length) groups.push({ ...group, sections });
  }
  return groups;
}

export function collectionCatalog() {
  return {
    groups: COLLECTION_GROUPS,
    defs: COLLECTIONS,
    homeSections: getHomeSectionKeys(),
    maxHomeSections: MAX_HOME_SECTIONS,
  };
}

interface SuggestItem {
  id: string;
  title: string;
  year?: string;
  type?: string;
  img?: string;
  sub_title?: string;
}

export async function searchSubjects(
  query: string,
  limit = 12,
): Promise<Subject[]> {
  const q = query.trim();
  if (!q) return [];
  const url = `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`;
  const response = await schedule(() => doubanFetch(url));
  const raw = (await response.json()) as SuggestItem[];
  const filtered = raw
    .filter((item) => item.id && item.title && (item.type === 'movie' || item.type === 'tv'))
    .slice(0, Math.min(20, limit));

  const results: Subject[] = filtered.map((item) => ({
    id: item.id,
    type: item.type === 'tv' ? 'tv' : 'movie',
    title: item.title,
    originalTitle: item.sub_title || '',
    year: item.year || '',
    poster: item.img || '',
    rating: 0,
    ratingCount: 0,
    genres: [],
    countries: [],
    directors: [],
    actors: [],
    aka: [],
    intro: '',
    episodes: 0,
    episodesInfo: '',
    duration: '',
    pubdate: [],
    rank: null,
    detailFetchedAt: 0,
  }));

  // 用已有缓存补全评分，缺失的少量结果并发抓详情；搜索页不必等待全部。
  const enriched = await Promise.allSettled(
    results.map(async (subject) => {
      const cached = getSubject(subject.id);
      if (cached?.detailFetchedAt && now() - cached.detailFetchedAt < 86400 * 7) {
        return { ...cached, type: subject.type } as Subject;
      }
      try {
        return await fetchSubjectDetail(subject.id, subject.type, false);
      } catch {
        return subject;
      }
    }),
  );
  return enriched.map((item, index) =>
    item.status === 'fulfilled' ? item.value : results[index],
  );
}

export async function fetchSubjectDetail(
  id: string,
  type: MediaType,
  persist = true,
): Promise<Subject> {
  const endpoint = `https://m.douban.com/rexxar/api/v2/${type}/${id}`;
  const response = await schedule(() => doubanFetch(endpoint));
  const raw = (await response.json()) as Record<string, any>;
  const rating = raw.rating || {};
  const details: Subject = {
    id: String(raw.id || id),
    type: (raw.type === 'tv' || raw.is_tv ? 'tv' : type) as MediaType,
    title: String(raw.title || ''),
    originalTitle: String(raw.original_title || ''),
    year: String(raw.year || ''),
    poster: String(raw.cover_url || raw.pic?.large || raw.pic?.normal || ''),
    rating: Number(rating.value || 0),
    ratingCount: Number(rating.count || 0),
    genres: Array.isArray(raw.genres) ? raw.genres.map(String) : [],
    countries: Array.isArray(raw.countries) ? raw.countries.map(String) : [],
    directors: Array.isArray(raw.directors)
      ? raw.directors.map((d: { name?: string }) => String(d.name || '')).filter(Boolean)
      : [],
    actors: Array.isArray(raw.actors)
      ? raw.actors.slice(0, 20).map((a: { name?: string }) => String(a.name || '')).filter(Boolean)
      : [],
    aka: Array.isArray(raw.aka) ? raw.aka.map(String) : [],
    intro: String(raw.intro || ''),
    episodes: Number(raw.episodes_count || 0),
    episodesInfo: String(raw.episodes_info || ''),
    duration: Array.isArray(raw.durations) ? String(raw.durations[0] || '') : '',
    pubdate: Array.isArray(raw.pubdate) ? raw.pubdate.map(String) : [],
    rank: null,
    detailFetchedAt: now(),
  };
  if (persist) upsertSubject(details);
  return details;
}

export async function ensureSubjectDetail(
  id: string,
  requestedType?: MediaType | '',
): Promise<Subject | null> {
  const cached = getSubject(id);
  if (cached?.detailFetchedAt && now() - cached.detailFetchedAt < config.metadataCacheHours * 3600) {
    return cached;
  }
  const type: MediaType | '' =
    requestedType || (cached?.type as MediaType | undefined) || '';
  const candidates: MediaType[] = type ? [type] : ['movie', 'tv'];
  for (const candidate of candidates) {
    try {
      const detail = await fetchSubjectDetail(id, candidate, true);
      if (detail.title) return detail;
    } catch {
      // 尝试另一种类型
    }
  }
  return cached;
}

export function posterProxy(url: string): string {
  if (!url) return '';
  return `/api/image?url=${encodeURIComponent(url)}`;
}
