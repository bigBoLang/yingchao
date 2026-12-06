import crypto from 'node:crypto';
import type { CloudType, NormalizedLink } from '../types.js';

const CLOUD_PATTERNS: Array<[RegExp, CloudType]> = [
  [/(^|\.)pan\.quark\.cn$|(^|\.)quark\.cn$/i, 'quark'],
  [/(^|\.)pan\.baidu\.com$|(^|\.)yun\.baidu\.com$/i, 'baidu'],
  [/(^|\.)aliyundrive\.com$|(^|\.)alipan\.com$/i, 'aliyun'],
  [/(^|\.)drive\.uc\.cn$|(^|\.)fast\.uc\.cn$/i, 'uc'],
  [/(^|\.)pan\.xunlei\.com$/i, 'xunlei'],
  [/(^|\.)115\.com$/i, '115'],
  [/(^|\.)cloud\.189\.cn$/i, 'tianyi'],
  [/(^|\.)yun\.139\.com$|(^|\.)caiyun\.139\.com$/i, 'mobile'],
  [/(^|\.)123pan\.com$|(^|\.)123684\.com$|(^|\.)123865\.com$/i, '123'],
  [/(^|\.)pan\.pikpak\.com$/i, 'pikpak'],
  [/(^|\.)guangyapan\.com$/i, 'guangya'],
];

export function detectCloudType(rawUrl: string): CloudType {
  const url = (rawUrl || '').trim();
  if (/^magnet:/i.test(url)) return 'magnet';
  if (/^ed2k:/i.test(url)) return 'ed2k';
  try {
    const { hostname } = new URL(url);
    for (const [pattern, type] of CLOUD_PATTERNS) {
      if (pattern.test(hostname)) return type;
    }
  } catch {
    // ignore
  }
  return 'other';
}

export function normalizeCloudType(value: unknown): CloudType {
  const v = String(value || '').toLowerCase();
  const map: Record<string, CloudType> = {
    quark: 'quark',
    '夸克': 'quark',
    '夸克网盘': 'quark',
    baidu: 'baidu',
    '百度': 'baidu',
    '百度网盘': 'baidu',
    aliyun: 'aliyun',
    alipan: 'aliyun',
    '阿里': 'aliyun',
    '阿里云盘': 'aliyun',
    uc: 'uc',
    xunlei: 'xunlei',
    '迅雷': 'xunlei',
    115: '115',
    123: '123',
    tianyi: 'tianyi',
    mobile: 'mobile',
    '移动': 'mobile',
    '移动云盘': 'mobile',
    '139': 'mobile',
    '139云盘': 'mobile',
    pikpak: 'pikpak',
    guangya: 'guangya',
    '光鸭': 'guangya',
    magnet: 'magnet',
    '磁力': 'magnet',
    ed2k: 'ed2k',
    other: 'other',
  };
  return map[v] || 'other';
}

export function extractPassword(url: string, provided?: string): string {
  if (provided && provided.trim()) return provided.trim();
  try {
    const parsed = new URL(url);
    return (
      parsed.searchParams.get('pwd') ||
      parsed.searchParams.get('password') ||
      parsed.searchParams.get('passcode') ||
      ''
    ).trim();
  } catch {
    return '';
  }
}

