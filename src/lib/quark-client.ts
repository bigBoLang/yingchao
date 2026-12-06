import { sha256 } from 'js-sha256';
import type { QuarkFile, Resource } from '../types';

// 浏览器直连夸克开放接口。所有请求都带 x-pan 签名头，token 只存在 localStorage，
// 不会发给觅影服务端（除了 TV 换 token 的最后一步无状态转发）。

declare const __QUARK_TV_SIGN_KEY__: string;

const OPEN_API = 'https://open-api-drive.quark.cn';
const PC_CLIENT_ID = 'third_party_agent';
// 夸克官方网盘 Skill 的公开客户端密钥（随 Skill 分发，用于 /open/v1 签名）。
const PC_SIGN_KEY = 'cf134812e2de4032bd1cb7c3727e84b3';
const TV_CLIENT_ID = 'd3194e61504e493eb6222857bccfed94';
const TV_SIGN_KEY = typeof __QUARK_TV_SIGN_KEY__ === 'string' ? __QUARK_TV_SIGN_KEY__ : '';
const TV_APP_VER = '1.8.2.2';

const LS = {
  pc: 'miyin.quark.pc.v1',
  tv: 'miyin.quark.tv.v1',
  agent: 'miyin.quark.agent.v1',
  pcDevice: 'miyin.quark.pc-device.v1',
  tvDevice: 'miyin.quark.tv-device.v1',
  saved: 'miyin.quark.saved.v1',
};

const LS_PREFIX = 'miyin.quark.';
const LEGACY_LS_PREFIX = 'yingchao.quark.';

export type QuarkQuality = 'low' | 'normal' | 'high' | 'super' | '2k' | '4k';
export const QUARK_QUALITIES: Array<{ value: QuarkQuality; label: string }> = [
  { value: 'low', label: '极速' },
  { value: 'normal', label: '流畅' },
  { value: 'high', label: '高清 1080P' },
  { value: 'super', label: '超清' },
  { value: '2k', label: '2K' },
  { value: '4k', label: '4K' },
];

export interface QuarkTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  deviceId: string;
  userId?: string;
}

export interface QuarkAccount {
  pc: QuarkTokens | null;
  tv: QuarkTokens | null;
}

export interface ShareMeta {
  shareId: string;
  password: string;
  stoken: string;
  title: string;
  totalFiles: number;
  files: QuarkFile[];
}

export interface PlayResult {
  url: string;
  quality: QuarkQuality | 'original';
  resolution: string;
  via: 'tv' | 'download';
  savedFid: string;
  warning?: string;
}

export class QuarkAuthError extends Error {
  kind: 'pc' | 'tv';
  constructor(kind: 'pc' | 'tv', message?: string) {
    super(
      message ||
        (kind === 'pc'
          ? '需要先扫码登录夸克网盘（PC）才能转存'
          : '需要先扫码登录夸克 TV 才能播放压缩画质'),
    );
    this.name = 'QuarkAuthError';
    this.kind = kind;
  }
}

export class QuarkApiError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message || `夸克接口错误 ${code}`);
    this.name = 'QuarkApiError';
    this.code = code;
  }
}

// ---------- 本地存储 ----------

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式 / 空间不足时忽略，登录状态只在本次页面有效
  }
}

// 项目改名后，把旧的 yingchao.quark.* 键迁到新前缀，保留登录状态。
let legacyStorageMigrated = false;
function migrateLegacyStorage(): void {
  if (legacyStorageMigrated || typeof localStorage === 'undefined') return;
  legacyStorageMigrated = true;
  for (const key of Object.values(LS)) {
    if (!key.startsWith(LS_PREFIX)) continue;
    try {
      if (localStorage.getItem(key) != null) continue;
      const value = localStorage.getItem(LEGACY_LS_PREFIX + key.slice(LS_PREFIX.length));
      if (value != null) localStorage.setItem(key, value);
    } catch {
      // 隐私模式下忽略
    }
  }
}
migrateLegacyStorage();

