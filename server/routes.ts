import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { Agent, fetch as undiciFetch } from 'undici';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { assertPublicUrl } from './net-guard.js';
import { isSameNetwork, lanUrls } from './lan.js';
import {
  createChannel,
  createUser,
  clearPlayHistory,
  db,
  deleteChannel,
  deletePlayHistory,
  getChannel,
  getResource,
  getResourceStatsForSubjects,
  getRuntimeSettings,
  getSetting,
  getStats,
  getSubject,
  getUserById,
  listChannels,
  listCollections,
  listJobs,
  listPlayHistory,
  listSpeedSamples,
  listSubjects,
  listResourcesForSubject,
  now,
  recoverStaleJobs,
  savePlayHistory,
  saveSpeedSample,
  setResourceDirect,
  setSetting,
  summarizeSpeedSamples,
  updateChannel,
  updateResourceCheck,
  upsertSubject,
  seedDefaults,
} from './db.js';
import type { Channel, CloudType, MediaType, Subject } from './types.js';
import {
  COLLECTIONS,
  ensureSubjectDetail,
  getHomeSections,
  searchSubjects,
} from './douban.js';
import { CHANNEL_PRESETS, testChannel } from './channels/index.js';
import {
  getSubjectBundle,
  searchSubjectResources,
} from './services/search.js';
import { validateResource } from './validator.js';
import {
  ensureQuarkSpace,
  formatBytes,
  getQuarkCookie,
  getQuarkSpace,
  parseQuarkShare,
  refreshQuarkTicket,
  resolveQuarkFileDownload,
  resolveQuarkShare,
  signPlayUrl,
  signShortPlayUrl,
  signStreamKey,
  verifyStreamKey,
  verifyPlayToken,
} from './quark.js';
import {
  parseMobileShare,
  resolveMobileFilePlay,
  resolveMobileShare,
} from './mobile.js';
import { openQuarkRangeStream } from './quark-stream.js';
import {
  getQuarkTvLinkMode,
  isQuarkTvEnabled,
  isQuarkTvLoggedIn,
  logoutQuarkTv,
  pollQuarkTvLogin,
  startQuarkTvLogin,
} from './quark-tv.js';
import { getQuarkNetworkMode, mediaFetch, quarkFetch } from './direct-fetch.js';
import { CLOUD_CAPABILITIES, PLAYABLE_WITHOUT_LOGIN } from './playable.js';
import { runJob } from './scheduler.js';
import { registerTvboxRoutes } from './tvbox.js';
import { registerCatvodRoutes } from './catvod.js';

// 可被选为「默认播放器」的取值；browser 表示留在页面内播放。
const DEFAULT_PLAYERS = [
  'browser',
  'iina',
  'vlc',
  'potplayer',
  'mpv',
  'infuse',
  'vlcIos',
  'nplayer',
  'mxplayer',
  'vlcAndroid',
  'kmplayer',
] as const;

const PLAYER_DEFAULTS = {
  iina: true,
  vlc: true,
  potplayer: false,
  mpv: true,
  infuse: true,
  vlcIos: true,
  nplayer: true,
  mxplayer: true,
  vlcAndroid: true,
  kmplayer: true,
  defaultExternal: 'browser',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 播放代理的分片大小来自前端，属于外部输入，限定在合理区间内。
const MIN_CHUNK_MB = 1;
const MAX_CHUNK_MB = 16;

function normalizeChunkMb(value: unknown): number | undefined {
  const mb = Math.round(Number(value));
  if (!Number.isFinite(mb) || mb < MIN_CHUNK_MB || mb > MAX_CHUNK_MB) return undefined;
  return mb;
}

// 播放代理的实时流量统计：按播放 token 累计已输出的字节，前端轮询换算成网速。
// 同时把整段播放的平均/峰值速度落库，用于长期对比（重启也不会丢）。
const playTraffic = new Map<
  string,
  {
    bytes: number;
    lastBytes: number;
    lastAt: number;
    updatedAt: number;
    concurrency: number;
    firstAt: number;
    peak: number;
    windowAt: number;
    windowBytes: number;
    line: string;
    host: string;
    meta?: { title?: string; fileName?: string; subjectId?: string };
    saved: boolean;
  }
>();

function playTrafficEntry(token: string) {
  let entry = playTraffic.get(token);
  if (!entry) {
    const now = Date.now();
    entry = {
      bytes: 0,
      lastBytes: 0,
      lastAt: now,
      updatedAt: now,
      concurrency: 0,
      firstAt: now,
      peak: 0,
      windowAt: now,
      windowBytes: 0,
      line: '',
      host: '',
      saved: false,
    };
    playTraffic.set(token, entry);
  }
  return entry;
}

/** 记录一次播放的实测速度。太短的请求（拖动、探测）不入库，避免污染曲线。 */
function saveTrafficSample(token: string) {
  const entry = playTraffic.get(token);
  if (!entry || entry.saved || entry.bytes < 4 * 1024 * 1024) return;
  const seconds = (Date.now() - entry.firstAt) / 1000;
  if (seconds < 3) return;
  entry.saved = true;
  saveSpeedSample({
    source: 'play',
    subjectId: entry.meta?.subjectId,
    title: entry.meta?.title,
    fileName: entry.meta?.fileName,
    line: entry.line,
    host: entry.host,
    avgSpeed: entry.bytes / seconds,
    peakSpeed: entry.peak,
    bytes: entry.bytes,
    seconds,
  });
}

function addPlayBytes(token: string, bytes: number) {
  const entry = playTrafficEntry(token);
  const now = Date.now();
  entry.bytes += bytes;
  entry.updatedAt = now;
  // 1 秒滑动窗口估算瞬时峰值速度。
  entry.windowBytes += bytes;
  const windowSeconds = (now - entry.windowAt) / 1000;
  if (windowSeconds >= 1) {
    entry.peak = Math.max(entry.peak, entry.windowBytes / windowSeconds);
    entry.windowBytes = 0;
    entry.windowAt = now;
  }
}

function countPlayBytes(stream: Readable, token: string): Readable {
  const stats = playTrafficEntry(token);
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      stats.bytes += chunk.length;
      stats.updatedAt = Date.now();
      callback(null, chunk);
    },
  });
  return stream.pipe(counter);
}

// 图片代理的直连连接池：豆瓣图片数量多，复用 keep-alive 连接比每次新建 Agent 快很多。
const imageAgent = new Agent({ keepAliveTimeout: 30_000 });

function maskCookie(cookie: string): string {
  if (!cookie) return '';
  if (cookie.length <= 20) return '••••••';
  return `${cookie.slice(0, 10)}…${cookie.slice(-6)}`;
}

function sanitizeChannel(channel: Channel): Channel & { hasApiKey?: boolean } {
  const configCopy = JSON.parse(JSON.stringify(channel.config || {})) as Record<string, unknown>;
  const hasApiKey = Boolean(configCopy.apiKey);
  if (configCopy.apiKey) configCopy.apiKey = '••••••';
  if (configCopy.headers && typeof configCopy.headers === 'object') {
    const headers = configCopy.headers as Record<string, string>;
    for (const key of Object.keys(headers)) {
      if (/authorization|cookie|token/i.test(key)) headers[key] = '••••••';
    }
  }
  return { ...channel, config: configCopy, hasApiKey };
}

function withResourceCounts(subjects: Subject[]): Subject[] {
  const counts = getResourceStatsForSubjects(subjects.map((subject) => subject.id));
  return subjects.map((subject) => ({
    ...subject,
    resourceCount: counts[subject.id] || 0,
  }));
}

async function ensureLocalSubjects(): Promise<void> {
  const stats = getStats();
  if (stats.subjects > 0) return;
  await getHomeSections();
}

