import crypto from 'node:crypto';
import { config } from './config.js';
import { quarkFetch as fetch } from './direct-fetch.js';
import { getAppSecret, getSetting, setSetting } from './db.js';
import { isQuarkTvEnabled, resolveQuarkTvPlayUrl } from './quark-tv.js';
import type { QuarkFile, QuarkResolveResult, Resource } from './types.js';

const QUARK_ORIGIN = 'https://drive-pc.quark.cn';
const QUARK_API = `${QUARK_ORIGIN}/1/clouddrive`;
const VIDEO_EXT = /\.(mp4|mkv|avi|mov|m4v|ts|webm|flv|wmv|rmvb|m2ts|iso)$/i;

export interface QuarkShareRef {
  shareId: string;
  password: string;
}

export function parseQuarkShare(url: string, password = ''): QuarkShareRef | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!/(^|\.)quark\.cn$/i.test(parsed.hostname)) return null;
    const match = parsed.pathname.match(/^\/s\/([A-Za-z0-9_-]+)/);
    if (!match) return null;
    const pwd =
      password ||
      parsed.searchParams.get('pwd') ||
      parsed.searchParams.get('password') ||
      parsed.searchParams.get('passcode') ||
      '';
    return { shareId: match[1], password: pwd };
  } catch {
    return null;
  }
}

export function getQuarkCookie(): string {
  return String(getSetting<string>('quark_cookie') || config.quarkCookie || '');
}

// 夸克 CDN 会校验 Cookie 里的 __puus 会话票据（约 3 小时过期）。
// 票据过期后说明 Cookie「看起来没问题」，但直链一律返回 412 Precondition Failed。
// 剥离旧票据后打一次 config 接口就能换到新票据，顺手写回设置。
let puusRefreshedAt = 0;
const PUUS_TTL_MS = 2 * 60 * 60 * 1000;

