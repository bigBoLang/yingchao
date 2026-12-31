import type {
  Channel,
  ChannelSearchResult,
  NormalizedLink,
  SearchQuery,
} from '../types.js';
import { channelHealth } from '../db.js';
import { searchPansou, testPansou } from './pansou.js';
import { canonicalizeUrl, titleMatchScore, urlKeyFor } from './shared.js';

// 目前只保留 PanSou：其余公共搜索站普遍限流/反爬，实测产出很低。
async function dispatch(
  query: SearchQuery,
  channel: Channel,
  signal: AbortSignal,
): Promise<NormalizedLink[]> {
  if (channel.type !== 'pansou') {
    throw new Error(`不支持的渠道类型：${channel.type}`);
  }
  return searchPansou(query, channel, signal);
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
  // 目前只支持 PanSou；老数据库里可能还留着其它类型，直接跳过。
  const enabled = channels.filter((channel) => channel.enabled && channel.type === 'pansou');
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
    if (channel.type !== 'pansou') {
      throw new Error(`不支持的渠道类型：${channel.type}`);
    }
    const result = await testPansou(channel);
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
    config: { onlyCloudTypes: ['quark'], playableCloudTypes: ['quark'] },
  },
  {
    type: 'pansou',
    name: 'Telegram 夸克频道（PanSou）',
    baseUrl: 'http://localhost:8888',
    description:
      '通过 PanSou 搜索 Telegram 上发布夸克资源的频道。需要 PanSou 能访问 t.me（通常需要代理），只保留夸克链接。',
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
    name: 'PanSou 公共节点（备用源）',
    baseUrl: 'https://so.252035.xyz',
    description:
      '社区公开的 PanSou 节点，索引了大量 TG 频道和插件源。冷查询通常要 5–15 秒，所以只在首选渠道结果不足时后台补充。注意：检索词会发送到该第三方节点。',
    config: {
      timeoutMs: 20000,
      fallbackOnly: true,
      onlyCloudTypes: ['quark'],
      playableCloudTypes: ['quark'],
    },
  },
];