function sanitizeType(value: unknown): MediaType | '' {
  return value === 'movie' || value === 'tv' ? value : '';
}

function isHlsUrl(url: string): boolean {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function proxifyHlsUri(uri: string, baseUrl: string, referer: string, externalBase: string): string {
  const value = uri.trim();
  if (!value || /^(data|blob|skd|file):/i.test(value)) return uri;
  let absolute: URL;
  try {
    absolute = new URL(value, baseUrl);
  } catch {
    return uri;
  }
  if (!/^https?:$/i.test(absolute.protocol)) return uri;
  const proxied = signShortPlayUrl(absolute.toString(), referer);
  // 用绝对地址重写分片：Web 端和 TVBox 的播放器都不需要自己拼 host。
  return proxied.startsWith('/') ? `${externalBase}${proxied}` : proxied;
}

function rewriteHlsPlaylist(
  playlist: string,
  playlistUrl: string,
  referer: string,
  externalBase: string,
): string {
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      if (!line.trim()) return line;
      if (line.startsWith('#')) {
        // EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA 等标签里的 URI 也要走本机代理。
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          return `URI="${proxifyHlsUri(uri, playlistUrl, referer, externalBase)}"`;
        });
      }
      return proxifyHlsUri(line, playlistUrl, referer, externalBase);
    })
    .join('\n');
}


/** 分享被取消/失效时，直接把资源标记为 invalid，避免界面一直显示“有效”。 */
/** 把客户端的逻辑 Range 平移到真实文件偏移（跳过伪装头）。 */
function shiftRangeHeader(range: string, skip: number): string {
  const match = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
  if (!match) return range;
  const start = Number(match[1]) + skip;
  const end = match[2] ? String(Number(match[2]) + skip) : '';
  return `bytes=${start}-${end}`;
}

/** 把上游的 Content-Range 换算回逻辑偏移。 */
function shiftContentRange(value: string, skip: number): string {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(value.trim());
  if (!match) return value;
  return `bytes ${Number(match[1]) - skip}-${Number(match[2]) - skip}/${Number(match[3]) - skip}`;
}