export function canonicalizeUrl(raw: string): string {
  const url = (raw || '').trim();
  if (!url) return '';
  if (/^(magnet|ed2k):/i.test(url)) return url;
  try {
    const parsed = new URL(url);
    // 移动云盘的分享 ID 在 hash 或 query 里，不能直接丢掉 hash。
    if (/(^|\.)yun\.139\.com$|(^|\.)caiyun\.139\.com$/i.test(parsed.hostname)) {
      const raw = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      const mobile = raw.match(
        /(?:\/shareweb\/#\/w\/i\/|\/sharewap\/#\/m\/i\??|\/w\/i\/|\/m\/i\??)([A-Za-z0-9_-]+)/,
      );
      if (mobile) return `https://yun.139.com/shareweb/#/w/i/${mobile[1]}`;
    }
    // 网盘分享链接统一成短链，去掉跟踪参数；密码单独参与去重。
    const share = parsed.pathname.match(/^\/s\/([A-Za-z0-9_-]+)/);
    if (share) {
      const host = parsed.hostname.replace(/^www\./, '');
      if (/quark\.cn$/i.test(host)) return `https://pan.quark.cn/s/${share[1]}`;
      if (/baidu\.com$/i.test(host)) return `https://pan.baidu.com/s/${share[1]}`;
      if (/aliyundrive\.com$|alipan\.com$/i.test(host)) {
        return `https://www.alipan.com/s/${share[1]}`;
      }
      if (/uc\.cn$/i.test(host)) return `https://drive.uc.cn/s/${share[1]}`;
      if (/xunlei\.com$/i.test(host)) return `${parsed.origin}/s/${share[1]}`;
      if (/115\.com$/i.test(host)) return `${parsed.origin}/s/${share[1]}`;
      return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
    }
    parsed.hash = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
}

export function urlKeyFor(url: string, password?: string): string {
  return `${canonicalizeUrl(url)}${password ? `#${password.trim()}` : ''}`;
}

export function normalizeLink(input: {
  title: string;
  url: string;
  password?: string;
  cloudType?: CloudType | string;
  note?: string;
  datetime?: string;
  channelId: string;
  channelName: string;
  raw?: unknown;
}): NormalizedLink | null {
  const url = (input.url || '').trim();
  if (!url) return null;
  const password = extractPassword(url, input.password);
  const cloudType =
    input.cloudType && normalizeCloudType(input.cloudType) !== 'other'
      ? normalizeCloudType(input.cloudType)
      : detectCloudType(url);
  return {
    title: (input.title || input.note || '').trim(),
    url,
    password,
    cloudType,
    note: input.note || '',
    datetime: input.datetime || '',
    channelId: input.channelId,
    channelName: input.channelName,
    raw: input.raw,
  };
}

export function normalizeText(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/[\s·・:：\-—_/\\()[\]（）【】,.，。!！?？'"]/g, '')
    .trim();
}

// 网盘分享标题里的画质/编码词会把片名和数字粘在一起（例如「流浪地球2 4K」，
// 归一化后会变成「流浪地球24k」），做续集判断前先把这些噪声去掉。
const QUALITY_NOISE_RE =
  /\b(?:4k|8k|2160p|1080p|1080i|720p|480p|hdr10\+?|hdr|dolby\s*vision|dv|remux|blu-?ray|web-?dl|webrip|hdtv|x26[45]|h26[45]|hevc|avc|aac|ac3|dts(?:-hd)?|atmos|truehd|60帧|120帧|高码|高帧|蓝光|原盘)\b/gi;

function stripQualityNoise(text: string): string {
  return (text || '').replace(QUALITY_NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * 判断标题是不是同一部作品的「另一部」：片名后直接跟序号（流浪地球 → 流浪地球2），
 * 或「第 2 部 / 第 2 季」。查询本身带序号时不判断，避免把「流浪地球2」的搜索结果误杀。
 */
export function isOtherPart(query: string, title: string): boolean {
  if (/\d\s*$/.test(normalizeText(query))) return false;
  const raw = stripQualityNoise(title);
  const q = stripQualityNoise(query);
  if (!q) return false;
  const lower = raw.toLowerCase();
  if (lower.startsWith(q.toLowerCase())) return hasOtherPartSuffix(raw.slice(q.length));
  // 标题常以《【[ 等装饰开头，去掉后再判断一次。
  const core = raw.replace(/^[\s《【[（("'“”·:：\-—_]+/, '');
  if (!core.toLowerCase().startsWith(q.toLowerCase())) return false;
  return hasOtherPartSuffix(core.slice(q.length));
}

function hasOtherPartSuffix(rest: string): boolean {
  const numbered = rest.match(/^[\s·:：\-—_]*(\d{1,2})(?!\d|[kpKP])/);
  if (numbered) {
    const part = Number(numbered[1]);
    if (part >= 2 && part <= 30) return true;
  }
  return /^[\s·:：\-—_]*第\s*([2-9]|[二三四五六七八九十])\s*[部季]/.test(rest);
}

export function titleMatchScore(query: string, title: string, year?: string): number {
  const q = normalizeText(query);
  const t = normalizeText(title);
  if (!q || !t) return 0;

  let score = 0;
  if (t.includes(q)) {
    // 片名命中，但如果是续集/番外篇就大幅降权；年份不符再补一刀。
    // 《百家讲坛》是跨年份持续更新的栏目，“第 N 季”不是另一部作品。
    score = normalizeText(query) === '百家讲坛' ? 1 : isOtherPart(query, title) ? 0.25 : 1;
  } else {
    const tokens = (query || '')
      .split(/\s+/)
      .map(normalizeText)
      .filter((token) => token.length > 1);
    if (!tokens.length) return 0;
    let matched = 0;
    let importantMatched = 0;
    for (const token of tokens) {
      if (t.includes(token)) {
        matched++;
        if (token.length >= 3) importantMatched++;
      }
    }
    const base = matched / tokens.length;
    score = Math.min(1, base * 0.85 + importantMatched * 0.05);
  }

  // 查询本身带序号（如「流浪地球2」）时，别把年份里的 2 当成序号命中。
  if (/\d\s*$/.test(q)) {
    const withoutYear = t.replace(/(?:19|20)\d{2}/g, '');
    if (!withoutYear.includes(q)) score = Math.min(score, 0.4);
  }

  // 年份只做增减权，不直接淘汰：很多分享标题根本不写年份。
  if (year) {
    const years = t.match(/(?:19|20)\d{2}/g);
    if (years?.length) score += years.includes(String(year)) ? 0.1 : -0.4;
  }
  return Math.max(0, Math.min(1, score));
}

export function hashShort(value: string, length = 12): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, length);
}

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function parseDate(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function resolveJsonPath(data: unknown, path: string): unknown {
  if (!path) return data;
  return path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean)
    .reduce<unknown>((current, key) => {
      if (current == null) return undefined;
      if (Array.isArray(current)) {
        const index = Number(key);
        return Number.isInteger(index) ? current[index] : undefined;
      }
      if (typeof current === 'object') {
        return (current as Record<string, unknown>)[key];
      }
      return undefined;
    }, data);
}

export function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return '';
}

export function cleanHtml(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();
}
