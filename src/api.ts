export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, { ...options, headers });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `请求失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return data as T;
}

export function posterUrl(url: string): string {
  if (!url) return '';
  return `/api/image?url=${encodeURIComponent(url)}`;
}

export function absoluteUrl(path: string): string {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return new URL(path, window.location.origin).href;
}

export function getPlayBaseUrl(): string {
  // 由后端 /api/config 返回的 playBaseUrl 决定
  return (window as any).__PLAY_BASE_URL__ || window.location.origin;
}

export function setPlayBaseUrl(url: string): void {
  (window as any).__PLAY_BASE_URL__ = url;
}

export function playAbsoluteUrl(path: string): string {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  // 手动拼接而不是 new URL(path, base)：播放前缀可能带路径（如 /yc），
  // new URL('/api/play/...', 'https://host/yc') 会把 /yc 丢掉。
  const base = (getPlayBaseUrl() || window.location.origin).replace(/\/+$/, '');
  return `${base}/${path.replace(/^\/+/, '')}`;
}

export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand('copy');
  document.body.removeChild(textarea);
  return Promise.resolve();
}