const SHARE_DEAD = /分享(不存在|已失效|已过期|被取消|目录为空)|文件不存在或已被删除|链接访问受限|需要提取码|提取码错误|没有识别到视频文件|没有视频文件/;
function markShareDead(resourceId: string, message: string): void {
  if (!SHARE_DEAD.test(message)) return;
  try {
    updateResourceCheck(resourceId, 'invalid', '', message);
  } catch {
    // 标记失败不影响返回错误
  }
}

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/health', async () => ({
    ok: true,
    name: '影巢',
    version: config.version,
    time: now(),
  }));

  app.get('/api/home', async (_request, reply) => {
    try {
      const sections = await getHomeSections();
      const counts = getResourceStatsForSubjects(
        [...new Set(sections.flatMap((section) => section.items.map((item) => item.id)))],
      );
      const sectionsWithCounts = sections.map((section) => ({
        ...section,
        items: section.items.slice(0, 16).map((item) => ({
          ...item,
          resourceCount: counts[item.id] || 0,
        })),
      }));
      const hero =
        sectionsWithCounts.find((section) => section.key === 'movie_showing')?.items[0] ||
        sectionsWithCounts[0]?.items[0] ||
        null;
      return {
        hero: hero ? { ...hero, resourceCount: counts[hero.id] || 0 } : null,
        sections: sectionsWithCounts,
        stats: getStats(),
      };
    } catch (error) {
      reply.code(502);
      return { error: `豆瓣数据获取失败：${errorMessage(error)}` };
    }
  });

  // 夸克网盘空间：设置页展示剩余容量，也方便确认自动清理是否生效
  app.get('/api/quark/space', async (_request, reply) => {
    if (!getQuarkCookie()) {
      reply.code(400);
      return { error: '还没有配置夸克 Cookie' };
    }
    const space = await getQuarkSpace();
    if (!space) {
      reply.code(502);
      return { error: '没能读取夸克网盘容量' };
    }
    return {
      space: {
        ...space,
        totalText: formatBytes(space.total),
        usedText: formatBytes(space.used),
        freeText: formatBytes(space.free),
        percent: Math.round(space.ratio * 1000) / 10,
      },
      threshold: config.quarkSpaceThreshold,
    };
  });

  // 手动触发一次空间整理（只清理《影巢播放缓存》目录里的旧文件）
  app.post('/api/quark/space/clean', async (_request, reply) => {
    if (!getQuarkCookie()) {
      reply.code(400);
      return { error: '还没有配置夸克 Cookie' };
    }
    try {
      const result = await ensureQuarkSpace(Number.MAX_SAFE_INTEGER);
      return {
        removed: result.removed,
        freed: result.freed,
        freedText: formatBytes(result.freed),
        percent: result.space ? Math.round(result.space.ratio * 1000) / 10 : null,
      };
    } catch (error) {
      reply.code(502);
      return { error: error instanceof Error ? error.message : '整理失败' };
    }
  });

  // 播放记录：按影片去重，记录最近一次播放的资源与进度
  app.get('/api/history', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Number(query.limit || 20);
    return { items: listPlayHistory(Number.isFinite(limit) ? limit : 20) };
  });

  app.post('/api/history', async (request, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const subjectId = typeof body.subjectId === 'string' ? body.subjectId.trim() : '';
    if (!subjectId) {
      reply.code(400);
      return { error: '缺少 subjectId' };
    }
    const item = savePlayHistory({
      subjectId,
      title: typeof body.title === 'string' ? body.title : '',
      poster: typeof body.poster === 'string' ? body.poster : '',
      resourceId: typeof body.resourceId === 'string' ? body.resourceId : '',
      resourceTitle: typeof body.resourceTitle === 'string' ? body.resourceTitle : '',
      position: typeof body.position === 'number' ? body.position : undefined,
      duration: typeof body.duration === 'number' ? body.duration : undefined,
    });
    return { item };
  });

  app.delete('/api/history', async () => ({ removed: clearPlayHistory() }));

  // 播放速度采样：用于按天/时段对比，判断掉速是限速还是线路问题。
  app.get('/api/speed-samples', async (request) => {
    const query = request.query as { limit?: string; days?: string };
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 30));
    const days = Math.min(30, Math.max(1, Number(query.days) || 7));
    return { items: listSpeedSamples(limit), days: summarizeSpeedSamples(days) };
  });

  app.delete('/api/history/:subjectId', async (request, reply) => {
    const { subjectId } = request.params as { subjectId: string };
    const ok = deletePlayHistory(subjectId);
    if (!ok) reply.code(404);
    return { ok };
  });

  app.get('/api/subjects', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    try {
      await ensureLocalSubjects();
      const result = listSubjects({
        type: sanitizeType(query.type),
        genre: query.genre || '',
        sort: (query.sort as 'rating' | 'heat' | 'new' | 'views') || 'heat',
        page: Number(query.page || 1),
        pageSize: Number(query.pageSize || 24),
      });
      return { ...result, items: withResourceCounts(result.items) };
    } catch (error) {
      reply.code(502);
      return { error: errorMessage(error) };
    }
  });

  app.get('/api/subjects/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = request.query as Record<string, string | undefined>;
    try {
      let subject = await ensureSubjectDetail(id, sanitizeType(query.type));
      if (!subject) {
        reply.code(404);
        return { error: '没有找到这个条目' };
      }
      db.prepare(
        'UPDATE subjects SET views = views + 1, heat = heat + 1, updated_at = ? WHERE id = ?',
      ).run(now(), subject.id);
      const bundle = await getSubjectBundle(subject.id);
      subject = bundle.subject || subject;
      return {
        ...bundle,
        subject: {
          ...subject,
          resourceCount: bundle.resources.length,
        },
        channels: listChannels().map((channel) => ({
          id: channel.id,
          name: channel.name,
          type: channel.type,
          enabled: channel.enabled,
          lastOkAt: channel.lastOkAt,
          lastError: channel.lastError,
        })),
        shouldSearch:
          bundle.resources.length === 0 ||
          now() - bundle.searchState.lastSearchedAt >
            getRuntimeSettings().searchCacheHours * 3600,
      };
    } catch (error) {
      reply.code(502);
      return { error: `条目详情获取失败：${errorMessage(error)}` };
    }
  });

  app.post('/api/subjects/:id/search', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body || {}) as {
      force?: boolean;
      cloudType?: CloudType | 'all';
      type?: MediaType | '';
    };
    try {
      const subject = await ensureSubjectDetail(id, body.type);
      if (!subject) {
        reply.code(404);
        return { error: '没有找到这个条目' };
      }
      return await searchSubjectResources(subject, {
        force: body.force !== false,
        cloudType: body.cloudType || 'quark',
      });
    } catch (error) {
      reply.code(502);
      return { error: `网盘检索失败：${errorMessage(error)}` };
    }
  });

  app.get('/api/search', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const q = (query.q || '').trim();
    if (!q) return { query: '', items: [] };
    try {
      const items = await searchSubjects(q, Number(query.limit || 12));
      const enriched = withResourceCounts(items);
      return { query: q, items: enriched };
    } catch (error) {
      // 豆瓣不可用时退回本地缓存搜索
      const rows = db
        .prepare(
          "SELECT * FROM subjects WHERE title LIKE ? OR original_title LIKE ? ORDER BY rating_count DESC LIMIT 12",
        )
        .all(`%${q}%`, `%${q}%`) as Array<Record<string, unknown>>;
      if (rows.length) {
        const items = rows.map((row) => ({
          id: String(row.id),
          type: String(row.type),
          title: String(row.title),
          year: String(row.year || ''),
          poster: String(row.poster || ''),
          rating: Number(row.rating || 0),
          ratingCount: Number(row.rating_count || 0),
          genres: JSON.parse(String(row.genres || '[]')),
          intro: String(row.intro || ''),
        })) as unknown as Subject[];
        return { query: q, items: withResourceCounts(items), warning: '豆瓣接口暂时不可用，展示本地缓存' };
      }
      reply.code(502);
      return { error: `搜索失败：${errorMessage(error)}` };
    }
  });

  app.get('/api/channels', async () => ({
    items: listChannels().map(sanitizeChannel),
    presets: CHANNEL_PRESETS,
  }));

  app.post('/api/channels', async (request, reply) => {
    const body = (request.body || {}) as {
      name?: string;
      type?: string;
      baseUrl?: string;
      enabled?: boolean;
      priority?: number;
      config?: Record<string, unknown>;
    };
    if (!body.name?.trim()) {
      reply.code(400);
      return { error: '请填写渠道名称' };
    }
    if (
      !['pansou', 'zhuyun', 'http', 'quarkpanso', 'yunso', 'panws'].includes(body.type || '')
    ) {
      reply.code(400);
      return { error: '渠道类型必须是 pansou、zhuyun、http、quarkpanso、yunso 或 panws' };
    }
    const channel = createChannel({
      name: body.name.trim(),
      type: body.type as Channel['type'],
      baseUrl: body.baseUrl?.trim(),
      enabled: body.enabled !== false,
      priority: Number(body.priority || 100),
      config: body.config || {},
    });
    return { channel: sanitizeChannel(channel) };
  });

  app.put('/api/channels/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body || {}) as {
      name?: string;
      type?: string;
      baseUrl?: string;
      enabled?: boolean;
      priority?: number;
      config?: Record<string, unknown>;
    };
    const current = getChannel(id);
    if (!current) {
      reply.code(404);
      return { error: '渠道不存在' };
    }
    if (
      body.type != null &&
      !['pansou', 'zhuyun', 'http', 'quarkpanso', 'yunso', 'panws'].includes(body.type)
    ) {
      reply.code(400);
      return { error: '渠道类型必须是 pansou、zhuyun、http、quarkpanso、yunso 或 panws' };
    }
    let configPatch = body.config;
    if (configPatch) {
      const merged = { ...current.config, ...configPatch };
      if (merged.apiKey === '••••••') merged.apiKey = current.config.apiKey;
      if (configPatch.headers && typeof configPatch.headers === 'object') {
        const currentHeaders = (current.config.headers || {}) as Record<string, string>;
        const nextHeaders = configPatch.headers as Record<string, string>;
        for (const key of Object.keys(nextHeaders)) {
          if (nextHeaders[key] === '••••••') nextHeaders[key] = currentHeaders[key] || '';
        }
        merged.headers = nextHeaders;
      }
      configPatch = merged;
    }
    const updated = updateChannel(id, {
      name: body.name,
      type: body.type as Channel['type'] | undefined,
      baseUrl: body.baseUrl,
      enabled: body.enabled,
      priority: body.priority,
      config: configPatch,
    });
    return { channel: updated ? sanitizeChannel(updated) : null };
  });

  app.delete('/api/channels/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!deleteChannel(id)) {
      reply.code(404);
      return { error: '渠道不存在' };
    }
    return { ok: true };
  });

  app.post('/api/channels/:id/test', async (request, reply) => {
    const { id } = request.params as { id: string };
    const channel = getChannel(id);
    if (!channel) {
      reply.code(404);
      return { error: '渠道不存在' };
    }
    return testChannel(channel);
  });

  app.get('/api/settings', async () => {
    const cookie = getQuarkCookie();
    return {
      quarkCookieSet: Boolean(cookie),
      quarkCookiePreview: maskCookie(cookie),
      quarkTv: {
        loggedIn: isQuarkTvLoggedIn(),
        enabled: getSetting<boolean>('quark_tv_enabled', true) !== false,
        linkMode: getQuarkTvLinkMode(),
      },
      quarkNetMode: getQuarkNetworkMode(),
      player: { ...PLAYER_DEFAULTS, ...getSetting('player_prefs', {}) },
      runtime: getRuntimeSettings(),
      config: {
        port: config.port,
        dataDir: config.dataDir,
        pansouBaseUrl: config.pansouBaseUrl,
        zhuyunBaseUrl: config.zhuyunBaseUrl,
      },
    };
  });

  app.put('/api/settings', async (request, reply) => {
    const body = (request.body || {}) as {
      quarkCookie?: string;
      quarkTvEnabled?: boolean;
      quarkTvLinkMode?: 'streaming' | 'download';
      quarkNetMode?: 'auto' | 'proxy' | 'direct';
      player?: Record<string, unknown>;
      runtime?: Record<string, unknown>;
    };
    if (typeof body.quarkCookie === 'string') {
      setSetting('quark_cookie', body.quarkCookie.trim());
      // 换了 Cookie 就立刻换一次会话票据，避免沿用旧票据的状态。
      await refreshQuarkTicket(true);
    }
    if (typeof body.quarkTvEnabled === 'boolean') {
      setSetting('quark_tv_enabled', body.quarkTvEnabled);
    }
    if (body.quarkTvLinkMode === 'streaming' || body.quarkTvLinkMode === 'download') {
      setSetting('quark_tv_link_mode', body.quarkTvLinkMode);
    }
    if (
      body.quarkNetMode === 'auto' ||
      body.quarkNetMode === 'proxy' ||
      body.quarkNetMode === 'direct'
    ) {
      setSetting('quark_network_mode', body.quarkNetMode);
    }
    if (body.player && typeof body.player === 'object') {
      // 基于已保存的设置做合并，避免只改默认播放器时把其它开关重置成默认值。
      const current = { ...PLAYER_DEFAULTS, ...getSetting<Record<string, unknown>>('player_prefs', {}) };
      const next: Record<string, unknown> = { ...current, ...body.player };
      const chosen = String(next.defaultExternal || 'browser');
      // 只接受已知播放器，避免前端传入无效值后每次点击播放都调不起来。
      if (!(DEFAULT_PLAYERS as readonly string[]).includes(chosen)) {
        next.defaultExternal = 'browser';
      }
      setSetting('player_prefs', next);
    }
    if (body.runtime && typeof body.runtime === 'object') {
      const current = getRuntimeSettings();
      const next = { ...current };
      for (const key of [
        'searchCacheHours',
        'validateHours',
        'hotRefreshHours',
        'hotRefreshLimit',
        'historyRefreshHours',
        'speedProbeHours',
      ] as const) {
        const value = Number((body.runtime as Record<string, unknown>)[key]);
        if (Number.isFinite(value) && value >= 0) next[key] = value;
      }
      if (typeof body.runtime.schedulerEnabled === 'boolean') {
        next.schedulerEnabled = body.runtime.schedulerEnabled;
      }
      setSetting('runtime_settings', next);
    }
    const cookie = getQuarkCookie();
    return {
      ok: true,
      quarkCookieSet: Boolean(cookie),
      quarkCookiePreview: maskCookie(cookie),
      quarkTv: {
        loggedIn: isQuarkTvLoggedIn(),
        enabled: getSetting<boolean>('quark_tv_enabled', true) !== false,
        linkMode: getQuarkTvLinkMode(),
      },
      quarkNetMode: getQuarkNetworkMode(),
      player: { ...PLAYER_DEFAULTS, ...getSetting('player_prefs', {}) },
      runtime: getRuntimeSettings(),
    };
  });

  app.post('/api/quark-tv/login', async () => startQuarkTvLogin());

  app.get('/api/quark-tv/login/:id', async (request) => {
    const { id } = request.params as { id: string };
    return pollQuarkTvLogin(id);
  });

  app.delete('/api/quark-tv/login', async () => {
    logoutQuarkTv();
    return { ok: true };
  });

  app.get('/api/admin/overview', async () => {
    const jobs = listJobs(20);
    return {
      stats: getStats(),
      jobs,
      collections: listCollections(),
      collectionDefs: COLLECTIONS,
      channels: listChannels().map(sanitizeChannel),
      runtime: getRuntimeSettings(),
      quarkCookieSet: Boolean(getQuarkCookie()),
      serverTime: now(),
    };
  });

  app.post('/api/admin/run', async (request, reply) => {
    const body = (request.body || {}) as { job?: string };
    if (!body.job) {
      reply.code(400);
      return { error: '缺少 job 参数' };
    }
    try {
      return { ok: true, result: await runJob(body.job) };
    } catch (error) {
      reply.code(400);
      return { error: errorMessage(error) };
    }
  });

  app.post('/api/resources/:id/check', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resource = getResource(id);
    if (!resource) {
      reply.code(404);
      return { error: '资源不存在' };
    }
    const checked = await validateResource(resource);
    return { resource: checked };
  });

  app.post('/api/resources/:id/resolve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resource = getResource(id);
    if (!resource) {
      reply.code(404);
      return { error: '资源不存在' };
    }
    try {
      if (parseQuarkShare(resource.url, resource.password)) {
        const result = await resolveQuarkShare(resource.url, resource.password);
        // 只有字幕/压缩包/空分享的条目直接标失效，免得在列表里冒充“有效”
        if (!result.files.length || /没有识别到视频文件/.test(result.message || '')) {
          markShareDead(id, result.message || '没有视频文件');
        }
        setResourceDirect(id, result.files, result.message);
        return {
          ...result,
          files: result.files.map((file) => ({
            ...file,
            sizeLabel: formatBytes(file.size),
          })),
        };
      }
      if (parseMobileShare(resource.url, resource.password)) {
        const result = await resolveMobileShare(resource.url, resource.password);
        setResourceDirect(id, result.files, result.message);
        return {
          ...result,
          files: result.files.map((file) => ({
            ...file,
            sizeLabel: formatBytes(file.size),
          })),
        };
      }
      if (
        /^https?:\/\//i.test(resource.url) &&
        /\.(mp4|mkv|mov|m4v|webm|ts|flv|avi|m3u8)(\?|$)/i.test(resource.url)
      ) {
        if (!config.allowPrivateHosts) {
          try {
            await assertPublicUrl(resource.url);
          } catch (error) {
            reply.code(400);
            return { error: errorMessage(error) };
          }
        }
        return {
          shareId: '',
          files: [
            {
              fid: '',
              name: resource.title || '视频直链',
              size: 0,
              isDir: false,
              path: resource.title || '视频直链',
              directUrl: resource.url,
              proxyUrl: signPlayUrl(resource.url, ''),
              sizeLabel: '',
            },
          ],
          message: '',
        };
      }
      reply.code(400);
      return {
        error:
          '该资源不是可直接解析的夸克/移动云盘分享或视频直链。可以先复制链接到对应网盘 App 打开。',
      };
    } catch (error) {
      const message = errorMessage(error);
      markShareDead(id, message);
      reply.code(400);
      return { error: message };
    }
  });

  app.post('/api/resources/:id/play', async (request, reply) => {
    const { id } = request.params as { id: string };
    const resource = getResource(id);
    if (!resource) {
      reply.code(404);
      return { error: '资源不存在' };
    }
    const body = (request.body || {}) as {
      fid?: string;
      name?: string;
      size?: number;
      line?: 'transcode' | 'original';
      /** 分片线路：8 表示 8MB 大分片（4~8 路自适应），其余/缺省用 2MB。 */
      chunkMb?: number;
    };
    if (!body.fid) {
      reply.code(400);
      return { error: '缺少文件 ID' };
    }
    try {
      if (parseMobileShare(resource.url, resource.password)) {
        const result = await resolveMobileFilePlay({
          shareUrl: resource.url,
          password: resource.password,
          fid: body.fid,
        });
        return {
          ...result,
          directHeaders: {
            'User-Agent': config.userAgent,
            Referer: 'https://yun.139.com/',
          },
        };
      }
      if (!parseQuarkShare(resource.url, resource.password)) {
        reply.code(400);
        return { error: '该资源不是夸克或移动云盘分享' };
      }
      const result = await resolveQuarkFileDownload({
        shareUrl: resource.url,
        password: resource.password,
        fid: body.fid,
        name: body.name,
        size: Number(body.size || 0),
        line:
          body.line === 'transcode' || body.line === 'original'
            ? body.line
            : getQuarkTvLinkMode() === 'download'
              ? 'original'
              : 'transcode',
        // 速度采样要能对上具体影片，写进播放 token 一起带过去。
        meta: {
          title: resource.title,
          fileName: body.name || '',
          subjectId: resource.subjectId || undefined,
        },
        chunkMb: normalizeChunkMb(body.chunkMb),
      });
      // 直链模式：夸克 CDN 需要 Cookie + Referer，播放器直连时得自己带上。
      // 经过 Cloudflare 时不下发 Cookie，避免公网访问者直接拿到登录态。
      const viaCloudflare = Boolean(
        request.headers['cf-ray'] || request.headers['cf-connecting-ip'],
      );
      return {
        ...result,
        directHeaders: {
          'User-Agent': config.userAgent,
          Referer: 'https://pan.quark.cn/',
          ...(viaCloudflare ? {} : { Cookie: await refreshQuarkTicket() }),
        },
      };
    } catch (error) {
      const message = errorMessage(error);
      markShareDead(id, message);
      reply.code(400);
      return { error: message };
    }
  });

  /** 导入 .strm 时用的对外地址：优先 STRM_BASE_URL，其次浏览器 Origin/Referer，最后按请求头拼。 */
  function exportBase(request: FastifyRequest): string {
    if (config.strmBaseUrl) return config.strmBaseUrl.replace(/\/+$/, '');
    const origin = request.headers.origin || request.headers.referer;
    if (origin) {
      try {
        return new URL(origin).origin;
      } catch {
        // Referer 不合法就继续往下走
      }
    }
    const xfProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const xfHost = String(request.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const proto = xfProto || 'http';
    const host = xfHost || String(request.headers.host || `${config.host}:${config.port}`);
    const base = `${proto}://${host}`.replace(/\/+$/, '');
    // 在本机用 127.0.0.1 触发导入时，改成 PUBLIC_IP，否则手机/电视上的播放器打不开
    if (config.publicIp && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|$)/.test(base)) {
      const pub = config.publicIp.includes('://') ? config.publicIp : `https://${config.publicIp}`;
      return pub.replace(/\/+$/, '');
    }
    return base;
  }

  // 给 Emby 用的长期播放地址：每次访问重新解析直链，再跳到最新的 /api/play token。
  // 给 Emby 用的长期播放地址：直接转发视频流（不再 302），
  // 解析结果缓存 10 分钟，避免播放器每次 HEAD/拖动进度条都重新转存+取链。
  const streamResolveCache = new Map<string, { proxyUrl: string; at: number }>();
  const STREAM_RESOLVE_TTL = 10 * 60 * 1000;

  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/stream/:key',
    handler: async (request, reply) => {
      const { key } = request.params as { key: string };
      const parsed = verifyStreamKey(key);
      if (!parsed) {
        reply.code(403);
        return '播放链接无效或已过期';
      }
      const resource = getResource(parsed.r);
      if (!resource) {
        reply.code(404);
        return '资源不存在';
      }
      let proxyUrl = '';
      const cached = streamResolveCache.get(key);
      if (cached && Date.now() - cached.at < STREAM_RESOLVE_TTL) {
        proxyUrl = cached.proxyUrl;
      }
      if (!proxyUrl) {
        try {
          const result = await resolveQuarkFileDownload({
            shareUrl: resource.url,
            password: resource.password,
            fid: parsed.f,
            name: parsed.n,
            size: Number(parsed.s || 0),
            line: 'original',
            chunkMb: 8,
          });
          proxyUrl = result.proxyUrl;
          streamResolveCache.set(key, { proxyUrl, at: Date.now() });
          if (streamResolveCache.size > 300) {
            const oldest = streamResolveCache.keys().next().value;
            if (oldest) streamResolveCache.delete(oldest);
          }
        } catch (error) {
          reply.code(502);
          return errorMessage(error);
        }
      }
      const target = verifyPlayToken(proxyUrl.replace(/^\/api\/play\//, ''));
      if (!target) {
        streamResolveCache.delete(key);
        reply.code(502);
        return '播放地址解析失败';
      }
      reply.header('Access-Control-Allow-Origin', '*');
      return proxyStream(request, reply, target, key);
    },
  });

  // 把某个文件导入成 .strm，写进媒体库目录（默认 ~/Movies/CineNest）。
  /** 从文件名里解析「第 N 季 + 第 M 集」，返回 season/episode；没有则 null。 */
  function parseSeasonEpisode(name: string): { season: number; episode: number } | null {
    const s = name;
    let m = s.match(/[Ss](\d{1,2})[ ._-]*[Ee][Pp]?(\d{1,3})/);
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    m = s.match(/第\s*(\d{1,2})\s*季.*?第\s*(\d{1,3})\s*[集话]/);
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    m = s.match(/第\s*(\d{1,3})\s*[集话]/);
    if (m) return { season: 1, episode: Number(m[1]) };
    m = s.match(/(\d{1,2})[ ._-]*[xX][ ._-]*(\d{1,3})/);
    if (m) return { season: Number(m[1]), episode: Number(m[2]) };
    return null;
  }

  /** 导入后触发 Emby 局部刷新，让爆米花等客户端立刻看到新条目。 */
  async function refreshEmbyLibrary(): Promise<boolean> {
    if (!config.embyUrl || !config.embyToken) return false;
    const base = config.embyUrl.replace(/\/+$/, '');
    // Emby 默认自签证书，Node fetch 会报 cert 错误，这里单独放行（仅用于这个请求）
    const dispatcher =
      base.startsWith('https:') && config.embyInsecure
        ? new Agent({ connect: { rejectUnauthorized: false } })
        : undefined;
    try {
      // 找到名为 embyLibraryName 的媒体库
      const libs = await undiciFetch(`${base}/Library/VirtualFolders?api_key=${config.embyToken}`, {
        signal: AbortSignal.timeout(8000),
        dispatcher,
      });
      const list = (await libs.json()) as Array<{ Name?: string; ItemId?: string }>;
      const want = config.embyLibraryName.trim();
      const lib =
        list.find((item) => item.Name === want) ||
        list.find((item) => (item.Name || '').trim().toLowerCase() === want.toLowerCase());
      if (!lib?.ItemId) return false;
      await undiciFetch(`${base}/Items/${lib.ItemId}/Refresh?api_key=${config.embyToken}`, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        dispatcher,
      });
      return true;
    } catch {
      return false;
    } finally {
      dispatcher?.destroy();
    }
  }

  /** 生成 Kodi/Emby 兼容的 NFO，写入 strm 同目录，让 Emby 不再需要联网刮削。 */
  function writeNfo(dir: string, kind: 'movie' | 'tvshow', subject: Subject): void {
    const esc = (value: string) =>
      value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const genre = (subject.genres || []).map(esc).map((g) => `    <genre>${g}</genre>`).join('\n');
    const directors = (subject.directors || []).map(esc).map((d) => `    <director>${d}</director>`).join('\n');
    const actors = (subject.actors || []).map(esc).map((a) => `    <actor><name>${a}</name></actor>`).join('\n');
    const uniqueid = kind === 'movie'
      ? `    <uniqueid type="douban" default="true">${esc(subject.id)}</uniqueid>`
      : `    <uniqueid type="douban" default="true">${esc(subject.id)}</uniqueid>`;
    const rating = subject.rating > 0
      ? `    <rating>${subject.rating.toFixed(1)}</rating>\n    <votes>${subject.ratingCount || 0}</votes>`
      : '';
    const nfo =
      kind === 'movie'
        ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<movie>
  <title>${esc(subject.title)}</title>
  <originaltitle>${esc(subject.originalTitle)}</originaltitle>
  <year>${esc(subject.year || '')}</year>
  <plot>${esc(subject.intro || '')}</plot>
  <outline>${esc(subject.intro || '')}</outline>
  <runtime>${esc(subject.duration || '')}</runtime>
  <poster>poster.jpg</poster>
${rating}
${genre}
${directors}
${actors}
${uniqueid}
</movie>`
        : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<tvshow>
  <title>${esc(subject.title)}</title>
  <originaltitle>${esc(subject.originalTitle)}</originaltitle>
  <year>${esc(subject.year || '')}</year>
  <plot>${esc(subject.intro || '')}</plot>
  <poster>poster.jpg</poster>
${rating}
${genre}
${actors}
${uniqueid}
</tvshow>`;
    fs.writeFileSync(path.join(dir, kind === 'movie' ? `${subject.title}.nfo` : 'tvshow.nfo'), nfo, 'utf8');
  }

  /** 下载豆瓣海报存成 poster.jpg + fanart.jpg（失败则跳过，不阻塞导入）。 */
  async function downloadPoster(posterUrl: string, dir: string, names: { poster?: string; fanart?: string } = {}): Promise<void> {
    if (!posterUrl.startsWith('http')) return;
    try {
      const res = await undiciFetch(posterUrl, {
        signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': config.userAgent, Referer: 'https://movie.douban.com/' },
      });
      if (!res.ok || !res.body) return;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1000) return;
      fs.writeFileSync(path.join(dir, names.poster || 'poster.jpg'), buf);
      // 背景图（fanart）：剧集详情页的头图靠它，没有就只剩一块黑的
      fs.writeFileSync(path.join(dir, names.fanart || 'fanart.jpg'), buf);
    } catch {
      // 海报下载失败不影响导入
    }
  }

  app.post('/api/strm/export', async (request, reply) => {
    const body = (request.body || {}) as {
      resourceId?: string;
      fid?: string;
      name?: string;
      size?: number;
      title?: string;
      year?: string;
      mediaType?: string;
      baseUrl?: string;
    };
    if (!body.resourceId || !body.fid) {
      reply.code(400);
      return { error: '缺少资源或文件 ID' };
    }
    const resource = getResource(body.resourceId);
    if (!resource) {
      reply.code(404);
      return { error: '资源不存在' };
    }
    const title = (body.title || resource.title || '未命名').replace(/[/:\\?*"<>|]/g, ' ').trim();
    const year = (body.year || resource.year || '').trim();
    const mediaType = body.mediaType || resource.mediaType || 'movie';
    const fileName = (body.name || 'video.mkv').replace(/[/:\\?*"<>|]/g, ' ').trim();
    const key = signStreamKey({
      r: body.resourceId,
      f: body.fid,
      n: body.name,
      s: Number(body.size || 0),
    });
    const base = (body.baseUrl || exportBase(request)).replace(/\/+$/, '');
    const root = config.strmDir;
    const dir =
      mediaType === 'tv'
        ? path.join(root, title)
        : root;
    const strmName =
      mediaType === 'tv' ? `${fileName.replace(/\.[^.]+$/, '')}.strm` : `${title}.strm`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, strmName);
      fs.writeFileSync(filePath, `${base}/api/stream/${key}\n`, 'utf8');
      // 附带元数据：豆瓣 NFO + 海报，Emby 扫描时直接满配
      const subject = getSubject(resource.subjectId || '');
      if (subject) {
        writeNfo(dir, mediaType === 'tv' ? 'tvshow' : 'movie', subject);
        if (subject.poster) {
          if (mediaType === 'tv') await downloadPoster(subject.poster, dir);
          else await downloadPoster(subject.poster, dir, { poster: `${title}-poster.jpg`, fanart: `${title}-fanart.jpg` });
        }
      }
      const refreshed = await refreshEmbyLibrary();
      return { ok: true, path: filePath, url: `${base}/api/stream/${key}`, embyRefreshed: refreshed };
    } catch (error) {
      reply.code(500);
      return { error: errorMessage(error) };
    }
  });

  // 把整部剧导入媒体库：挑一个「分集最全」的分享，导入它的所有分集
  app.post('/api/strm/export-series', async (request, reply) => {
    const body = (request.body || {}) as { subjectId?: string; title?: string };
    if (!body.subjectId) {
      reply.code(400);
      return { error: '缺少 subjectId' };
    }
    const subject = getSubject(body.subjectId);
    if (!subject) {
      reply.code(404);
      return { error: '剧集不存在' };
    }
    const title = (body.title || subject.title).replace(/[/:\?*"<>|]/g, ' ').trim();
    const resources = listResourcesForSubject(body.subjectId, undefined, false);
    const results: Array<{ title: string; path: string }> = [];

    // 第一遍：逐个解析，找出「视频文件最多」的那个分享（通常是整季合集）
    let best: { resource: typeof resources[0]; files: Array<{ fid: string; name: string; size: number; isDir: boolean; path: string }> } | null = null;
    let bestCount = 0;
    const VIDEO_RE = /\.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i;
    for (const resource of resources) {
      try {
        if (!parseQuarkShare(resource.url, resource.password)) continue;
        const resolved = await resolveQuarkShare(resource.url, resource.password);
        const videos = (resolved.files || []).filter((item) => !item.isDir && VIDEO_RE.test(item.name));
        if (videos.length > bestCount) {
          bestCount = videos.length;
          best = { resource, files: videos };
        }
        if (videos.length >= 10) break; // 已经够多，不用再翻
      } catch {
        continue;
      }
    }

    if (!best) {
      reply.code(404);
      return { error: '没有找到可播放的剧集资源' };
    }

    const base = exportBase(request);
    const stem = title.replace(/\s+/g, '.');

    for (const video of best.files) {
      const key = signStreamKey({ r: best.resource.id, f: video.fid, n: video.name, s: Number(video.size || 0) });
      const se = parseSeasonEpisode(video.name);
      const seasonNo = se ? se.season : 1;
      const dir = path.join(config.strmDir, title, `Season ${seasonNo}`);
      fs.mkdirSync(dir, { recursive: true });
      const strmName = se
        ? `${stem}.S${String(seasonNo).padStart(2, '0')}E${String(se.episode).padStart(2, '0')}.strm`
        : `${video.name.replace(/\.[^.]+$/, '')}.strm`;
      const filePath = path.join(dir, strmName);
      fs.writeFileSync(filePath, `${base}/api/stream/${key}\n`, 'utf8');
      results.push({ title: video.name, path: filePath });
    }

    // 写剧集 NFO + 海报
    const showDir = path.join(config.strmDir, title);
    writeNfo(showDir, 'tvshow', subject);
    if (subject.poster) await downloadPoster(subject.poster, showDir);
    const refreshed = await refreshEmbyLibrary();
    return { ok: true, count: results.length, embyRefreshed: refreshed, paths: results.map((r) => r.path) };
  });

  // 电影：自动选最佳资源（真实文件最大）导入到媒体库
  app.post('/api/strm/export-best', async (request, reply) => {
    const body = (request.body || {}) as { subjectId?: string };
    if (!body.subjectId) {
      reply.code(400);
      return { error: '缺少 subjectId' };
    }
    const subject = getSubject(body.subjectId);
    if (!subject) {
      reply.code(404);
      return { error: '条目不存在' };
    }
    const resources = listResourcesForSubject(body.subjectId, undefined, false);
    for (const resource of resources) {
      try {
        if (!parseQuarkShare(resource.url, resource.password)) continue;
        const resolved = await resolveQuarkShare(resource.url, resource.password);
        const videos = (resolved.files || []).filter((item) => !item.isDir && /\.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i.test(item.name));
        if (!videos.length) continue;
        const video = videos.reduce((max, item) => ((item.size || 0) > (max.size || 0) ? item : max), videos[0]);
        const title = subject.title.replace(/[/:\?*"<>|]/g, ' ').trim();
        const key = signStreamKey({ r: resource.id, f: video.fid, n: video.name, s: Number(video.size || 0) });
        const base = exportBase(request);
        // 电影：彻底平铺——直接进媒体库根目录（`<片名>.strm` + `<片名>.nfo` + `<片名>-poster.jpg` 等）
        const dir = path.join(config.strmDir);
        fs.mkdirSync(dir, { recursive: true });
        const filePath = path.join(dir, `${title}.strm`);
        fs.writeFileSync(filePath, `${base}/api/stream/${key}\n`, 'utf8');
        writeNfo(dir, 'movie', subject);
        if (subject.poster) await downloadPoster(subject.poster, dir, { poster: `${title}-poster.jpg`, fanart: `${title}-fanart.jpg` });
        const refreshed = await refreshEmbyLibrary();
        return { ok: true, path: filePath, embyRefreshed: refreshed };
      } catch {
        continue;
      }
    }
    reply.code(404);
    return { error: '没有找到可播放的视频资源' };
  });

  app.get('/api/config', async (request) => {
    const playProxyMode = config.playProxyMode;
    let playBaseUrl = request.headers.origin || request.headers.referer || '';
    if (playBaseUrl) {
      // 保留 origin（含协议和端口）；Referer 会带页面路径，这里只取源。
      try {
        playBaseUrl = new URL(playBaseUrl).origin;
      } catch {
        playBaseUrl = playBaseUrl.replace(/\/+$/, '');
      }
    } else {
      // 0.0.0.0 是监听地址不是可访问地址，兜底换成 localhost
      const host = config.host === '0.0.0.0' ? 'localhost' : config.host;
      playBaseUrl = `http://${host}:${config.port}`;
    }

    // 直连模式：使用配置的 publicIp
    if (playProxyMode === 'direct' && config.publicIp) {
      const protocol = request.headers['x-forwarded-proto'] || 'http';
      playBaseUrl = `${protocol}://${config.publicIp}:${config.port}`;
    }

    return {
      name: '影巢',
      version: config.version,
      hasQuarkCookie: Boolean(getQuarkCookie()),
      enabledChannels: listChannels(true).length,
      player: { ...PLAYER_DEFAULTS, ...getSetting('player_prefs', {}) },
      quarkTv: {
        loggedIn: isQuarkTvLoggedIn(),
        enabled: isQuarkTvEnabled(),
        linkMode: getQuarkTvLinkMode(),
      },
      playBaseUrl,
      playProxyMode,
      // 各网盘的播放能力：direct 免登录播放、login 需登录、none 暂不支持。
      cloudCapabilities: CLOUD_CAPABILITIES,
      playableWithoutLogin: PLAYABLE_WITHOUT_LOGIN,
      // 局域网直连地址：在家用这个地址打开，播放不经过 Cloudflare。
      lanUrls: lanUrls(),
      sameNetwork: await isSameNetwork(request),
      autoLanRedirect: config.autoLanRedirect,
    };
  });

  // 图片代理：豆瓣图片有防盗链，统一从服务端转发。
// 使用 undici 的 fetch 并显式指定无代理 dispatcher，避免受 HTTPS_PROXY 环境变量影响。
  app.get('/api/image', async (request, reply) => {
    const query = request.query as { url?: string };
    let target = query.url || '';
    if (!target) {
      reply.code(400);
      return { error: '缺少 url' };
    }
    if (target.startsWith('http://')) target = `https://${target.slice(7)}`;
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      reply.code(400);
      return { error: '图片地址无效' };
    }
    if (!/(^|\.)doubanio\.com$/i.test(parsed.hostname) && !/(^|\.)douban\.com$/i.test(parsed.hostname)) {
      reply.code(403);
      return { error: '只允许代理豆瓣图片' };
    }
    // 本地磁盘缓存：海报基本不变，缓存后手机端翻页/重进详情页不再等豆瓣
    const cacheKey = crypto.createHash('sha1').update(target).digest('hex');
    const cacheDir = path.join(config.dataDir, 'image-cache');
    const cachePath = path.join(cacheDir, `${cacheKey}.bin`);
    try {
      const stat = fs.statSync(cachePath);
      if (stat.size > 1000) {
        reply.header('Content-Type', 'image/jpeg');
        reply.header('Cache-Control', 'public, max-age=604800, immutable');
        return reply.send(fs.createReadStream(cachePath));
      }
    } catch {
      // 没缓存，继续回源
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      try {
        const upstream = await undiciFetch(target, {
          headers: {
            'User-Agent': config.userAgent,
            Referer: 'https://movie.douban.com/',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: controller.signal,
          dispatcher: imageAgent,
        });
        if (!upstream.ok || !upstream.body) {
          reply.code(upstream.status || 502);
          return { error: '图片加载失败' };
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        reply.header('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
        reply.header('Cache-Control', 'public, max-age=604800, immutable');
        if (buf.length > 1000) {
          try {
            fs.mkdirSync(cacheDir, { recursive: true });
            fs.writeFileSync(cachePath, buf);
          } catch {
            // 缓存失败不影响返回
          }
        }
        return reply.send(buf);
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      reply.code(502);
      return { error: errorMessage(error) };
    }
  });

  // 视频流转发：支持 Range，可给浏览器 <video> 或外部播放器使用。
  type ProxyTarget = NonNullable<ReturnType<typeof verifyPlayToken>>;

  async function proxyStream(
    request: FastifyRequest,
    reply: FastifyReply,
    target: ProxyTarget,
    statKey: string,
  ): Promise<unknown> {
      let host = '';
      try {
        host = new URL(target.url).hostname;
      } catch {
        reply.code(400);
        return '播放地址无效';
      }
      const isQuark = /(^|\.)quark\.cn$/i.test(host);
      const headers: Record<string, string> = {
        'User-Agent': config.userAgent,
        Accept: '*/*',
        Referer: target.referer || (isQuark ? 'https://pan.quark.cn/' : ''),
      };
      if (isQuark) {
        // __puus 票据过期会让直链固定返回 412，这里先换一次新票据。
        const cookie = await refreshQuarkTicket();
        if (cookie) headers.Cookie = cookie;
      }
      const range = request.headers.range;
      // 资源站会给文件塞伪装头（如 8 字节 PNG），这里的 skip 是对外逻辑偏移
      const skip = target.skip || 0;
      if (range && !skip) headers.Range = range;

      // 播放请求诊断：记录来源、请求方式与上游主机，便于排查播放失败。
      const playUa = String(request.headers['user-agent'] || '');
      console.log(
        `[play] ${request.method} ${host}${range ? ` range=${range}` : ''} ua=${playUa}`,
      );

      // 记下这次播放的元信息，流结束时把平均/峰值速度落库。
      const traffic = playTrafficEntry(statKey);
      traffic.host = host;
      traffic.meta = target.meta;
      traffic.line = /video-play-hp/i.test(host) ? 'transcode' : 'original';
      reply.raw.on('close', () => {
        saveTrafficSample(statKey);
        console.log(
          `[play] 结束 ${host} bytes=${playTrafficEntry(statKey).bytes} saved=${playTrafficEntry(statKey).saved}${target.single ? ' single=1' : ''}`,
        );
      });

      // 外部播放器（ExoPlayer/IJK/VLC 等）对分片并发流的兼容性不如浏览器，
      // 统一走单连接渐进式转发，避免起播失败；浏览器仍走多连接并发加速。
      // TVBox 生成的播放地址（token 带 single 标记）也一律单流。
      // mpv/IINA/VLC 桌面版对 HTTP 渐进流足够健壮，放行并发拉流，
      // 否则 4K 原盘的瞬时码率只靠一条连接根本喂不满。
      const isExternalPlayer =
        target.single === true ||
        /exoplayer|ijkplayer|danmaku|mxplayer|nplayer|infuse|potplayer/i.test(playUa);

      // 夸克直链单连接带宽有限。对非 HLS 的视频流拆成多段并发拉取，
      // 让有会员的账号真正跑满多连接带宽；失败时自动回退到单流。
      if (isQuark && request.method !== 'HEAD' && !isHlsUrl(target.url) && !isExternalPlayer) {
        const abortParallel = new AbortController();
        reply.raw.on('close', () => abortParallel.abort());
        // 线路由 token 里的 c 决定：8MB 大分片从 4 路起步（在飞数据量大，
        // 起步就拉满容易互相抢速），2MB 默认从 6 路起步，两者都在 4~8 路自适应。
        const chunkMb = target.chunkMb || 0;
        const parallel = await openQuarkRangeStream({
          url: target.url,
          // PC 链 + TV 链：两条链都是原始文件字节，分片轮流分给它们叠加带宽。
          urls: [target.url, ...(target.alts || [])],
          headers,
          range,
          skipBytes: skip,
          signal: abortParallel.signal,
          ...(chunkMb ? { chunkSize: chunkMb * 1024 * 1024 } : {}),
          // 8MB 大分片直接从 8 路起播：实测 4 路约 30Mbps、8 路约 38Mbps、
          // 12 路约 49Mbps，所以没必要从 4 慢慢爬；之后再按吞吐自适应到 16。
          ...(chunkMb >= 8 ? { concurrency: 12 } : {}),
          // 统计从 CDN 实际拉取的字节，前端换算成实时网速。
          onBytes: (bytes) => addPlayBytes(statKey, bytes),
          // 并发数交给 openQuarkRangeStream 自适应（4~8 路），
          // 变化时同步给前端展示。
          onConcurrency: (value) => {
            playTrafficEntry(statKey).concurrency = value;
          },
        });
        if (parallel) {
          // 票据过期时 CDN 会回 412/403：换新票后退回单流重试一次。
          if (isQuark && (parallel.status === 412 || parallel.status === 403)) {
            parallel.cancel();
            headers.Cookie = await refreshQuarkTicket(true);
          } else {
            reply.code(parallel.status);
            for (const [key, value] of Object.entries(parallel.headers)) {
              reply.header(key, value);
            }
            reply.raw.on('close', parallel.cancel);
            return reply.send(parallel.stream);
          }
        }
      }

      try {
        // 走到这里说明是单连接拉流（HLS、小范围请求或并发失败回退）。
        // 必须走直连优先的上游请求：代理软件没开时，全局 fetch 会直接连不上。
        playTrafficEntry(statKey).concurrency = 1;
        const upstreamFetch = isQuark ? quarkFetch : mediaFetch;
        if (skip) {
          // 单流路径也要把 Range 平移到真实偏移
          headers.Range = range ? shiftRangeHeader(range, skip) : `bytes=${skip}-`;
        }
        const fetchUpstream = () =>
          upstreamFetch(target.url, {
            method: request.method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(6 * 60 * 60 * 1000),
          });
        let upstream = await fetchUpstream();
        if (isQuark && (upstream.status === 412 || upstream.status === 403)) {
          // 票据票过期：换新后再试一次，仍失败就原样返回给播放器。
          upstream.body?.cancel().catch(() => {});
          headers.Cookie = await refreshQuarkTicket(true);
          upstream = await fetchUpstream();
        }
        reply.code(skip && !range ? 200 : upstream.status);

        const contentType = upstream.headers.get('content-type') || '';
        const mightBePlaylist =
          request.method !== 'HEAD' &&
          (isHlsUrl(target.url) || /mpegurl/i.test(contentType));

        if (mightBePlaylist) {
          const text = await upstream.text();
          if (text.trimStart().startsWith('#EXTM3U')) {
            // HLS 分片、密钥和子播放列表都换成短期本机代理地址，浏览器只和影巢通信。
            const protocol = String(request.headers['x-forwarded-proto'] || 'http');
            const externalBase = `${protocol}://${request.headers.host || ''}`;
            return reply
              .header('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
              .header('Cache-Control', 'no-store')
              .send(rewriteHlsPlaylist(text, target.url, target.referer, externalBase));
          }
          return reply
            .header('Content-Type', contentType || 'text/plain; charset=utf-8')
            .header('Cache-Control', 'no-store')
            .send(text);
        }

        reply.header('Accept-Ranges', 'bytes');
        for (const key of [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'etag',
          'last-modified',
        ]) {
          let value = upstream.headers.get(key);
          if (value && skip && key === 'content-range') value = shiftContentRange(value, skip);
          if (value) reply.header(key, value);
        }
        reply.header('Cache-Control', 'no-store');
        if (request.method === 'HEAD' || !upstream.body) {
          return reply.send();
        }
        request.raw.on('close', () => {
          upstream.body?.cancel().catch(() => {});
        });
        return reply.send(
          countPlayBytes(Readable.fromWeb(upstream.body as never), statKey),
        );
      } catch (error) {
        console.error(`[play] 上游拉流失败 ${host}：`, error);
        reply.code(502);
        return `上游拉流失败：${errorMessage(error)}`;
      }
  }

  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/play/:token',
    handler: async (request, reply) => {
      const { token } = request.params as { token: string };
      const target = verifyPlayToken(token);
      reply.header('Access-Control-Allow-Origin', '*');
      if (!target) {
        reply.code(403);
        return '播放链接无效或已过期';
      }
      return proxyStream(request, reply, target, token);
    },
  });

  app.options('/api/play/:token', async (_request, reply) => {
    reply
      .header('Access-Control-Allow-Origin', '*')
      .header('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS')
      .header('Access-Control-Allow-Headers', 'Range,Content-Type');
    return reply.send();
  });

  app.get('/api/play-stats/:token', async (request, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Cache-Control', 'no-store');
    const { token } = request.params as { token: string };
    const entry = playTraffic.get(token);
    if (!entry) return { bytes: 0, speed: 0, concurrency: 0 };
    const now = Date.now();
    // 用两次轮询之间的字节增量计算瞬时速度，单位 bytes/s。
    const elapsed = Math.max(0.001, (now - entry.lastAt) / 1000);
    const speed = Math.max(0, (entry.bytes - entry.lastBytes) / elapsed);
    entry.lastBytes = entry.bytes;
    entry.lastAt = now;
    if (playTraffic.size > 200) {
      for (const [key, value] of playTraffic) {
        if (now - value.updatedAt > 5 * 60 * 1000) playTraffic.delete(key);
      }
    }
    return { bytes: entry.bytes, speed, concurrency: entry.concurrency };
  });

  app.get('/api/collections', async () => ({
    items: listCollections(),
    defs: COLLECTIONS,
  }));

  await registerTvboxRoutes(app);
  await registerCatvodRoutes(app);
}

export async function registerStatic(app: FastifyInstance): Promise<void> {
  const dist = path.join(config.root, 'dist');
  if (!fs.existsSync(dist)) return;
  const fastifyStatic = (await import('@fastify/static')).default;
  // 只让构建产物走静态通配路由，避免 /* 抢占 /api/play/:token 这类参数路由；
  // 根路径仍由下面的 SPA fallback 返回 index.html。
  await app.register(fastifyStatic, {
    root: path.join(dist, 'assets'),
    prefix: '/assets/',
  });
  for (const file of ['favicon.svg', 'favicon.ico', 'robots.txt']) {
    if (fs.existsSync(path.join(dist, file))) {
      app.get(`/${file}`, (_request, reply) => reply.sendFile(file, dist));
    }
  }
  app.setNotFoundHandler((request, reply) => {
    const url = request.raw.url || '';
    if (url.startsWith('/api/') || url.startsWith('/assets/')) {
      reply.code(404).send({ error: 'Not found' });
      return;
    }
    return reply.sendFile('index.html', dist);
  });
}

export function bootstrapSettings(): void {
  recoverStaleJobs();
  seedDefaults();
  if (getSetting('player_prefs') == null) setSetting('player_prefs', PLAYER_DEFAULTS);
}

export { upsertSubject };
