import type {
  Channel,
  ChannelSearchResult,
  NormalizedLink,
  SearchQuery,
} from '../types.js';
import { channelHealth } from '../db.js';
import { searchPansou, testPansou } from './pansou.js';
import { searchZhuyun, testZhuyun } from './zhuyun.js';
import { searchHttp, testHttp } from './http.js';
import { searchQuarkPanSo, testQuarkPanSo } from './quarkpanso.js';
import { searchYunso, testYunso } from './yunso.js';
import { searchPanws, testPanws } from './panws.js';
import { canonicalizeUrl, titleMatchScore, urlKeyFor } from './shared.js';

async function dispatch(
  query: SearchQuery,
  channel: Channel,
  signal: AbortSignal,
): Promise<NormalizedLink[]> {
  switch (channel.type) {
    case 'pansou':
      return searchPansou(query, channel, signal);
    case 'zhuyun':
      return searchZhuyun(query, channel, signal);
    case 'http':
      return searchHttp(query, channel, signal);
    case 'quarkpanso':
      return searchQuarkPanSo(query, channel, signal);
    case 'yunso':
      return searchYunso(query, channel, signal);
    case 'panws':
      return searchPanws(query, channel, signal);
    default:
      throw new Error(`不支持的渠道类型：${channel.type}`);
  }
}

export async function searchOneChannel(
  query: SearchQuery,
  channel: Channel,
): Promise<ChannelSearchResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timeoutMs = Math.max(5000, Number(channel.config.timeoutMs || 24000));
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const links = await dispatch(query, channel, controller.signal);
    const linkCount = links.length;
    channelHealth(channel.id, true);
    return {
      channel,
      links,
      ms: Date.now() - started,
      linkCount,
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.name === 'AbortError' || error.name === 'TimeoutError'
          ? `请求超时（${Math.round(timeoutMs / 1000)}s）`
          : error.message
        : String(error);
    channelHealth(channel.id, false, message);
    return {
      channel,
      links: [],
      error: message,
      ms: Date.now() - started,
      linkCount: 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runChannelSearches(
  query: SearchQuery,
  channels: Channel[],
): Promise<ChannelSearchResult[]> {
  const enabled = channels.filter((channel) => channel.enabled);
  return Promise.all(enabled.map((channel) => searchOneChannel(query, channel)));
}

export function dedupeLinks(
  results: ChannelSearchResult[],
  query: string,
  opts: { year?: string } = {},
): Array<{ link: NormalizedLink; score: number }> {
  const map = new Map<string, { link: NormalizedLink; score: number }>();
  for (const result of results) {
    for (const link of result.links) {
      // 去重按「分享地址」而不是「地址+密码」：同一个分享有的源给密码、有的不给，
      // 带密码的那份会被保留下来，不该因此变成两条。
      const key = canonicalizeUrl(link.url) || urlKeyFor(link.url, link.password);
      const rawScore = (link.raw as { matchScore?: number } | undefined)?.matchScore;
      const score =
        typeof rawScore === 'number' && rawScore > 0
          ? rawScore
          : titleMatchScore(query, link.title, opts.year);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { link, score });
        continue;
      }
      // 同一链接保留信息更完整的一份
      const quality = (l: NormalizedLink) =>
        (l.title ? 2 : 0) + (l.password ? 1 : 0) + (l.note ? 1 : 0);
      if (quality(link) > quality(existing.link)) {
        map.set(key, { link, score: Math.max(score, existing.score) });
      } else {
        existing.score = Math.max(existing.score, score);
      }
    }
  }
  return [...map.values()];
}

