import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { assertPublicUrl } from './net-guard.js';
import {
  COLLECTIONS,
  ensureCollection,
  ensureSubjectDetail,
  fetchCollection,
  posterProxy,
  searchSubjects,
} from './douban.js';
import { getSubjectBundle, searchSubjectResources } from './services/search.js';
import {
  parseMobileShare,
  resolveMobileFilePlay,
  resolveMobileShare,
} from './mobile.js';
import { getCollectionSubjects } from './db.js';
import {
  parseQuarkShare,
  resolveQuarkFileDownload,
  resolveQuarkShare,
  signPlayUrl,
} from './quark.js';
import type { Resource, Subject } from './types.js';

/**
 * TVBox 协议接口（苹果CMS JSON 格式）。
 *
 * 端点：
 *   GET /tvbox/config          → 可直接导入 TVBox 的订阅配置 JSON
 *   GET /tvbox/vod?ac=list     → 分类列表
 *   GET /tvbox/vod?ac=detail&t=<分类>&pg=<页>   → 榜单分页
 *   GET /tvbox/vod?ac=detail&wd=<关键词>        → 搜索
 *   GET /tvbox/vod?ac=detail&ids=<条目id>       → 详情（含播放地址）
 *
 * 播放地址统一使用影巢本机的 /api/play/:token 代理直链，
 * 夸克走“转存 → 直链 → 代理”，移动云盘走 HLS/直链代理，均可直接播。
 */

const PAGE_SIZE = 24;

/** 分类顺序与豆瓣榜单一致，type_id 直接用榜单 key。 */
const TVBOX_CLASSES = [
  { type_id: 'movie_showing', type_name: '正在热映' },
  { type_id: 'movie_weekly_best', type_name: '一周口碑榜' },
  { type_id: 'movie_top250', type_name: '电影Top250' },
  { type_id: 'tv_hot', type_name: '热门剧集' },
  { type_id: 'tv_domestic', type_name: '国产剧集' },
  { type_id: 'tv_american', type_name: '欧美剧集' },
] as const;

const CLOUD_LABELS: Record<string, string> = {
  quark: '夸克',
  mobile: '移动云盘',
  baidu: '百度',
  aliyun: '阿里云盘',
  uc: 'UC',
  xunlei: '迅雷',
  '123': '123云盘',
  '115': '115',
  tianyi: '天翼',
  pikpak: 'PikPak',
  guangya: '光亚',
  magnet: '磁力',
  ed2k: '电驴',
  other: '其他',
};

const DIRECT_VIDEO_RE = /\.(mp4|mkv|mov|m4v|webm|ts|flv|avi|m3u8)(\?|$)/i;

/** 根据请求来源生成对 TVBox 可访问的绝对地址（含协议与端口）。 */
function buildBaseUrl(request: FastifyRequest): string {
  const protocol = String(request.headers['x-forwarded-proto'] || 'http');
  let host = String(request.headers.host || `127.0.0.1:${config.port}`);
  if (config.playProxyMode === 'direct' && config.publicIp) {
    host = `${config.publicIp}:${config.port}`;
  }
  return `${protocol}://${host}`;
}

