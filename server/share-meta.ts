import { config } from './config.js';
import { quarkFetch } from './direct-fetch.js';
import { getQuarkCookie, getQuarkShareToken, parseQuarkShare } from './quark.js';

// 只读的分享元数据：stoken + 文件列表 + 每个文件的 share_fid_token。
// 这些接口是夸克分享的「客态」接口，不需要任何用户 Cookie / token，
// 因此网页版可以让搜索服务端顺带返回给浏览器，由浏览器自己完成转存。
const QUARK_API = 'https://drive-pc.quark.cn/1/clouddrive';
const VIDEO_EXT = /\.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i;
const META_TTL_MS = 10 * 60 * 1000;

export interface ShareMetaFile {
  fid: string;
  name: string;
  size: number;
  isDir: boolean;
  path: string;
  shareFidToken: string;
}

export interface ShareMeta {
  shareId: string;
  password: string;
  stoken: string;
  title: string;
  files: ShareMetaFile[];
  totalFiles: number;
  cachedAt: number;
}

interface QuarkListItem {
  fid?: string;
  file_name?: string;
  file_type?: number;
  dir?: boolean;
  size?: number;
  share_fid_token?: string;
}

const cache = new Map<string, { expires: number; meta: ShareMeta }>();

function publicHeaders(): Record<string, string> {
  const cookie = getQuarkCookie();
  return {
    'User-Agent': config.userAgent,
    Referer: 'https://pan.quark.cn/',
    Origin: 'https://pan.quark.cn',
    Accept: 'application/json, text/plain, */*',
    ...(cookie ? { Cookie: cookie } : {}),
  };
}

async function fetchSharePage(
  shareId: string,
  stoken: string,
  pdirFid: string,
  page = 1,
  size = 100,
): Promise<QuarkListItem[]> {
  const params = new URLSearchParams({
    pr: 'ucpro',
    fr: 'pc',
    uc_param_str: '',
    pwd_id: shareId,
    stoken,
    pdir_fid: pdirFid,
    force: '0',
    _page: String(page),
    _size: String(size),
    _fetch_banner: '0',
    _fetch_share: '0',
    _fetch_total: '1',
    _sort: 'file_type:asc,file_name:asc',
  });
  const response = await quarkFetch(`${QUARK_API}/share/sharepage/detail?${params.toString()}`, {
    headers: publicHeaders(),
    signal: AbortSignal.timeout(15000),
  });
  const body = (await response.json()) as {
    code?: number;
    message?: string;
    data?: { list?: QuarkListItem[] };
  };
  if (Number(body.code) !== 0) {
    throw new Error(body.message || `夸克分享接口错误 ${body.code}`);
  }
  return body.data?.list || [];
}

export async function resolveQuarkShareMeta(
  url: string,
  password = '',
): Promise<ShareMeta> {
  const ref = parseQuarkShare(url, password);
  if (!ref) throw new Error('不是有效的夸克分享链接');
  const cacheKey = `${ref.shareId}:${ref.password}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.meta;

  const token = await getQuarkShareToken(ref.shareId, ref.password);
  if (!token.ok || !token.stoken) throw new Error(token.message);

  const files: ShareMetaFile[] = [];
  const queue: Array<{ fid: string; path: string; depth: number }> = [
    { fid: '0', path: '', depth: 0 },
  ];
  let visited = 0;
  let totalFiles = 0;
  const maxDirs = 500;
  const maxFiles = 5000;

  while (queue.length && visited < maxDirs && files.length < maxFiles) {
    const current = queue.shift()!;
    visited++;
    const list = await fetchSharePage(ref.shareId, token.stoken, current.fid);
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
      totalFiles++;
      // 只把视频返回给浏览器；字幕/压缩包等不参与播放选择。
      if (!VIDEO_EXT.test(name)) continue;
      files.push({
        fid: String(item.fid || ''),
        name,
        size: Number(item.size || 0),
        isDir: false,
        path,
        shareFidToken: String(item.share_fid_token || ''),
      });
    }
  }

  const meta: ShareMeta = {
    shareId: ref.shareId,
    password: ref.password,
    stoken: token.stoken,
    title: '',
    files,
    totalFiles,
    cachedAt: Date.now(),
  };
  cache.set(cacheKey, { expires: Date.now() + META_TTL_MS, meta });
  if (cache.size > 200) {
    const now = Date.now();
    for (const [key, value] of cache) {
      if (value.expires <= now) cache.delete(key);
    }
  }
  return meta;
}