export async function testChannel(channel: Channel): Promise<{
  ok: boolean;
  count: number;
  ms: number;
  message: string;
}> {
  const started = Date.now();
  try {
    let result: { count: number; ms: number; message?: string };
    if (channel.type === 'pansou') result = await testPansou(channel);
    else if (channel.type === 'zhuyun') result = await testZhuyun(channel);
    else if (channel.type === 'http') result = await testHttp(channel);
    else if (channel.type === 'quarkpanso') result = await testQuarkPanSo(channel);
    else if (channel.type === 'yunso') result = await testYunso(channel);
    else if (channel.type === 'panws') result = await testPanws(channel);
    else throw new Error(`不支持的渠道类型：${channel.type}`);
    channelHealth(channel.id, true);
    return {
      ok: true,
      count: result.count,
      ms: Date.now() - started,
      message: result.message || `返回 ${result.count} 条结果`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    channelHealth(channel.id, false, message);
    return { ok: false, count: 0, ms: Date.now() - started, message };
  }
}

export const CHANNEL_PRESETS = [
  {
    type: 'pansou',
    name: 'PanSou（默认）',
    baseUrl: 'http://localhost:8888',
    description: '开源自建聚合搜索，支持 Telegram 频道和插件。默认地址为本机 8888 端口。',
    config: { playableCloudTypes: ['mobile', 'quark'] },
  },
  {
    type: 'pansou',
    name: '移动云盘（全源聚合）',
    baseUrl: 'http://localhost:8888',
    description:
      '在 PanSou 的全部来源（TG 频道 + 插件）里只筛选移动云盘（139）链接，尽量多凑一些移动资源。',
    config: {
      src: 'all',
      onlyCloudTypes: ['mobile'],
      playableCloudTypes: ['mobile'],
      timeoutMs: 24000,
    },
  },
  {
    type: 'pansou',
    name: '移动云盘（PanSou TG）',
    baseUrl: 'http://localhost:8888',
    description:
      '通过 PanSou 搜索 Telegram 上专门发布移动云盘（139）资源的频道。只在筛选“移动云盘”时发起请求。',
    config: {
      src: 'tg',
      onlyCloudTypes: ['mobile'],
      playableCloudTypes: ['mobile'],
      timeoutMs: 20000,
    },
  },
  {
    type: 'zhuyun',
    name: '竹云盘搜',
    baseUrl: 'https://pan.zhuyunso.top',
    description: '公共网盘搜索引擎，支持夸克、百度、迅雷等。无需配置即可使用，公共节点可能限流。',
    config: { maxDecode: 20, timeoutMs: 6500, playableCloudTypes: ['mobile', 'quark'] },
  },
  {
    type: 'pansou',
    name: 'Telegram 夸克频道（PanSou）',
    baseUrl: 'http://localhost:8888',
    description:
      '通过 PanSou 搜索 Telegram 上发布夸克资源的频道。需要 PanSou 能访问 t.me（通常需要代理），默认只保留夸克链接。',
    config: {
      src: 'tg',
      channels: [
        'Quark_Movies',
        'Quark_Share_Channel',
        'quarkshare',
        'kuakeyun',
        'ypquark',
        'NewQuark',
        'ucquark',
        'xx123pan',
        'yunpanquark',
        'QuarkFree',
        'quark_res',
        'kuakedongman',
      ],
      onlyCloudTypes: ['quark'],
      playableCloudTypes: ['quark'],
      timeoutMs: 20000,
    },
  },
  {
    type: 'pansou',
    name: '腾讯 QQ 频道（PanSou QQPD）',
    baseUrl: 'http://localhost:8888',
    description:
      '通过 PanSou 的 QQPD 插件搜索腾讯频道。需先在 PanSou 管理页扫码登录 QQ 并配置频道；未登录时不会返回结果。',
    config: {
      src: 'plugin',
      plugins: ['qqpd'],
      onlyCloudTypes: ['quark'],
      playableCloudTypes: ['quark', 'mobile'],
      timeoutMs: 20000,
    },
  },
  {
    type: 'http',
    name: 'L9 网盘搜索',
    baseUrl: 'https://pan.l9.lc',
    description:
      '聚合网盘搜索，直接返回夸克、百度、迅雷等分享链接。公共接口可能限流，云盘类型按链接自动识别。',
    config: {
      search: {
        method: 'GET',
        url: '/api/search?q={queryEncoded}&page=1&page_size=50',
      },
      itemsPath: 'data.resources',
      fields: {
        title: 'title',
        url: 'url',
        note: 'description',
        datetime: 'created_at',
      },
      maxResults: 50,
      timeoutMs: 12000,
      playableCloudTypes: ['mobile', 'quark'],
    },
  },
  {
    type: 'yunso',
    name: '小云搜索（YunSo）',
    baseUrl: 'https://www.yunso.net',
    description:
      '公开网盘搜索接口，返回夸克、百度、迅雷、UC 等资源，无需登录。公共接口可能有频控。',
    config: { maxResults: 60, timeoutMs: 12000, playableCloudTypes: ['mobile', 'quark'] },
  },
  {
    type: 'panws',
    name: '盘万搜（PanWS）',
    baseUrl: 'https://panws.net',
    description:
      '网页索引型网盘搜索，返回夸克、百度、迅雷等分享链接。每页约 20 条，公共站点可能限流。',
    config: { maxResults: 40, timeoutMs: 12000, playableCloudTypes: ['mobile', 'quark'] },
  },
  {
    type: 'quarkpanso',
    name: 'QuarkPanSo',
    baseUrl: 'https://www.quarkpanso.com',
    description:
      '夸克资源搜索社区，结果以夸克为主。公共接口有频控，默认 60 秒最多请求一次，频控期间会自动跳过。',
    config: {
      size: 15,
      timeoutMs: 15000,
      minIntervalMs: 60000,
      playableCloudTypes: ['quark'],
    },
  },
  {
    type: 'pansou',
    name: 'PanSou 公共节点（备用源）',
    baseUrl: 'https://so.252035.xyz',
    description:
      '社区公开的 PanSou 节点，索引了大量 TG 频道和插件源。冷查询通常要 5–15 秒，所以只在首选渠道结果不足时后台补充，不拖慢详情页。注意：检索词会发送到该第三方节点。',
    config: { timeoutMs: 20000, fallbackOnly: true, playableCloudTypes: ['quark', 'mobile'] },
  },
  {
    type: 'http',
    name: '自定义 HTTP 渠道',
    baseUrl: '',
    description: '接入任意返回 JSON 的搜索 API，通过字段映射转换结果。',
    config: {
      search: {
        method: 'GET',
        url: '/api/search?kw={queryEncoded}',
      },
      itemsPath: 'data.list',
      fields: {
        title: 'title',
        url: 'url',
        password: 'password',
        cloudType: 'cloud_type',
        note: 'note',
        datetime: 'datetime',
      },
      maxResults: 50,
    },
  },
];