export async function refreshQuarkTicket(force = false): Promise<string> {
  const cookie = getQuarkCookie();
  if (!cookie) return cookie;
  if (!force && puusRefreshedAt && Date.now() - puusRefreshedAt < PUUS_TTL_MS) {
    return cookie;
  }
  try {
    const stripped = cookie
      .split(';')
      .map((item) => item.trim())
      .filter((item) => item && !item.startsWith('__puus='))
      .join('; ');
    const response = await fetch(`${QUARK_API}/config?pr=ucpro&fr=pc&uc_param_str=`, {
      headers: quarkHeaders(stripped),
      signal: AbortSignal.timeout(15000),
    });
    const setCookies = (response.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() || [];
    const puus = setCookies
      .map((line) => line.match(/(?:^|;\s*)__puus=([^;]+)/)?.[1] || '')
      .find(Boolean);
    if (!puus) return cookie;
    const next = `${stripped}; __puus=${puus}`;
    setSetting('quark_cookie', next);
    puusRefreshedAt = Date.now();
    return next;
  } catch {
    // 换票失败时沿用旧 Cookie，交给调用方按 412 处理。
    return cookie;
  }
}

function quarkHeaders(cookie = ''): Record<string, string> {
  return {
    'User-Agent': config.userAgent,
    Referer: 'https://pan.quark.cn/',
    Origin: 'https://pan.quark.cn',
    Accept: 'application/json, text/plain, */*',
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

function quarkErrorMessage(code: number, message?: string): string {
  const map: Record<number, string> = {
    41004: '分享文件不存在或已被删除',
    41006: '分享不存在或已失效',
    41008: '需要提取码',
    41009: '提取码错误',
    41010: '链接访问受限',
    41011: '分享已过期',
    31001: '需要登录（请配置夸克 Cookie）',
    31002: '登录状态已失效（请更新夸克 Cookie）',
  };
  return map[code] || message || `夸克接口错误 ${code}`;
}

export interface QuarkTokenResult {
  ok: boolean;
  status: 'valid' | 'invalid' | 'locked' | 'unknown';
  stoken?: string;
  code?: number;
  message: string;
}

export async function getQuarkShareToken(
  shareId: string,
  password = '',
): Promise<QuarkTokenResult> {
  try {
    const response = await fetch(
      `${QUARK_API}/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=`,
      {
        method: 'POST',
        headers: { ...quarkHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ pwd_id: shareId, passcode: password || '' }),
        signal: AbortSignal.timeout(10000),
      },
    );
    const body = (await response.json()) as {
      code?: number;
      message?: string;
      data?: { stoken?: string };
    };
    const code = Number(body.code ?? -1);
    if (code === 0 && body.data?.stoken) {
      return { ok: true, status: 'valid', stoken: body.data.stoken, code, message: '有效' };
    }
    if ([41004, 41006, 41011].includes(code)) {
      return { ok: false, status: 'invalid', code, message: quarkErrorMessage(code, body.message) };
    }
    if ([41008, 41009, 41010].includes(code)) {
      return { ok: false, status: 'locked', code, message: quarkErrorMessage(code, body.message) };
    }
    return {
      ok: false,
      status: 'unknown',
      code,
      message: quarkErrorMessage(code, body.message),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'unknown',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function checkQuarkLink(
  url: string,
  password = '',
): Promise<{ status: Resource['status']; code: string; message: string }> {
  const ref = parseQuarkShare(url, password);
  if (!ref) return { status: 'unknown', code: 'parse', message: '无法识别的夸克链接' };
  const result = await getQuarkShareToken(ref.shareId, ref.password);
  return {
    status: result.status,
    code: result.code == null ? '' : String(result.code),
    message: result.message,
  };
}

interface QuarkListItem {
  fid?: string;
  file_name?: string;
  file_type?: number;
  dir?: boolean;
  size?: number;
  share_fid_token?: string;
  include_items?: number;
}

async function fetchShareDetail(
  shareId: string,
  stoken: string,
  pdirFid: string,
  cookie: string,
  maxItems = 100,
): Promise<QuarkListItem[]> {
  const pageSize = 100;
  const items: QuarkListItem[] = [];
  // 整部导入时一季可能有 200+ 集，必须翻页；普通解析默认仍只取一页。
  for (let page = 1; items.length < maxItems; page++) {
    const params = new URLSearchParams({
      pr: 'ucpro',
      fr: 'pc',
      uc_param_str: '',
      pwd_id: shareId,
      stoken,
      pdir_fid: pdirFid,
      force: '0',
      _page: String(page),
      _size: String(pageSize),
      _fetch_banner: '0',
      _fetch_share: '0',
      _fetch_total: '1',
      _sort: 'file_type:asc,file_name:asc',
    });
    const response = await fetch(`${QUARK_API}/share/sharepage/detail?${params.toString()}`, {
      headers: quarkHeaders(cookie),
      signal: AbortSignal.timeout(15000),
    });
    const body = (await response.json()) as {
      code?: number;
      message?: string;
      data?: { list?: QuarkListItem[] };
    };
    if (Number(body.code) !== 0) {
      throw new Error(quarkErrorMessage(Number(body.code), body.message));
    }
    const list = body.data?.list || [];
    items.push(...list);
    if (list.length < pageSize) break;
  }
  return items.slice(0, maxItems);
}

// 转存目录名可用环境变量覆盖：同一账号跑多个觅影实例时，各用各的目录，
// 避免一个实例清理缓存时把另一个实例正在播的文件删掉。
const QUARK_SAVE_FOLDER = process.env.QUARK_SAVE_FOLDER || '觅影播放缓存';
// 改名前的转存目录：新目录不存在时继续复用，避免旧缓存变成孤儿。
const QUARK_SAVE_FOLDER_LEGACY = '影巢播放缓存';
const QUARK_ELECTRON_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.56 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 Safari/537.36 Channel/pckk_other_ch';

interface QuarkDriveItem {
  fid?: string;
  file_name?: string;
  dir?: boolean;
  size?: number;
  created_at?: number;
  updated_at?: number;
}

async function listDriveFolder(pdirFid: string, cookie: string): Promise<QuarkDriveItem[]> {
  const params = new URLSearchParams({
    pr: 'ucpro',
    fr: 'pc',
    uc_param_str: '',
    pdir_fid: pdirFid,
    _page: '1',
    _size: '200',
    _fetch_total: '1',
    _sort: 'file_type:asc,file_name:asc',
  });
  const response = await fetch(`${QUARK_API}/file/sort?${params.toString()}`, {
    headers: quarkHeaders(cookie),
    signal: AbortSignal.timeout(15000),
  });
  const body = (await response.json()) as {
    code?: number;
    message?: string;
    data?: { list?: QuarkDriveItem[] };
  };
  if (Number(body.code) !== 0) {
    throw new Error(quarkErrorMessage(Number(body.code), body.message));
  }
  return body.data?.list || [];
}

async function ensureSaveFolder(cookie: string): Promise<string> {
  const items = await listDriveFolder('0', cookie);
  const existing =
    items.find((item) => item.dir && item.file_name === QUARK_SAVE_FOLDER) ||
    items.find((item) => item.dir && item.file_name === QUARK_SAVE_FOLDER_LEGACY);
  if (existing?.fid) return String(existing.fid);

  const response = await fetch(`${QUARK_API}/file?pr=ucpro&fr=pc&uc_param_str=`, {
    method: 'POST',
    headers: { ...quarkHeaders(cookie), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pdir_fid: '0',
      file_name: QUARK_SAVE_FOLDER,
      dir_path: '',
      dir_init_lock: false,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const body = (await response.json()) as {
    code?: number;
    message?: string;
    data?: { fid?: string };
  };
  if (Number(body.code) === 0 && body.data?.fid) return String(body.data.fid);

  // 并发创建或重名时重新查一次
  const again = await listDriveFolder('0', cookie);
  const folder =
    again.find((item) => item.dir && item.file_name === QUARK_SAVE_FOLDER) ||
    again.find((item) => item.dir && item.file_name === QUARK_SAVE_FOLDER_LEGACY);
  if (folder?.fid) return String(folder.fid);
  throw new Error(body.message || '无法创建夸克转存目录');
}

export interface QuarkSpaceInfo {
  /** 总容量（字节） */
  total: number;
  used: number;
  free: number;
  /** 已使用比例 0~1 */
  ratio: number;
}

function pickNumber(source: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = Number(source[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return 0;
}

/** 查询夸克网盘容量。拿不到容量时返回 null，此时不做任何清理动作。 */
export async function getQuarkSpace(cookie = getQuarkCookie()): Promise<QuarkSpaceInfo | null> {
  if (!cookie) return null;
  const endpoints = [
    `${QUARK_API}/member?pr=ucpro&fr=pc&uc_param_str=`,
    `${QUARK_API}/capacity?pr=ucpro&fr=pc&uc_param_str=`,
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: quarkHeaders(cookie),
        signal: AbortSignal.timeout(15000),
      });
      const body = (await response.json()) as {
        code?: number;
        data?: Record<string, unknown>;
      };
      if (Number(body.code) !== 0 || !body.data) continue;
      const data = body.data;
      const member = (data.member_info || {}) as Record<string, unknown>;
      const total = pickNumber(member, ['capacity']) || pickNumber(data, [
        'capacity',
        'total_capacity',
        'total',
      ]);
      const used =
        pickNumber(member, ['use_capacity']) ||
        pickNumber(data, ['use_capacity', 'used_capacity', 'used']);
      if (total > 0) {
        const safeUsed = Math.min(used, total);
        return { total, used: safeUsed, free: Math.max(0, total - safeUsed), ratio: safeUsed / total };
      }
    } catch {
      // 换下一个端点重试
    }
  }
  return null;
}

async function deleteDriveFile(fid: string, cookie: string): Promise<boolean> {
  try {
    const response = await fetch(`${QUARK_API}/file/delete?pr=ucpro&fr=pc&uc_param_str=`, {
      method: 'POST',
      headers: { ...quarkHeaders(cookie), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action_type: 2, filelist: [fid], exclude_fids: [] }),
      signal: AbortSignal.timeout(15000),
    });
    const body = (await response.json()) as { code?: number; message?: string };
    if (Number(body.code) === 0) return true;
    console.error('[quark] 删除缓存文件失败：', quarkErrorMessage(Number(body.code), body.message));
    return false;
  } catch (error) {
    console.error('[quark] 删除缓存文件异常：', error);
    return false;
  }
}

/** 正在播放中、还在缓存有效期内的文件，清理时跳过 */
function activePlaybackFids(): Set<string> {
  const now = Date.now();
  const fids = new Set<string>();
  for (const item of savedFileCache.values()) {
    if (item.expires > now) fids.add(item.fid);
  }
  for (const item of playUrlCache.values()) {
    if (item.expires > now) fids.add(item.fid);
  }
  return fids;
}

/**
 * 转存前检查网盘剩余空间：占用超过阈值（默认 70%）时，
 * 只清理《觅影播放缓存》目录里最早转存的旧文件，用户自己原有目录和文件一律不碰。
 */
export async function ensureQuarkSpace(
  neededBytes: number,
  cookie = getQuarkCookie(),
): Promise<{ space: QuarkSpaceInfo | null; removed: number; freed: number }> {
  const space = await getQuarkSpace(cookie);
  if (!space) return { space: null, removed: 0, freed: 0 };

  const projected = (space.used + Math.max(0, neededBytes)) / space.total;
  if (projected < config.quarkSpaceThreshold) return { space, removed: 0, freed: 0 };

  const folderFid = await ensureSaveFolder(cookie);
  const items = await listDriveFolder(folderFid, cookie);
  const active = activePlaybackFids();
  // 保护最近 6 小时转存的文件：账号本身占用就超过目标值时，清理永远达不到目标，
  // 旧逻辑会把刚转存的文件也删掉，导致紧接着的播放报「file not found」。
  const protectAfter = Date.now() - 6 * 3600 * 1000;
  const candidates = items
    .filter(
      (item) =>
        !item.dir &&
        item.fid &&
        !active.has(String(item.fid)) &&
        Number(item.created_at || 0) < protectAfter,
    )
    .sort((left, right) => Number(left.created_at || 0) - Number(right.created_at || 0));

  let removed = 0;
  let freed = 0;
  let used = space.used;
  for (const item of candidates) {
    if ((used + Math.max(0, neededBytes)) / space.total <= config.quarkSpaceTarget) break;
    const fid = String(item.fid);
    if (!(await deleteDriveFile(fid, cookie))) continue;
    const size = Number(item.size || 0);
    used = Math.max(0, used - size);
    freed += size;
    removed++;
    // 已被删掉的转存文件不能再复用，顺手清掉缓存
    for (const [key, value] of savedFileCache) {
      if (value.fid === fid) savedFileCache.delete(key);
    }
    for (const [key, value] of playUrlCache) {
      if (value.fid === fid) playUrlCache.delete(key);
    }
  }

  if (removed > 0) {
    console.log(
      `[quark] 网盘占用 ${(space.ratio * 100).toFixed(1)}%，已清理《${QUARK_SAVE_FOLDER}》中 ${removed} 个旧文件，释放 ${formatBytes(freed)}`,
    );
  } else if (projected >= config.quarkSpaceThreshold) {
    console.warn(
      `[quark] 网盘占用 ${(space.ratio * 100).toFixed(1)}%，但《${QUARK_SAVE_FOLDER}》里没有可清理的旧文件`,
    );
  }
  const safeUsed = Math.min(used, space.total);
  return {
    space: {
      ...space,
      used: safeUsed,
      free: Math.max(0, space.total - safeUsed),
      ratio: safeUsed / space.total,
    },
    removed,
    freed,
  };
}

async function resolveSaveTask(data: unknown, cookie: string): Promise<string> {
  const record = (data || {}) as {
    task_id?: string;
    task_resp?: {
      data?: { status?: number; save_as?: Record<string, string[]> };
    };
  };
  const immediate =
    record.task_resp?.data?.save_as?.save_as_top_fids?.[0] ||
    record.task_resp?.data?.save_as?.save_as_select_top_fids?.[0];
  if (immediate) return immediate;

  const taskId = record.task_id;
  if (!taskId) throw new Error('夸克没有返回转存任务');
  for (let index = 0; index < 30; index++) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const params = new URLSearchParams({
      pr: 'ucpro',
      fr: 'pc',
      uc_param_str: '',
      task_id: taskId,
      retry_index: String(index),
    });
    const response = await fetch(`${QUARK_API}/task?${params.toString()}`, {
      headers: quarkHeaders(cookie),
      signal: AbortSignal.timeout(15000),
    });
    const body = (await response.json()) as {
      code?: number;
      message?: string;
      data?: { status?: number; save_as?: Record<string, string[]> };
    };
    if (Number(body.code) === 32003) {
      throw new Error('夸克网盘容量不足，无法转存这个文件');
    }
    if (Number(body.code) !== 0) {
      throw new Error(quarkErrorMessage(Number(body.code), body.message));
    }
    const saveAs = body.data?.save_as;
    const savedFid =
      saveAs?.save_as_top_fids?.[0] || saveAs?.save_as_select_top_fids?.[0];
    if (body.data?.status === 2 && savedFid) return savedFid;
    if (body.data?.status === 3) throw new Error('夸克转存任务失败');
  }
  throw new Error('夸克转存超时，请稍后重试');
}

async function saveShareFile(
  shareId: string,
  stoken: string,
  file: { fid: string; name: string; size: number; shareFidToken: string },
  folderFid: string,
  cookie: string,
): Promise<{ fid: string; reused: boolean }> {
  const existing = (await listDriveFolder(folderFid, cookie)).find(
    (item) =>
      !item.dir &&
      item.file_name === file.name &&
      (!file.size || Number(item.size || 0) === file.size),
  );
  if (existing?.fid) return { fid: String(existing.fid), reused: true };

  // 每次真正转存前先看空间：占用超过阈值就先清理本目录的旧文件，避免转存直接失败。
  await ensureQuarkSpace(file.size, cookie);

  const response = await fetch(
    `${QUARK_API}/share/sharepage/save?pr=ucpro&fr=pc&uc_param_str=`,
    {
      method: 'POST',
      headers: { ...quarkHeaders(cookie), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fid_list: [file.fid],
        fid_token_list: [file.shareFidToken],
        to_pdir_fid: folderFid,
        pwd_id: shareId,
        stoken,
        pdir_fid: '0',
        scene: 'link',
      }),
      signal: AbortSignal.timeout(20000),
    },
  );
  const body = (await response.json()) as {
    code?: number;
    message?: string;
    data?: unknown;
  };
  if (Number(body.code) !== 0) {
    throw new Error(quarkErrorMessage(Number(body.code), body.message));
  }
  return { fid: await resolveSaveTask(body.data, cookie), reused: false };
}

async function requestDownloadUrl(fid: string, cookie: string, ua: string): Promise<{
  code: number;
  message: string;
  url: string;
}> {
  const response = await fetch(
    `${QUARK_API}/file/download?pr=ucpro&fr=pc&uc_param_str=&sys=win32&ve=2.5.56&ut=&guid=`,
    {
      method: 'POST',
      headers: {
        ...quarkHeaders(cookie),
        'User-Agent': ua,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fids: [fid] }),
      signal: AbortSignal.timeout(20000),
    },
  );
  const body = (await response.json()) as {
    code?: number;
    message?: string;
    data?: unknown;
  };
  const findUrl = (value: unknown): string => {
    if (!value) return '';
    if (typeof value === 'string' && /^https?:/i.test(value)) return value;
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = findUrl(entry);
        if (found) return found;
      }
      return '';
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const key of ['download_url', 'downloadUrl', 'url', 'play_url']) {
        if (typeof record[key] === 'string' && /^https?:/i.test(record[key])) {
          return record[key];
        }
      }
      for (const entry of Object.values(record)) {
        const found = findUrl(entry);
        if (found) return found;
      }
    }
    return '';
  };
  return {
    code: Number(body.code ?? -1),
    message: body.message || '',
    url: findUrl(body.data),
  };
}

