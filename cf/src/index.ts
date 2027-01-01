// 影巢 CF 分离版 Worker 骨架：豆瓣搜索/详情/海报代理 + 资源搜索入口。
// 设计见 docs/cf-separation-plan.md。零 D1/KV 写，缓存走 Cache API。
export interface Env {
  /** 可选外部 PanSou 实例地址；不填则只走内置渠道（待移植）。 */
  PANSOU_BASE_URL?: string;
}

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

async function doubanFetch(url: string): Promise<Response> {
  return fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/' },
    signal: AbortSignal.timeout(10000),
  });
}

async function doubanSearch(q: string): Promise<Response> {
  if (!q.trim()) return json({ items: [] });
  const res = await doubanFetch(
    `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q.trim())}`,
  );
  if (!res.ok) return json({ error: '豆瓣搜索失败' }, 502);
  const raw = (await res.json()) as Array<Record<string, unknown>>;
  const items = raw
    .filter((i) => i.id && i.title && (i.type === 'movie' || i.type === 'tv'))
    .slice(0, 12)
    .map((i) => ({
      id: String(i.id),
      type: i.type,
      title: String(i.title),
      year: String(i.year || ''),
      poster: i.img ? `/api/image?url=${encodeURIComponent(String(i.img))}` : '',
    }));
  return json({ items });
}

async function doubanSubject(id: string, type: string): Promise<Response> {
  if (!/^\d+$/.test(id) || (type !== 'movie' && type !== 'tv')) {
    return json({ error: '参数无效' }, 400);
  }
  const res = await doubanFetch(`https://m.douban.com/rexxar/api/v2/${type}/${id}`);
  if (!res.ok) return json({ error: '豆瓣详情失败' }, 502);
  const raw = (await res.json()) as Record<string, any>;
  const poster = String(raw.cover_url || raw.pic?.large || raw.pic?.normal || '');
  return json({
    id: String(raw.id || id),
    type,
    title: String(raw.title || ''),
    year: String(raw.year || ''),
    rating: Number(raw.rating?.value || 0),
    poster: poster ? `/api/image?url=${encodeURIComponent(poster)}` : '',
    intro: String(raw.intro || ''),
    episodes: Number(raw.episodes_count || 0),
  });
}

async function imageProxy(target: string): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(target.startsWith('http://') ? `https://${target.slice(7)}` : target);
  } catch {
    return json({ error: '图片地址无效' }, 400);
  }
  if (!/(^|\.)doubanio\.com$/i.test(parsed.hostname) && !/(^|\.)douban\.com$/i.test(parsed.hostname)) {
    return json({ error: '只允许代理豆瓣图片' }, 403);
  }
  const cache = caches.default;
  const cacheKey = new Request(parsed.toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const upstream = await fetch(parsed.toString(), {
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/' },
    signal: AbortSignal.timeout(12000),
  });
  if (!upstream.ok || !upstream.body) return json({ error: '图片加载失败' }, 502);
  const res = new Response(upstream.body, {
    headers: {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=604800, immutable',
    },
  });
  await cache.put(cacheKey, res.clone());
  return res;
}

async function resourceSearch(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { kw?: string };
  const kw = String(body.kw || '').trim();
  if (!kw) return json({ error: '缺少关键词' }, 400);
  // 渠道层移植完成前：有外部 PanSou 上游则转发（只回夸克），否则明确报未就绪，不假装有结果。
  if (env.PANSOU_BASE_URL) {
    const res = await fetch(`${env.PANSOU_BASE_URL.replace(/\/$/, '')}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kw, res: 'all', src: 'all', cloud_types: ['quark'] }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return json({ error: '上游搜索失败' }, 502);
    return json(await res.json());
  }
  return json({ error: '内置搜索渠道移植中', items: [] }, 501);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/health') return json({ ok: true, service: 'yingchao-cf' });
      if (url.pathname === '/api/douban/search') {
        return doubanSearch(url.searchParams.get('q') || '');
      }
      const subject = url.pathname.match(/^\/api\/douban\/subject\/(\d+)$/);
      if (subject) return doubanSubject(subject[1], url.searchParams.get('type') || 'movie');
      if (url.pathname === '/api/image') return imageProxy(url.searchParams.get('url') || '');
      if (url.pathname === '/api/search' && request.method === 'POST') {
        return resourceSearch(request, env);
      }
      return json({ error: 'not found' }, 404);
    } catch {
      return json({ error: '服务暂时异常' }, 503);
    }
  },
};