function readTokens(key: string): QuarkTokens | null {
  const value = readJson<QuarkTokens | null>(key, null);
  if (!value || typeof value.accessToken !== 'string' || !value.accessToken) return null;
  return {
    accessToken: value.accessToken,
    refreshToken: String(value.refreshToken || ''),
    expiresAt: Number(value.expiresAt || 0),
    deviceId: String(value.deviceId || ''),
    ...(value.userId ? { userId: String(value.userId) } : {}),
  };
}

function randomHex(bytes = 16): string {
  const array = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(array);
  } else {
    for (let index = 0; index < array.length; index++) {
      array[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(array, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function getPcDeviceId(): string {
  let id = localStorage.getItem(LS.pcDevice);
  if (!id) {
    id = randomHex(16);
    localStorage.setItem(LS.pcDevice, id);
  }
  return id;
}

function getTvDeviceId(): string {
  let id = localStorage.getItem(LS.tvDevice);
  if (!id) {
    id = randomHex(16);
    localStorage.setItem(LS.tvDevice, id);
  }
  return id;
}

interface AgentInfo {
  clientDeviceId: string;
  deviceName: string;
  agentId: string;
  workDir: string;
}

function getAgentInfo(): AgentInfo {
  const saved = readJson<AgentInfo | null>(LS.agent, null);
  if (saved?.clientDeviceId) return saved;
  const info: AgentInfo = {
    clientDeviceId: getPcDeviceId(),
    deviceName: '觅影网页版',
    agentId: 'miyin-web',
    workDir: '/',
  };
  writeJson(LS.agent, info);
  return info;
}

// ---------- 登录状态 ----------

const listeners = new Set<() => void>();
let storageBound = false;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeQuarkAccount(listener: () => void): () => void {
  listeners.add(listener);
  if (!storageBound && typeof window !== 'undefined') {
    storageBound = true;
    window.addEventListener('storage', (event) => {
      if (
        !event.key ||
        !(event.key.startsWith(LS_PREFIX) || event.key.startsWith(LEGACY_LS_PREFIX))
      )
        return;
      emit();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export function getQuarkAccount(): QuarkAccount {
  return { pc: readTokens(LS.pc), tv: readTokens(LS.tv) };
}

export function isPcLoggedIn(): boolean {
  return Boolean(readTokens(LS.pc)?.accessToken);
}

export function isTvLoggedIn(): boolean {
  return Boolean(readTokens(LS.tv)?.accessToken);
}

export function logoutQuark(kind: 'pc' | 'tv'): void {
  try {
    localStorage.removeItem(kind === 'pc' ? LS.pc : LS.tv);
  } catch {
    // ignore
  }
  emit();
}

function savePcTokens(tokens: QuarkTokens): void {
  writeJson(LS.pc, tokens);
  emit();
}

function saveTvTokens(tokens: QuarkTokens): void {
  writeJson(LS.tv, tokens);
  emit();
}

// ---------- 签名与请求 ----------

function reqId(): string {
  return randomHex(16);
}

interface SignedOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

async function signedRequest(
  path: string,
  signKey: string,
  clientId: string,
  options: SignedOptions = {},
): Promise<Record<string, unknown>> {
  if (!signKey) throw new Error('缺少夸克签名密钥，请检查服务端 / 构建环境配置');
  const method = options.method || 'GET';
  const timestamp = Date.now().toString();
  const token = sha256(`${method}&${path}&${timestamp}&${signKey}`);
  const url = new URL(`${OPEN_API}${path}`);
  for (const [key, value] of Object.entries(options.query || {})) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'x-pan-client-id': clientId,
    'x-pan-tm': timestamp,
    'x-pan-token': token,
  };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(url.toString(), {
    method,
    headers,
    body,
    credentials: 'omit',
  });
  const text = await response.text();
  try {
    return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  } catch {
    throw new Error(`夸克接口返回异常（HTTP ${response.status}）：${text.slice(0, 120)}`);
  }
}

function errorText(data: Record<string, unknown>): string {
  return String(data.error_info || data.message || data.agent_msg || '夸克接口返回错误');
}

function errorCode(data: Record<string, unknown>): number {
  return Number(data.errno ?? data.code ?? -1);
}

function toMs(value: unknown): number | undefined {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return undefined;
  return number < 1e12 ? number * 1000 : number;
}

function normalizePcTokens(data: Record<string, unknown>, deviceId: string): QuarkTokens {
  const expiresAt =
    toMs(data.access_token_expires_at) || Date.now() + (Number(data.expires_in) || 3600) * 1000;
  return {
    accessToken: String(data.access_token || ''),
    refreshToken: String(data.refresh_token || ''),
    expiresAt,
    deviceId: String(data.device_id || deviceId || ''),
    ...(data.user_id ? { userId: String(data.user_id) } : {}),
  };
}

// ---------- PC 账号（官方网盘 Skill OAuth） ----------

export interface PcLoginStart {
  authorizePageUrl: string;
  pageCode: string;
}

export async function startPcLogin(): Promise<PcLoginStart> {
  const agent = getAgentInfo();
  const data = await signedRequest('/agent/v1/get_authorize_page_url', PC_SIGN_KEY, PC_CLIENT_ID, {
    method: 'POST',
    query: { req_id: reqId() },
    body: {
      client_device_id: agent.clientDeviceId,
      device_name: agent.deviceName,
      agent_id: agent.agentId,
      client_id: PC_CLIENT_ID,
      work_dir: agent.workDir,
    },
  });
  if (Number(data.status) !== 0) throw new QuarkApiError(errorCode(data), errorText(data));
  const payload = (data.data || {}) as Record<string, unknown>;
  const authorizePageUrl = String(payload.authorize_page_url || '');
  const pageCode = String(payload.page_code || '');
  if (!authorizePageUrl || !pageCode) throw new Error('夸克没有返回授权二维码');
  return { authorizePageUrl, pageCode };
}

export async function pollPcLogin(pageCode: string): Promise<{ done: boolean; message?: string }> {
  const agent = getAgentInfo();
  const data = await signedRequest(
    '/agent/v1/oauth/get_aac_by_pagecode',
    PC_SIGN_KEY,
    PC_CLIENT_ID,
    { query: { req_id: reqId(), page_code: pageCode } },
  );
  if (Number(data.status) !== 0) throw new QuarkApiError(errorCode(data), errorText(data));
  const payload = (data.data || {}) as Record<string, unknown>;
  const authCode = String(payload.agent_auth_code || '');
  if (!authCode) return { done: false, message: String(payload.status || '') };

  const result = await signedRequest(
    '/agent/v1/oauth/agent_auth_code',
    PC_SIGN_KEY,
    PC_CLIENT_ID,
    {
      query: {
        req_id: reqId(),
        agent_auth_code: authCode,
        client_device_id: agent.clientDeviceId,
        device_name: agent.deviceName,
        agent_id: agent.agentId,
        work_dir: agent.workDir,
      },
    },
  );
  if (Number(result.status) !== 0) throw new QuarkApiError(errorCode(result), errorText(result));
  const tokens = normalizePcTokens((result.data || {}) as Record<string, unknown>, agent.clientDeviceId);
  if (!tokens.accessToken) throw new Error('夸克授权成功但没有返回 access_token');
  savePcTokens(tokens);
  return { done: true };
}

export async function refreshPcTokens(tokens: QuarkTokens): Promise<QuarkTokens> {
  if (!tokens.refreshToken) throw new QuarkAuthError('pc', '夸克 PC 登录已过期，请重新扫码');
  const data = await signedRequest(
    '/agent/v1/oauth/access_token/rotate',
    PC_SIGN_KEY,
    PC_CLIENT_ID,
    {
      method: 'POST',
      query: { req_id: reqId() },
      body: { refresh_token: tokens.refreshToken, device_id: tokens.deviceId },
    },
  );
  if (Number(data.status) !== 0) {
    logoutQuark('pc');
    throw new QuarkAuthError('pc', errorText(data) || '夸克 PC 登录已过期，请重新扫码');
  }
  const next = normalizePcTokens((data.data || {}) as Record<string, unknown>, tokens.deviceId);
  if (!next.accessToken) throw new QuarkAuthError('pc', '夸克 PC 登录已过期，请重新扫码');
  savePcTokens(next);
  return next;
}

async function pcTokens(): Promise<QuarkTokens> {
  let tokens = readTokens(LS.pc);
  if (!tokens) throw new QuarkAuthError('pc');
  if (tokens.expiresAt && tokens.expiresAt < Date.now() + 60_000) {
    tokens = await refreshPcTokens(tokens);
  }
  return tokens;
}

function pcDeviceParams(deviceId: string): Record<string, string> {
  return {
    app_ver: '1.0.25',
    device_id: deviceId || getPcDeviceId(),
    device_brand: 'Xiaomi',
    platform: 'pc',
    device_name: '觅影网页版',
    device_model: 'Web',
    build_device: 'Web',
    build_product: 'Web',
    device_gpu: 'Web',
    activity_rect: '{}',
    channel: 'GENERAL',
  };
}

async function pcRequest(
  path: string,
  options: SignedOptions = {},
  retry = true,
): Promise<Record<string, unknown>> {
  const tokens = await pcTokens();
  const data = await signedRequest(path, PC_SIGN_KEY, PC_CLIENT_ID, {
    ...options,
    query: {
      req_id: reqId(),
      access_token: tokens.accessToken,
      ...pcDeviceParams(tokens.deviceId),
      ...(options.query || {}),
    },
  });
  if (Number(data.status) !== 0) {
    const code = errorCode(data);
    if (retry && (code === 10001 || code === 11001 || code === 11002)) {
      const next = await refreshPcTokens(tokens);
      return pcRequest(path, options, false).catch((error) => {
        if (error instanceof QuarkAuthError) throw error;
        // refresh 成功但请求仍失败，继续抛出原错误
        void next;
        throw error;
      });
    }
    throw new QuarkApiError(code, errorText(data));
  }
  return data;
}

// ---------- TV 账号 ----------

export interface TvLoginStart {
  qrData: string;
  queryToken: string;
  deviceId: string;
}

function tvDeviceParams(deviceId: string): Record<string, string> {
  return {
    app_ver: TV_APP_VER,
    device_id: deviceId,
    device_brand: 'Xiaomi',
    platform: 'tv',
    device_name: 'M2004J7AC',
    device_model: 'M2004J7AC',
    build_device: 'M2004J7AC',
    build_product: 'M2004J7AC',
    device_gpu: 'Adreno (TM) 550',
    activity_rect: '{}',
    channel: 'GENERAL',
  };
}

export async function startTvLogin(): Promise<TvLoginStart> {
  if (!TV_SIGN_KEY) throw new Error('构建时没有找到 QUARK_TV_SIGN_KEY，TV 扫码不可用');
  const deviceId = getTvDeviceId();
  const data = await signedRequest('/oauth/authorize', TV_SIGN_KEY, TV_CLIENT_ID, {
    query: {
      req_id: reqId(),
      access_token: '',
      ...tvDeviceParams(deviceId),
      auth_type: 'code',
      client_id: TV_CLIENT_ID,
      scope: 'netdisk',
      qrcode: '1',
      qr_width: '460',
      qr_height: '460',
    },
  });
  if (Number(data.status) >= 400 || Number(data.errno ?? 0) !== 0) {
    throw new QuarkApiError(errorCode(data), errorText(data));
  }
  const qrData = String(data.qr_data || '');
  const queryToken = String(data.query_token || '');
  if (!qrData || !queryToken) throw new Error('夸克 TV 没有返回登录二维码');
  return {
    qrData: qrData.startsWith('data:') ? qrData : `data:image/jpeg;base64,${qrData}`,
    queryToken,
    deviceId,
  };
}

function normalizeTvTokens(data: Record<string, unknown>, deviceId: string): QuarkTokens {
  const expiresAt =
    toMs(data.access_token_expires_at) || Date.now() + (Number(data.expires_in) || 604800) * 1000;
  return {
    accessToken: String(data.access_token || ''),
    refreshToken: String(data.refresh_token || ''),
    expiresAt,
    deviceId,
  };
}

async function exchangeTvWithServer(body: Record<string, string>): Promise<QuarkTokens> {
  const response = await fetch('/api/quark/tv/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || !data.access_token) {
    throw new Error(String(data.error || '夸克 TV 换取 token 失败'));
  }
  return normalizeTvTokens(data, body.deviceId || '');
}

export async function pollTvLogin(
  queryToken: string,
  deviceId: string,
): Promise<{ done: boolean }> {
  const data = await signedRequest('/oauth/code', TV_SIGN_KEY, TV_CLIENT_ID, {
    query: {
      req_id: reqId(),
      access_token: '',
      ...tvDeviceParams(deviceId),
      client_id: TV_CLIENT_ID,
      scope: 'netdisk',
      query_token: queryToken,
    },
  });
  if (Number(data.status) >= 400 || Number(data.errno ?? 0) !== 0) {
    throw new QuarkApiError(errorCode(data), errorText(data));
  }
  const code = String(data.code || '');
  if (!code) return { done: false };
  const tokens = await exchangeTvWithServer({ code, deviceId });
  saveTvTokens(tokens);
  return { done: true };
}

export async function refreshTvTokens(tokens: QuarkTokens): Promise<QuarkTokens> {
  if (!tokens.refreshToken) throw new QuarkAuthError('tv', '夸克 TV 登录已过期，请重新扫码');
  try {
    const next = await exchangeTvWithServer({
      refreshToken: tokens.refreshToken,
      deviceId: tokens.deviceId,
    });
    saveTvTokens(next);
    return next;
  } catch (error) {
    logoutQuark('tv');
    throw new QuarkAuthError(
      'tv',
      error instanceof Error ? error.message : '夸克 TV 登录已过期，请重新扫码',
    );
  }
}

async function tvTokens(): Promise<QuarkTokens> {
  let tokens = readTokens(LS.tv);
  if (!tokens) throw new QuarkAuthError('tv');
  if (tokens.expiresAt && tokens.expiresAt < Date.now() + 60_000) {
    tokens = await refreshTvTokens(tokens);
  }
  return tokens;
}

async function tvRequest(
  path: string,
  query: Record<string, string | number | undefined>,
  retry = true,
): Promise<Record<string, unknown>> {
  const tokens = await tvTokens();
  const data = await signedRequest(path, TV_SIGN_KEY, TV_CLIENT_ID, {
    query: {
      req_id: reqId(),
      access_token: tokens.accessToken,
      ...tvDeviceParams(tokens.deviceId),
      ...query,
    },
  });
  // TV 接口成功时既可能是 status:200，也可能是 status:0；统一按 errno/status 判断。
  const status = Number(data.status ?? 0);
  const errno = Number(data.errno ?? 0);
  const failed = errno !== 0 || (status !== 0 && status !== 200);
  if (failed) {
    if (retry && (errno === 10001 || errno === 11001 || status === 401)) {
      await refreshTvTokens(tokens);
      return tvRequest(path, query, false);
    }
    throw new QuarkApiError(errno || status, errorText(data));
  }
  return data;
}

// ---------- 分享元数据（服务端只读接口） ----------

const shareCache = new Map<string, ShareMeta>();

export async function getShareMeta(resourceId: string): Promise<ShareMeta> {
  const cached = shareCache.get(resourceId);
  if (cached) return cached;
  const response = await fetch(`/api/resources/${encodeURIComponent(resourceId)}/share`, {
    method: 'POST',
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(data.error || '解析分享信息失败'));
  const meta: ShareMeta = {
    shareId: String(data.shareId || ''),
    password: String(data.password || ''),
    stoken: String(data.stoken || ''),
    title: String(data.title || ''),
    totalFiles: Number(data.totalFiles || 0),
    files: Array.isArray(data.files) ? (data.files as QuarkFile[]) : [],
  };
  if (!meta.shareId || !meta.stoken) throw new Error('服务端没有返回分享 stoken');
  shareCache.set(resourceId, meta);
  return meta;
}

export function clearShareMeta(resourceId?: string): void {
  if (resourceId) shareCache.delete(resourceId);
  else shareCache.clear();
}

// ---------- 转存 ----------

interface SaveTaskData {
  status?: number;
  save_as?: {
    to_pdir_fid?: string;
    to_pdir_name?: string;
    save_as_top_fids?: string[];
    save_as_select_top_fids?: string[];
  };
  save_path?: string;
}

function savedKey(shareId: string, fid: string): string {
  // 缓存要区分夸克账号，否则换账号后会拿旧账号的文件 fid 去播放。
  const tokens = readTokens(LS.pc);
  const account = tokens?.userId || tokens?.deviceId || 'anon';
  return `${account}|${shareId}:${fid}`;
}

function readSavedFid(shareId: string, fid: string): string {
  const map = readJson<Record<string, string>>(LS.saved, {});
  return String(map[savedKey(shareId, fid)] || '');
}

function writeSavedFid(shareId: string, fid: string, savedFid: string): void {
  const map = readJson<Record<string, string>>(LS.saved, {});
  map[savedKey(shareId, fid)] = savedFid;
  writeJson(LS.saved, map);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractSavedFids(data: SaveTaskData): string[] {
  const saveAs = data.save_as || {};
  return Array.from(
    new Set([
      ...(saveAs.save_as_top_fids || []),
      ...(saveAs.save_as_select_top_fids || []),
    ].filter(Boolean)),
  );
}

async function pollSaveTask(taskId: string): Promise<SaveTaskData> {
  for (let attempt = 0; attempt < 300; attempt++) {
    await sleep(attempt === 0 ? 600 : 1000);
    const data = await pcRequest('/open/v1/task/query', {
      method: 'POST',
      body: { task_id: taskId },
    });
    const task = (data.data || {}) as SaveTaskData;
    if (Number(task.status) === 2) return task;
    if (Number(task.status) === 3) throw new Error('夸克转存任务失败，可能空间不足或分享已失效');
  }
  throw new Error('夸克转存超时，请稍后重试');
}

async function saveShareFile(
  meta: ShareMeta,
  file?: QuarkFile,
): Promise<{ task: SaveTaskData; savedFids: string[] }> {
  if (!readTokens(LS.pc)) throw new QuarkAuthError('pc');
  if (file && !file.shareFidToken) {
    throw new Error('缺少分享文件凭证，请重新解析资源');
  }
  const body: Record<string, unknown> = {
    pwd_id: meta.shareId,
    stoken: meta.stoken,
    fid_list: file ? [file.fid] : [],
    fid_token_list: file ? [file.shareFidToken] : [],
    save_all: file ? false : true,
  };
  const data = await pcRequest('/open/v1/share/saveas', { method: 'POST', body });
  const payload = (data.data || {}) as { task_id?: string };
  const taskId = String(payload.task_id || '');
  if (!taskId) throw new Error('夸克没有返回转存任务 ID');
  const task = await pollSaveTask(taskId);
  const savedFids = extractSavedFids(task);
  return { task, savedFids };
}

// ---------- 网盘文件 ----------

interface DriveFile {
  fid?: string;
  filename?: string;
  file_name?: string;
  size?: number;
  file?: boolean;
  file_type?: string | number;
  dir?: boolean;
}

function isFileItem(item: DriveFile): boolean {
  if (item.file === true) return true;
  if (item.file === false || item.dir === true) return false;
  return Number(item.file_type) === 1;
}

async function listDrive(parentFid: string): Promise<DriveFile[]> {
  const data = await pcRequest('/open/v1/file/list', {
    method: 'POST',
    body: { parent_fid: parentFid, size: 100, sort: 'updated_at:desc' },
  });
  const payload = (data.data || {}) as { file_list?: DriveFile[] };
  return payload.file_list || [];
}

async function getFileInfo(fid: string): Promise<DriveFile | null> {
  try {
    const data = await pcRequest('/open/v1/file/info', { query: { fid } });
    return (data.data || null) as DriveFile | null;
  } catch {
    return null;
  }
}

function parseSavePath(savePath: string): string[] {
  return savePath
    .replace(/^夸克网盘\//, '')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '网盘根目录');
}

async function findSavedVideo(
  savedFids: string[],
  task: SaveTaskData,
  name: string,
  size: number,
): Promise<string> {
  const matches = (item: DriveFile): boolean => {
    const itemName = String(item.filename || item.file_name || '');
    if (!name) return true;
    if (itemName === name) return true;
    return Boolean(size && Number(item.size) === size);
  };

  // 有些版本的 task 响应直接带保存后的 fid，优先用。
  for (const fid of savedFids) {
    const info = await getFileInfo(fid);
    if (info && isFileItem(info) && matches(info)) return fid;
  }

  // task 响应只给「保存到哪个目录」，需要从目录里按文件名/体积找回。
  const starts: string[] = [];
  const targetDir = String(task.save_as?.to_pdir_fid || '');
  if (targetDir && targetDir !== '0') starts.push(targetDir);

  let parent = '0';
  for (const segment of parseSavePath(task.save_path || '')) {
    const children = await listDrive(parent).catch(() => []);
    const dir = children.find(
      (child) => !isFileItem(child) && String(child.filename || child.file_name || '') === segment,
    );
    if (!dir?.fid) break;
    parent = String(dir.fid);
  }
  starts.push(parent);

  const queue = [...new Set(starts.filter(Boolean))];
  const seen = new Set<string>();
  let visited = 0;
  while (queue.length && visited < 80) {
    const fid = queue.shift()!;
    if (seen.has(fid)) continue;
    seen.add(fid);
    visited++;
    const children = await listDrive(fid).catch(() => []);
    for (const child of children) {
      const childFid = String(child.fid || '');
      if (!childFid) continue;
      if (isFileItem(child)) {
        if (matches(child)) return childFid;
      } else if (!seen.has(childFid)) {
        queue.push(childFid);
      }
    }
  }
  // 最后退回任务返回的顶层 fid（单文件转存时通常就是文件）。
  return savedFids.find(Boolean) || '';
}

async function getDownloadUrl(fid: string): Promise<string> {
  const data = await pcRequest('/open/v1/file/get_download_url', {
    method: 'POST',
    body: { fid },
  });
  const payload = (data.data || {}) as Record<string, unknown>;
  return String(payload.download_url || payload.url || '');
}

interface TvVideoInfo {
  resolution?: string;
  url?: string;
  size?: number;
}

function pickVideo(videos: TvVideoInfo[], quality: QuarkQuality): TvVideoInfo | null {
  const usable = videos.filter((item) => item.url);
  if (!usable.length) return null;
  const exact = usable.find((item) => item.resolution === quality);
  if (exact) return exact;
  const order: QuarkQuality[] = ['low', 'normal', 'high', 'super', '2k', '4k'];
  const index = order.indexOf(quality);
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const found = usable.find((item) => item.resolution === order[cursor]);
    if (found) return found;
  }
  for (let cursor = index + 1; cursor < order.length; cursor++) {
    const found = usable.find((item) => item.resolution === order[cursor]);
    if (found) return found;
  }
  return usable[0];
}

async function getTvStream(fid: string, quality: QuarkQuality): Promise<PlayResult> {
  const data = await tvRequest('/file', {
    method: 'streaming',
    group_by: 'source',
    fid,
    resolution: 'low,normal,high,super,2k,4k',
    support: 'dolby_vision',
  });
  const payload = (data.data || {}) as { video_info?: TvVideoInfo[] };
  const picked = pickVideo(payload.video_info || [], quality);
  if (!picked?.url) throw new Error('夸克 TV 没有返回可播放的压缩流');
  return {
    url: picked.url,
    quality: (picked.resolution as QuarkQuality) || quality,
    resolution: String(picked.resolution || quality),
    via: 'tv',
    savedFid: fid,
  };
}

// ---------- 对外：自动转存 + 播放 ----------

export async function ensurePlayable(
  resource: Resource,
  file: QuarkFile,
  quality: QuarkQuality = 'high',
): Promise<PlayResult> {
  if (resource.cloudType !== 'quark') {
    // 少数渠道直接给出 mp4 / m3u8 直链，浏览器可以原地播放，不必经过夸克账号。
    if (/^https?:\/\/.+\.(mp4|m4v|webm|m3u8)(\?|$)/i.test(resource.url)) {
      return {
        url: resource.url,
        quality: 'original',
        resolution: '直链',
        via: 'download',
        savedFid: '',
        warning: '这是视频直链，浏览器能直接播放；MKV / H.265 建议用外部播放器。',
      };
    }
    throw new Error('网页版目前只支持夸克分享的站内播放，其他网盘请复制链接到对应 App 打开');
  }
  if (!readTokens(LS.pc)) throw new QuarkAuthError('pc');
  const meta = await getShareMeta(resource.id);
  const target = meta.files.find((item) => item.fid === file.fid) || file;
  if (!target.fid) throw new Error('没有拿到文件 ID，请重新解析资源');

  let savedFid = readSavedFid(meta.shareId, target.fid);
  if (!savedFid) {
    const { task, savedFids } = await saveShareFile(meta, target);
    savedFid = await findSavedVideo(savedFids, task, target.name, target.size);
    if (!savedFid) throw new Error('转存成功但没能在网盘里找到该文件');
    writeSavedFid(meta.shareId, target.fid, savedFid);
  }

  if (readTokens(LS.tv)) {
    try {
      return await getTvStream(savedFid, quality);
    } catch (error) {
      // TV 流异常时退回原文件直链；浏览器能播就播，不能播再让用户换外部播放器。
      const directUrl = await getDownloadUrl(savedFid).catch(() => '');
      if (!directUrl) throw error;
      return {
        url: directUrl,
        quality: 'original',
        resolution: '原画',
        via: 'download',
        savedFid,
        warning: '压缩流解析失败，已退回原文件直链；MKV / H.265 建议用外部播放器。',
      };
    }
  }

  const directUrl = await getDownloadUrl(savedFid);
  if (!directUrl) throw new QuarkAuthError('tv');
  return {
    url: directUrl,
    quality: 'original',
    resolution: '原画',
    via: 'download',
    savedFid,
    warning: '未登录夸克 TV，当前用原文件直链播放；扫码 TV 后可切到压缩画质。',
  };
}

/** 资源卡片上的「保存到我的夸克」：只转存，不播放。 */
export async function saveToMyDrive(resource: Resource, file?: QuarkFile): Promise<string> {
  if (!readTokens(LS.pc)) throw new QuarkAuthError('pc');
  const meta = await getShareMeta(resource.id);
  const target = file ? meta.files.find((item) => item.fid === file.fid) : undefined;
  if (file && !target) throw new Error('分享里没有找到这个文件');
  const { savedFids } = await saveShareFile(meta, target);
  if (file && savedFids[0]) writeSavedFid(meta.shareId, file.fid, savedFids[0]);
  return String((file ? savedFids[0] : savedFids[0]) || '');
}
