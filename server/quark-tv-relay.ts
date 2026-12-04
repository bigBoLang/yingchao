import crypto from 'node:crypto';
import { config } from './config.js';
import { quarkFetch as fetch } from './direct-fetch.js';

// 夸克 TV 线路的最后一步「code -> token」只存在于 extscreen，
// 而这个域名不返回 CORS 头，浏览器无法直接调用。
// 这里提供一个无状态转发：不落库、不保存 token，只把一次换取结果返回给浏览器。
const TV_CODE_API = 'http://api.extscreen.com/quarkdrive';
const TV_CLIENT_ID = process.env.QUARK_TV_CLIENT_ID || 'd3194e61504e493eb6222857bccfed94';
const TV_APP_VER = '1.8.2.2';
const TV_CHANNEL = 'GENERAL';

export interface TvTokenPayload {
  code?: string;
  refreshToken?: string;
  deviceId?: string;
}

export interface TvTokenResult {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  access_token_expires_at?: number;
  refresh_token_expires_at?: number;
}

function signKey(): string {
  return config.quarkTvSignKey || process.env.QUARK_TV_SIGN_KEY || '';
}

function deviceParams(deviceId: string): Record<string, string> {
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
    channel: TV_CHANNEL,
  };
}

function signRequest(method: string, pathname: string, key: string, deviceId: string) {
  const timestamp = String(Date.now());
  const token = crypto
    .createHash('sha256')
    .update(`${method}&${pathname}&${timestamp}&${key}`)
    .digest('hex');
  const reqId = crypto
    .createHash('md5')
    .update(deviceId + timestamp)
    .digest('hex');
  return { timestamp, token, reqId };
}

export async function exchangeTvToken(payload: TvTokenPayload): Promise<TvTokenResult> {
  const key = signKey();
  if (!key) throw new Error('服务端未配置 QUARK_TV_SIGN_KEY，暂时无法完成 TV 扫码登录');
  if (!payload.code && !payload.refreshToken) throw new Error('缺少 code 或 refresh_token');
  const deviceId = String(payload.deviceId || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
    throw new Error('deviceId 不合法');
  }

  const { timestamp, token, reqId } = signRequest('POST', '/token', key, deviceId);
  const body: Record<string, string> = {
    ...deviceParams(deviceId),
    req_id: reqId,
  };
  if (payload.code) body.code = payload.code;
  else body.refresh_token = String(payload.refreshToken);

  const response = await fetch(`${TV_CODE_API}/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-pan-tm': timestamp,
      'x-pan-token': token,
      'x-pan-client-id': TV_CLIENT_ID,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let parsed: {
    code?: number;
    message?: string;
    errno?: number;
    error_info?: string;
    data?: TvTokenResult & { data?: TvTokenResult };
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`夸克 TV 接口返回异常：${text.slice(0, 120)}`);
  }
  const data = parsed.data?.access_token ? parsed.data : parsed.data?.data;
  if (!data?.access_token) {
    throw new Error(parsed.message || parsed.error_info || '夸克 TV 换取 token 失败');
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || '',
    expires_in: Number(data.expires_in || 0),
    ...(data.access_token_expires_at
      ? { access_token_expires_at: Number(data.access_token_expires_at) }
      : {}),
    ...(data.refresh_token_expires_at
      ? { refresh_token_expires_at: Number(data.refresh_token_expires_at) }
      : {}),
  };
}