/**
 * 资源站常给 MKV 前面塞 8 字节 PNG 头来绕过内容扫描，
 * 播放器从第 0 字节解析会直接失败（一直转圈）。这里探测一下该跳过多少字节。
 */
async function detectFakePrefix(url: string, cookie: string): Promise<number> {
  try {
    const response = await fetch(url, {
      headers: { ...quarkHeaders(cookie), Range: 'bytes=0-63', 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status !== 206 || !response.body) {
      await response.body?.cancel().catch(() => {});
      return 0;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const prefixes: Array<{ len: number; magic: number[] }> = [
      { len: 8, magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }, // PNG
      { len: 3, magic: [0xff, 0xd8, 0xff] }, // JPEG
      { len: 6, magic: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] }, // GIF89a
    ];
    for (const item of prefixes) {
      if (!item.magic.every((byte, index) => buffer[index] === byte)) continue;
      const rest = buffer.subarray(item.len, item.len + 4);
      const ebml = rest[0] === 0x1a && rest[1] === 0x45 && rest[2] === 0xdf && rest[3] === 0xa3;
      const ftyp = rest.toString('ascii') === 'ftyp';
      if (ebml || ftyp) return item.len;
    }
  } catch {
    // 探测失败就按原样播
  }
  return 0;
}

async function getFileDownloadUrl(fid: string, cookie: string): Promise<string> {
  let result = await requestDownloadUrl(fid, cookie, config.userAgent);
  // 免费账号对大文件会返回 23018，换成桌面客户端 UA 可以拿到直链。
  if (result.code === 23018) {
    result = await requestDownloadUrl(fid, cookie, QUARK_ELECTRON_UA);
  }
  // 21001 = 文件还没就绪（大文件转存刚返回成功时常见），等几秒重试。
  for (let attempt = 0; result.code === 21001 && attempt < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500 + attempt * 1500));
    result = await requestDownloadUrl(fid, cookie, QUARK_ELECTRON_UA);
  }
  if (result.code !== 0) {
    throw new Error(quarkErrorMessage(result.code, result.message));
  }
  if (!result.url) throw new Error('夸克没有返回下载直链');
  return result.url;
}