function abs(base: string, path: string): string {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`;
}

function ratingText(subject: Subject): string {
  const parts: string[] = [];
  if (subject.year) parts.push(subject.year);
  if (subject.rating > 0) parts.push(`${subject.rating.toFixed(1)}分`);
  if (subject.episodes > 0) parts.push(`${subject.episodes}集`);
  return parts.join(' · ');
}

/** 把影巢条目转成 TVBox 列表条目（苹果CMS 字段名）。 */
function toVodItem(subject: Subject, base: string, typeName = ''): Record<string, unknown> {
  return {
    vod_id: subject.id,
    vod_name: subject.title,
    vod_pic: abs(base, posterProxy(subject.poster)),
    vod_remarks: ratingText(subject),
    vod_year: subject.year,
    vod_score: subject.rating > 0 ? subject.rating.toFixed(1) : '',
    type_name: typeName,
    vod_play_from: '',
    vod_play_url: '',
  };
}

/** 详情页条目：带简介、演职员与播放地址。 */
function toVodDetail(subject: Subject, base: string, playUrl: string): Record<string, unknown> {
  return {
    ...toVodItem(subject, base),
    vod_actor: subject.actors.slice(0, 10).join(','),
    vod_director: subject.directors.join(','),
    vod_area: subject.countries.join(','),
    vod_lang: subject.countries.join(','),
    vod_content: subject.intro,
    vod_play_from: '影巢',
    vod_play_url: playUrl,
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 按可用性排序资源：有效优先，其次未知/受限，最后失效；同状态按匹配度降序。 */
function sortResources(resources: Resource[]): Resource[] {
  const rank: Record<string, number> = { valid: 0, unknown: 1, locked: 2, invalid: 3 };
  return [...resources].sort(
    (a, b) =>
      (rank[a.status] ?? 4) - (rank[b.status] ?? 4) || b.matchScore - a.matchScore,
  );
}

/** 解析单个资源为可播放的代理直链；无法解析时返回 null。 */
async function resolveResourcePlayUrl(
  resource: Resource,
  base: string,
): Promise<string | null> {
  // 夸克：先列分享里的视频文件，再转存并取直链（走本机播放代理）。
  // TVBox 的播放地址统一单流（token 打 single 标记），播放代理不拆并发分片，
  // 兼容手机/盒子上的 ExoPlayer、WebView 等播放器。
  if (parseQuarkShare(resource.url, resource.password)) {
    const resolved = await resolveQuarkShare(resource.url, resource.password);
    const file = resolved.files.find((item) => item.fid) || resolved.files[0];
    if (!file) return null;
    const play = await resolveQuarkFileDownload({
      shareUrl: resource.url,
      password: resource.password,
      fid: file.fid,
      name: file.name,
      size: file.size,
      meta: {
        title: resource.title,
        fileName: file.name,
        subjectId: resource.subjectId || undefined,
      },
      single: true,
      // TV 转码线路优先 1080p：手机/盒子的播放器基本都能硬解；
      // 4K HEVC/HDR 原画留给电脑端。
      tvResolution: 'high',
    });
    console.log(
      `[tvbox] 夸克解析 ${(resource.title || '').slice(0, 24)} driver=${play.driver} line=${play.line} res=${play.resolution || '-'} url=${play.proxyUrl.slice(0, 70)}`,
    );
    return abs(base, play.proxyUrl);
  }
  // 移动云盘：取第一个可在线播放的视频文件。
  if (parseMobileShare(resource.url, resource.password)) {
    const resolved = await resolveMobileShare(resource.url, resource.password);
    const file = resolved.files.find((item) => item.fid) || resolved.files[0];
    if (!file) return null;
    const play = await resolveMobileFilePlay({
      shareUrl: resource.url,
      password: resource.password,
      fid: file.fid,
      single: true,
    });
    return abs(base, play.proxyUrl);
  }
  // 直链视频：直接代理，防止内网地址被利用。
  if (/^https?:\/\//i.test(resource.url) && DIRECT_VIDEO_RE.test(resource.url)) {
    if (!config.allowPrivateHosts) {
      try {
        await assertPublicUrl(resource.url);
      } catch {
        return null;
      }
    }
    return abs(base, signPlayUrl(resource.url, '', 6 * 3600, undefined, undefined, true));
  }
  return null;
}

function playLabel(resource: Resource): string {
  const name = (resource.title || resource.note || '资源')
    .replace(/\.[a-z0-9]+$/i, '')
    .slice(0, 40);
  const cloud = CLOUD_LABELS[resource.cloudType] || resource.cloudType;
  return `${name}【${cloud}】`;
}

/** 解析一批资源，最多成功 max 条，全部并行。 */
async function resolvePlayUrls(
  resources: Resource[],
  base: string,
  max = 3,
): Promise<string> {
  const candidates = sortResources(resources).slice(0, 8);
  const results = await Promise.allSettled(
    candidates.map((resource) => resolveResourcePlayUrl(resource, base)),
  );
  const rows: string[] = [];
  for (let index = 0; index < candidates.length && rows.length < max; index++) {
    const result = results[index];
    if (result.status === 'fulfilled' && result.value) {
      rows.push(`${playLabel(candidates[index])}$${result.value}`);
    }
  }
  return rows.join('$$$');
}

function classList() {
  return {
    class: TVBOX_CLASSES.map((item) => ({ ...item })),
  };
}

function emptyList(msg = '数据列表') {
  return { code: 1, msg, page: 1, pagecount: 0, limit: String(PAGE_SIZE), total: 0, list: [] };
}

/** 榜单分页列表。 */
async function listCollection(key: string, page: number, base: string) {
  const def = COLLECTIONS[key as keyof typeof COLLECTIONS];
  if (!def) return emptyList('未知分类');
  const safePage = Math.max(1, page || 1);
  let items: Subject[] = [];
  let total = 0;
  try {
    const result = await fetchCollection(key as keyof typeof COLLECTIONS, {
      start: (safePage - 1) * PAGE_SIZE,
      count: PAGE_SIZE,
    });
    items = result.items;
    total = Number(result.total || 0);
  } catch {
    // 豆瓣不可用时退回本地缓存（首页缓存 30 条，翻页时不足的部分自然为空）。
    const cached = getCollectionSubjects(key as keyof typeof COLLECTIONS, safePage * PAGE_SIZE);
    items = cached.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
    total = cached.length;
  }
  const typeName = def.title;
  return {
    code: 1,
    msg: '数据列表',
    page: safePage,
    pagecount: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    limit: String(PAGE_SIZE),
    total,
    list: items.map((item) => toVodItem(item, base, typeName)),
  };
}

/** 无分类参数时的综合列表：各榜单首页混合，供部分客户端兜底。 */
async function mixedList(base: string) {
  const sections = await Promise.allSettled(
    TVBOX_CLASSES.map((item) => ensureCollection(item.type_id, config.collectionRefreshHours)),
  );
  const items: Subject[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    if (section.status !== 'fulfilled') continue;
    for (const subject of section.value) {
      if (!seen.has(subject.id)) {
        seen.add(subject.id);
        items.push(subject);
      }
    }
  }
  return {
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1,
    limit: String(PAGE_SIZE),
    total: items.length,
    list: items.slice(0, PAGE_SIZE).map((item) => toVodItem(item, base)),
  };
}

/** 豆瓣搜索，转成列表格式。 */
async function searchList(query: string, base: string) {
  const q = (query || '').trim();
  if (!q) return emptyList('请输入关键词');
  const items = await searchSubjects(q, 16);
  return {
    code: 1,
    msg: '搜索结果',
    page: 1,
    pagecount: 1,
    limit: String(PAGE_SIZE),
    total: items.length,
    list: items.map((item) => toVodItem(item, base)),
  };
}

/** 详情：豆瓣条目 + 网盘资源 → 播放地址列表。 */
async function detailList(id: string, base: string) {
  const subject = await ensureSubjectDetail(id);
  if (!subject) return { code: 0, msg: '没有找到这个条目', list: [] };

  let bundle = await getSubjectBundle(subject.id);
  if (bundle.resources.length === 0) {
    // 首次进入详情时后台触发资源检索，最多等 12 秒；
    // 超时则先返回空播放源，用户稍后再次点开即可看到结果。
    await Promise.race([
      searchSubjectResources(subject, { force: false }).catch(() => undefined),
      sleep(12000),
    ]);
    bundle = await getSubjectBundle(subject.id);
  }

  const playUrl = await resolvePlayUrls(bundle.resources, base, 3);
  return {
    code: 1,
    msg: '数据详情',
    list: [toVodDetail(subject, base, playUrl)],
  };
}

export async function registerTvboxRoutes(app: FastifyInstance): Promise<void> {
  app.get('/tvbox/config', async (request) => {
    const base = buildBaseUrl(request);
    return {
      sites: [
        {
          key: 'yingchao',
          name: '影巢',
          api: `${base}/tvbox/vod`,
          type: 0,
          searchable: 1,
          quickSearch: 0,
          filterable: 0,
        },
      ],
      // spider 留 null：苹果CMS 标准源（type=0）无需 jar 爬虫包，
      // 空字符串会让影视仓等播放器误以为要加载 jar 而报"jar 加载失败"。
      spider: null,
    };
  });

  app.get('/tvbox/vod', async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const ac = query.ac || '';
    const base = buildBaseUrl(request);
    console.log(`[catvod] vod 请求 ac=${ac} t=${query.t || ''} wd=${query.wd || ''} ids=${query.ids || ''} pg=${query.pg || ''} ua=${request.headers['user-agent'] || ''}`);

    if (ac === 'list') return classList();

    if (ac === 'detail' || ac === 'videolist') {
      const ids = (query.ids || '').split(',')[0]?.trim() || '';
      if (ids) return detailList(ids, base);

      const wd = (query.wd || '').trim();
      if (wd) {
        try {
          return await searchList(wd, base);
        } catch (error) {
          return {
            ...emptyList('搜索失败'),
            msg: error instanceof Error ? error.message : '搜索失败',
          };
        }
      }

      const t = (query.t || '').trim();
      const page = Math.max(1, Number(query.pg) || 1);
      if (t) {
        try {
          return await listCollection(t, page, base);
        } catch (error) {
          return {
            ...emptyList('榜单获取失败'),
            msg: error instanceof Error ? error.message : '榜单获取失败',
          };
        }
      }
      try {
        return await mixedList(base);
      } catch {
        return emptyList();
      }
    }

    if (ac === 'home') {
      try {
        return await mixedList(base);
      } catch {
        return emptyList();
      }
    }

    return { code: 0, msg: '未知的 ac 参数', list: [] };
  });
}