// 夸克 CDN 对「单条签名 URL 的并发连接数」有明显限制：16 路全压在一条 URL 上
// 会被判超额，连接变涓流甚至被掐断（terminated）。vf 的策略是维持多条解析链接
// 轮流分片（resolveTarget=2）。这里同样多解析几条，拿到不同 CDN 入口就作为备用链。
// 解析彼此独立，并行发起（启动时少等一轮串行往返）。
async function getDownloadUrls(fid: string, cookie: string, want = 2): Promise<string[]> {
  const results = await Promise.all(
    Array.from({ length: want }, () => getFileDownloadUrl(fid, cookie).catch(() => '')),
  );
  const urls: string[] = [];
  for (const url of results) {
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

// —— 临时调试接口（排查按 fid+IP 的并发风控用，验证完可删）——
export async function debugListCacheFolder(): Promise<{
  folderFid: string;
  items: Array<{ fid: string; name: string; size: number; created: number }>;
}> {
  const cookie = getQuarkCookie();
  const folderFid = await ensureSaveFolder(cookie);
  const items = await listDriveFolder(folderFid, cookie);
  return {
    folderFid,
    items: items.map((item) => ({
      fid: String(item.fid || ''),
      name: String(item.file_name || ''),
      size: Number(item.size || 0),
      created: Number(item.created_at || 0),
    })),
  };
}

export async function debugDeleteFile(fid: string): Promise<boolean> {
  return deleteDriveFile(fid, getQuarkCookie());
}

export async function debugDownloadUrl(fid: string): Promise<string> {
  const urls = await getDownloadUrls(fid, getQuarkCookie(), 1);
  return urls[0] || '';
}

async function findShareFileToken(
  shareId: string,
  stoken: string,
  fid: string,
  cookie: string,
): Promise<string> {
  const queue: Array<{ fid: string; depth: number }> = [{ fid: '0', depth: 0 }];
  let visited = 0;
  while (queue.length && visited < 40) {
    const current = queue.shift()!;
    visited++;
    const list = await fetchShareDetail(shareId, stoken, current.fid, cookie);
    for (const item of list) {
      if (String(item.fid || '') === fid) return String(item.share_fid_token || '');
      const isDir = Boolean(item.dir) || Number(item.file_type) === 0;
      if (isDir && current.depth < 4) {
        queue.push({ fid: String(item.fid || ''), depth: current.depth + 1 });
      }
    }
  }
  return '';
}

export type QuarkPlayLine = 'transcode' | 'original';

// 播放线路解析要经过分享 token、转存目录、TV token 等多个请求，切换线路或重复播放会明显等待。
// 这里缓存「文件已转存到哪个 fid」和「各线路直链」，让原画与转码之间切换基本即时完成。
const savedFileCache = new Map<
  string,
  { fid: string; reused: boolean; expires: number }
>();
const playUrlCache = new Map<
  string,
  {
    fid: string;
    url: string;
    driver: 'tv' | 'pc';
    line: QuarkPlayLine;
    resolution?: string;
    /** 备用直链（TV 下载接口），和主链指向同一份原始字节，用于分片并发。 */
    alts?: string[];
    /** 需要跳过的伪装头长度（0 表示正常文件）。 */
    skip?: number;
    expires: number;
  }
>();
const SAVED_FILE_TTL_MS = 10 * 60 * 1000;
const PLAY_URL_TTL_MS = 5 * 60 * 1000;

// 转存结果（shareId:fid:账号 → 我的夸克里的 savedFid）持久化到 SQLite：
// savedFid 本身稳定，持久化后重启/隔天不再重复转存（省掉那 ~7 秒）。
// 若 savedFid 因「我的夸克」被清理而失效，会在取链失败时自动重转一次。
const SAVED_CACHE_KEY = 'quark_saved_cache_v1';
const SAVED_PERSIST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let savedPersistTimer: ReturnType<typeof setTimeout> | null = null;
function loadSavedCache() {
  try {
    const raw = getSetting<string>(SAVED_CACHE_KEY, '');
    if (!raw) return;
    const obj = JSON.parse(raw) as Record<string, { fid: string; expires: number }>;
    const now = Date.now();
    for (const [k, v] of Object.entries(obj)) {
      if (v && v.fid && v.expires > now) {
        savedFileCache.set(k, { fid: v.fid, reused: true, expires: v.expires });
      }
    }
  } catch {
    // 缓存损坏则忽略，重新转存即可
  }
}
function persistSavedCache() {
  if (savedPersistTimer) return;
  savedPersistTimer = setTimeout(() => {
    savedPersistTimer = null;
    try {
      const obj: Record<string, { fid: string; expires: number }> = {};
      const now = Date.now();
      for (const [k, v] of savedFileCache) {
        if (v.expires > now) obj[k] = { fid: v.fid, expires: v.expires };
      }
      setSetting(SAVED_CACHE_KEY, JSON.stringify(obj));
    } catch {
      // 写盘失败忽略
    }
  }, 3000);
}
let savedCacheLoaded = false;
function ensureSavedCacheLoaded() {
  if (savedCacheLoaded) return;
  savedCacheLoaded = true;
  loadSavedCache();
}

function pruneCache<T extends { expires: number }>(cache: Map<string, T>, limit: number) {
  const now = Date.now();
  for (const [key, value] of cache) {
    if (value.expires <= now) cache.delete(key);
  }
  if (cache.size > limit) {
    let remove = cache.size - limit;
    for (const key of cache.keys()) {
      cache.delete(key);
      if (--remove <= 0) break;
    }
  }
}

export async function resolveQuarkFileDownload(options: {
  shareUrl: string;
  password?: string;
  fid: string;
  name?: string;
  size?: number;
  line?: QuarkPlayLine;
  /** 写进播放 token 的元信息，用于速度采样统计。 */
  meta?: PlayTokenMeta;
  /** 播放代理的分片大小（MB）；不传用默认 2MB。 */
  chunkMb?: number;
  /** 标记单流播放（TVBox 等客户端），播放代理不再拆并发分片。 */
  single?: boolean;
  /** TV 转码线路偏好的分辨率（如 'high' 1080p）；不传按最高画质。 */
  tvResolution?: string;
}, _retrySave = false): Promise<{
  proxyUrl: string;
  directUrl: string;
  altUrls?: string[];
  skipBytes?: number;
  savedFid: string;
  reused: boolean;
  driver: 'tv' | 'pc';
  line: QuarkPlayLine;
  resolution?: string;
}> {
  ensureSavedCacheLoaded();
  const ref = parseQuarkShare(options.shareUrl, options.password);
  if (!ref) throw new Error('不是有效的夸克分享链接');
  if (!options.fid) throw new Error('缺少文件 ID');
  const cookie = getQuarkCookie();
  if (!cookie) {
    throw new Error('解析播放需要先配置夸克 Cookie');
  }
  // Cookie 变了通常意味着换了账号，缓存键要区分开。
  const accountTag = crypto.createHash('sha1').update(cookie).digest('hex').slice(0, 10);
  const savedKey = `${ref.shareId}:${options.fid}:${accountTag}`;
  const cachedSaved = savedFileCache.get(savedKey);
  let saved = cachedSaved && cachedSaved.expires > Date.now() ? cachedSaved : null;
  if (!saved) {
    try {
      const token = await getQuarkShareToken(ref.shareId, ref.password);
      if (!token.ok || !token.stoken) throw new Error(token.message);

      // share_fid_token 是一次性凭证：每次转存前都要用当前 stoken 重新获取，
      // 不能复用解析列表时拿到的旧 token，否则会报“转存文件token校验异常”。
      const shareFidToken = await findShareFileToken(
        ref.shareId,
        token.stoken,
        options.fid,
        cookie,
      );
      if (!shareFidToken) throw new Error('没有找到文件的分享凭证，请重新解析');

      const folderFid = await ensureSaveFolder(cookie);
      const result = await saveShareFile(
        ref.shareId,
        token.stoken,
        {
          fid: options.fid,
          name: options.name || options.fid,
          size: Number(options.size || 0),
          shareFidToken,
        },
        folderFid,
        cookie,
      );
      saved = {
        fid: result.fid,
        reused: result.reused,
        expires: Date.now() + SAVED_PERSIST_TTL_MS,
      };
      savedFileCache.set(savedKey, saved);
      pruneCache(savedFileCache, 500);
      persistSavedCache();
    } catch (e) {
      // 自建/自有分享无法转存，或分享目录层级太深找不到凭证：
      // 文件本来就在本人网盘里，直接按原生 fid 取下载直链即可，无需转存。
      const ownUrls = await getDownloadUrls(options.fid, cookie, 1).catch(() => [] as string[]);
      if (!ownUrls || !ownUrls[0]) throw e;
      saved = {
        fid: options.fid,
        reused: true,
        expires: Date.now() + SAVED_PERSIST_TTL_MS,
      };
      savedFileCache.set(savedKey, saved);
      pruneCache(savedFileCache, 500);
      persistSavedCache();
    }
  }
  // 线路由播放端按需选择：
  // - transcode：TV 视频 CDN 的转码流，起播和拖动最快；
  // - original：TV 原文件直链，画质无损。
  // TV 未启用或接口异常时统一回退 PC 原文件直链。
  const line: QuarkPlayLine = options.line === 'original' ? 'original' : 'transcode';
  const playKey = `${saved.fid}:${line}`;
  const cachedPlay = playUrlCache.get(playKey);
  if (cachedPlay && cachedPlay.expires > Date.now()) {
    return {
      proxyUrl: signPlayUrl(
        cachedPlay.url,
        'https://pan.quark.cn/',
        6 * 3600,
        options.meta,
        options.chunkMb,
        options.single,
        cachedPlay.alts,
        cachedPlay.skip || 0,
      ),
      directUrl: cachedPlay.url,
      altUrls: cachedPlay.alts || [],
      skipBytes: cachedPlay.skip || 0,
      savedFid: saved.fid,
      reused: saved.reused,
      driver: cachedPlay.driver,
      line,
      ...(cachedPlay.resolution ? { resolution: cachedPlay.resolution } : {}),
    };
  }
  // TV 转码/下载链和 PC 直链相互独立，并行解析：冷启动时少等一轮往返，
  // 切换线路也更快。任一路失败不影响另一路。
  // TV 链只是原画的备用入口，最多等 8 秒，别让异常的 TV 接口拖慢起播。
  const tvPromise = isQuarkTvEnabled()
    ? resolveQuarkTvPlayUrl(
        saved.fid,
        line === 'original' ? 'download' : 'streaming',
        options.tvResolution,
      ).catch(() => null)
    : Promise.resolve(null);
  const [tv, pcUrls] = await Promise.all([
    Promise.race([
      tvPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
    ]),
    getDownloadUrls(saved.fid, cookie, 4),
  ]);
  const tvUrl = tv?.url || '';
  const resolution = tv?.resolution || '';
  // PC 直链和 TV 下载直链指向同一个文件的同一段原始字节（可用 MD5 校验），
  // 所以原画线路可以多条链一起拉分片，把单账号的带宽叠加起来。
  // PC 直链多解析几条：不同 CDN 入口轮流分片，避开单 URL 的并发限制。
  const pcUrl = pcUrls[0] || '';
  const directUrl = pcUrl || tvUrl;
  if (!directUrl) {
    // 持久化的 savedFid 可能因「我的夸克」被清理而失效：清掉缓存重转一次
    if (!_retrySave && savedFileCache.has(savedKey)) {
      savedFileCache.delete(savedKey);
      for (const [pk, pv] of playUrlCache) {
        if (pv.fid === saved.fid) playUrlCache.delete(pk);
      }
      persistSavedCache();
      return resolveQuarkFileDownload(options, true);
    }
    throw new Error('夸克没有返回播放直链');
  }
  const driver: 'tv' | 'pc' = pcUrl ? 'pc' : 'tv';
  // 按 CDN 入口去重：夸克常把多条 PC 直链给到同一台 CDN，全塞进 alts 会把
  // 独立的快线（如 TV 线）稀释掉，分片大多落到慢机。每个 host 只保留一条。
  const rawAlts = line === 'original' ? [tvUrl, ...pcUrls.slice(1)] : pcUrls.slice(1);
  const seenHosts = new Set<string>([new URL(directUrl).host]);
  const alts = rawAlts.filter((item) => {
    if (!item || item === directUrl) return false;
    let host = '';
    try {
      host = new URL(item).host;
    } catch {
      return false;
    }
    if (seenHosts.has(host)) return false;
    seenHosts.add(host);
    return true;
  });
  // 只在原画线路上做伪头修正：转码流是另一套字节，不能套用。
  const skipBytes = line === 'original' ? await detectFakePrefix(directUrl, cookie) : 0;
  playUrlCache.set(playKey, {
    fid: saved.fid,
    url: directUrl,
    driver,
    line,
    ...(resolution ? { resolution } : {}),
    ...(alts.length ? { alts } : {}),
    ...(skipBytes ? { skip: skipBytes } : {}),
    expires: Date.now() + PLAY_URL_TTL_MS,
  });
  pruneCache(playUrlCache, 500);
  return {
    proxyUrl: signPlayUrl(
      directUrl,
      'https://pan.quark.cn/',
      6 * 3600,
      options.meta,
      options.chunkMb,
      options.single,
      alts,
      skipBytes,
    ),
    directUrl,
    altUrls: alts,
    skipBytes,
    savedFid: saved.fid,
    reused: saved.reused,
    driver,
    line,
    ...(resolution ? { resolution } : {}),
  };
}

export async function resolveQuarkShare(
  url: string,
  password = '',
  options: { maxVideos?: number; maxDirs?: number } = {},
): Promise<QuarkResolveResult> {
  const maxVideos = Math.max(1, Math.min(options.maxVideos ?? 40, 2000));
  const maxDirs = Math.max(1, Math.min(options.maxDirs ?? 40, 500));
  const ref = parseQuarkShare(url, password);
  if (!ref) throw new Error('不是有效的夸克分享链接');
  const cookie = getQuarkCookie();
  if (!cookie) {
    throw new Error(
      '解析播放需要先在「设置」中配置夸克 Cookie。未配置时仍可复制分享链接，在夸克 App/网页中打开。',
    );
  }
  const token = await getQuarkShareToken(ref.shareId, ref.password);
  if (!token.ok || !token.stoken) {
    throw new Error(token.message);
  }

  const files: QuarkFile[] = [];
  const queue: Array<{ fid: string; path: string; depth: number }> = [
    { fid: '0', path: '', depth: 0 },
  ];
  let visited = 0;
  while (queue.length && visited < maxDirs) {
    const current = queue.shift()!;
    visited++;
    const list = await fetchShareDetail(
      ref.shareId,
      token.stoken,
      current.fid,
      cookie,
      Math.max(100, maxVideos),
    );
    for (const item of list) {
      const name = item.file_name || '未命名';
      const path = current.path ? `${current.path}/${name}` : name;
      const isDir = Boolean(item.dir) || Number(item.file_type) === 0;
      if (isDir) {
        if (current.depth < 3) {
          queue.push({ fid: String(item.fid || ''), path, depth: current.depth + 1 });
        }
        continue;
      }
      files.push({
        fid: String(item.fid || ''),
        name,
        size: Number(item.size || 0),
        isDir: false,
        path,
      });
    }
    if (!list.length && current.fid === '0') {
      throw new Error(
        '分享目录为空：Cookie 可能未生效，或该分享需要额外权限。请更新夸克 Cookie 后重试。',
      );
    }
  }

  const videos = files.filter((file) => VIDEO_EXT.test(file.name)).slice(0, maxVideos);
  if (!videos.length) {
    return {
      shareId: ref.shareId,
      files,
      message: '没有识别到视频文件',
    };
  }

  // 夸克分享文件不能直接取下载直链，必须转存到自己的网盘后再取。
  // 这里只返回文件列表，真正播放时再按需转存单个文件。
  return {
    shareId: ref.shareId,
    files: videos,
    message: '',
  };
}

export interface PlayTokenMeta {
  /** 影片标题 */
  title?: string;
  /** 文件名 */
  fileName?: string;
  subjectId?: string;
}

export function signPlayUrl(
  url: string,
  referer = '',
  ttlSeconds = 6 * 3600,
  meta?: PlayTokenMeta,
  chunkMb?: number,
  /** 标记为单流播放（TVBox 等外部客户端用），播放代理不再拆并发分片。 */
  single = false,
  /** 备用直链：和主链同内容，播放代理会把分片轮流分给它们。 */
  alts: string[] = [],
  /** 需要跳过的伪装头字节数。 */
  skip = 0,
): string {
  const payload = JSON.stringify({
    u: url,
    r: referer,
    e: Math.floor(Date.now() / 1000) + ttlSeconds,
    ...(meta ? { m: meta } : {}),
    // 分片大小随 token 一起签名：播放时按签名值决定并发拉流的分块策略。
    ...(chunkMb ? { c: chunkMb } : {}),
    ...(single ? { s: 1 } : {}),
    ...(alts.length ? { a: alts } : {}),
    ...(skip ? { k: skip } : {}),
  });
  const encoded = Buffer.from(payload).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getAppSecret())
    .update(encoded)
    .digest('base64url');
  return `/api/play/${encoded}.${signature}`;
}

// HLS 播放列表里有成百上千个分片。如果把完整的上游 URL 签进每个分片地址，
// 播放列表会膨胀到数 MB；这里用短 ID 映射到内存，重启后重新解析即可。
const shortPlayTargets = new Map<
  string,
  { url: string; referer: string; expires: number }
>();

export function signShortPlayUrl(
  url: string,
  referer = '',
  ttlSeconds = 6 * 3600,
): string {
  const now = Date.now();
  if (shortPlayTargets.size > 20000) {
    for (const [key, value] of shortPlayTargets) {
      if (value.expires <= now) shortPlayTargets.delete(key);
    }
    // 仍然过多时删掉最早的一批，避免长期运行内存无限增长。
    if (shortPlayTargets.size > 30000) {
      let remove = shortPlayTargets.size - 20000;
      for (const key of shortPlayTargets.keys()) {
        shortPlayTargets.delete(key);
        if (--remove <= 0) break;
      }
    }
  }
  const id = crypto.randomBytes(12).toString('base64url');
  shortPlayTargets.set(id, {
    url,
    referer,
    expires: now + ttlSeconds * 1000,
  });
  return `/api/play/s.${id}`;
}

/** 定时测速探针用：从仍在有效期的原画直链缓存里挑一条，避免重新转存消耗空间。 */
export function pickCachedPlayTarget(): {
  url: string;
  referer: string;
  line: string;
  host: string;
  fileName: string;
} | null {
  const now = Date.now();
  let fallback: { url: string; line: string; fid: string } | null = null;
  for (const item of playUrlCache.values()) {
    if (item.expires <= now) continue;
    if (item.line === 'original') {
      fallback = { url: item.url, line: item.line, fid: item.fid };
      break;
    }
    if (!fallback) fallback = { url: item.url, line: item.line, fid: item.fid };
  }
  if (!fallback) return null;
  let host = '';
  try {
    host = new URL(fallback.url).host;
  } catch {
    host = '';
  }
  return {
    url: fallback.url,
    referer: 'https://pan.quark.cn/',
    line: fallback.line,
    host,
    fileName: fallback.line === 'transcode' ? 'TV 转码线路' : '原画直链',
  };
}

export function verifyPlayToken(
  token: string,
): {
  url: string;
  referer: string;
  meta?: PlayTokenMeta;
  chunkMb?: number;
  single?: boolean;
  alts?: string[];
  skip?: number;
} | null {
  if (token.startsWith('s.')) {
    const id = token.slice(2);
    const target = shortPlayTargets.get(id);
    if (!target) return null;
    if (target.expires <= Date.now()) {
      shortPlayTargets.delete(id);
      return null;
    }
    return { url: target.url, referer: target.referer };
  }
  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;
  const expected = crypto
    .createHmac('sha256', getAppSecret())
    .update(encoded)
    .digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      u?: string;
      r?: string;
      e?: number;
      m?: PlayTokenMeta;
      c?: number;
      s?: number;
      a?: string[];
      k?: number;
    };
    if (!payload.u || !payload.e || payload.e < Math.floor(Date.now() / 1000)) return null;
    return {
      url: payload.u,
      referer: payload.r || '',
      ...(payload.m ? { meta: payload.m } : {}),
      ...(typeof payload.c === 'number' && payload.c > 0 ? { chunkMb: payload.c } : {}),
      ...(payload.s === 1 ? { single: true } : {}),
      ...(Array.isArray(payload.a) ? { alts: payload.a.filter((x) => typeof x === 'string') } : {}),
      ...(typeof payload.k === 'number' && payload.k > 0 ? { skip: payload.k } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 长期有效的播放 key：给 Emby 的 .strm 用。
 * 和 /api/play 的 token 不同，这里只签「资源 + 文件」，每次访问再重新解析直链，
 * 所以夸克直链过期也不影响，strm 文件可以一直用。
 */
export function signStreamKey(
  payload: { r: string; f: string; n?: string; s?: number },
  ttlSeconds = 365 * 24 * 3600,
): string {
  const body = JSON.stringify({ ...payload, e: Math.floor(Date.now() / 1000) + ttlSeconds });
  const encoded = Buffer.from(body).toString('base64url');
  const signature = crypto.createHmac('sha256', getAppSecret()).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyStreamKey(
  key: string,
): { r: string; f: string; n?: string; s?: number } | null {
  const [encoded, signature] = key.split('.');
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac('sha256', getAppSecret()).update(encoded).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      r?: string;
      f?: string;
      n?: string;
      s?: number;
      e?: number;
    };
    if (!payload.r || !payload.f || !payload.e || payload.e < Math.floor(Date.now() / 1000)) return null;
    return { r: payload.r, f: payload.f, n: payload.n, s: payload.s };
  } catch {
    return null;
  }
}

export function formatBytes(size: number): string {
  if (!size || size < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = size;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`;
}
