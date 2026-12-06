import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from './config.js';

/**
 * 猫影视兼容的 JS 订阅（CatVod Node.js 订阅包）。
 *
 * 部分播放器（新版猫影视 / 影视仓等）只支持 .js 订阅，不支持 TVBox JSON 配置。
 * 本端点按请求来源动态生成 index.js：订阅地址里的 Host 会被注入到 js 的 BASE
 * 常量，js 内所有分类/详情/搜索请求都打到觅影自己的 /tvbox/vod 接口，
 * 并把苹果CMS 返回结构原样透传给 CatVod（字段名天然兼容）。
 *
 * 端点：
 *   GET /catvod/index.js       → 猫影视 JS 订阅（订阅目录模式可自动读取 index.js）
 *   GET /catvod/index.js.md5   → 对应 md5 校验地址（可选，供 app 校验用）
 */

const CLASSES = [
  { type_id: 'movie_showing', type_name: '正在热映' },
  { type_id: 'movie_weekly_best', type_name: '一周口碑榜' },
  { type_id: 'movie_top250', type_name: '电影Top250' },
  { type_id: 'tv_hot', type_name: '热门剧集' },
  { type_id: 'tv_domestic', type_name: '国产剧集' },
  { type_id: 'tv_american', type_name: '欧美剧集' },
] as const;

const PAGE_SIZE = 24;

function buildBaseUrl(request: FastifyRequest): string {
  const protocol = String(request.headers['x-forwarded-proto'] || 'http');
  const host = String(request.headers.host || `127.0.0.1:${config.port}`);
  return `${protocol}://${host}`;
}

function buildIndexJs(base: string): string {
  const classesJs = CLASSES.map((c) => `{type_id:'${c.type_id}',type_name:'${c.type_name}'}`).join(',');
  // 注意：js 内容避免使用反引号/模板字符串，兼容 QuickJS 严格解析；
  // 只 export default（CatVodOpen / 影视仓 js 引擎标准），函数均具名。
  return `'use strict';
const BASE = '${base}';

function abs(u) {
  if (!u) return u;
  if (/^https?:\\/\\//.test(u)) return u;
  return BASE + u;
}

function normalize(v) {
  const n = {};
  const keys = Object.keys(v || {});
  for (let i = 0; i < keys.length; i++) n[keys[i]] = v[keys[i]];
  if (n.vod_pic) n.vod_pic = abs(n.vod_pic);
  if (n.vod_play_url) {
    const parts = String(n.vod_play_url).split('$$$');
    const out = [];
    for (let k = 0; k < parts.length; k++) {
      const p = parts[k];
      const idx = p.indexOf('$');
      if (idx < 0) { out.push(p); continue; }
      out.push(p.slice(0, idx) + '$' + abs(p.slice(idx + 1)));
    }
    n.vod_play_url = out.join('$$$');
  }
  return n;
}

// 兼容三类壳子的 HTTP 全局函数，按优先级探测：
//  - req：猫影视/CatVod（nodejs、quickjs）标准全局，返回 {code, content, headers}
//  - fetch：浏览器/Node18+ 标准，返回 Response
//  - request：drpy/海阔系同步全局，直接返回文本
// 用 typeof 探测未声明全局不会抛错；await 非 Promise 值也安全。
async function httpGetText(url) {
  if (typeof req === 'function') {
    const resp = await req(url, { method: 'get', headers: {}, buffer: 0, data: null, redirect: 2, timeout: 15000 });
    if (!resp) throw new Error('req 返回为空');
    const c = resp.content !== undefined && resp.content !== null ? resp.content : resp.data;
    if (c === undefined || c === null) throw new Error('req 返回内容为空');
    return typeof c === 'string' ? c : JSON.stringify(c);
  }
  if (typeof fetch === 'function') {
    const r = await fetch(url);
    return await r.text();
  }
  if (typeof request === 'function') {
    const c = request(url);
    return typeof c === 'string' ? c : JSON.stringify(c);
  }
  throw new Error('当前环境不支持 req/fetch/request 任一请求函数');
}

async function getJson(url) {
  return JSON.parse(await httpGetText(url));
}

function home(filter) {
  return { class: [${classesJs}] };
}

async function homeVod() {
  try {
    const j = await getJson(BASE + '/tvbox/vod?ac=detail&t=movie_showing&pg=1');
    return (j.list || []).map(normalize);
  } catch (e) {
    return [];
  }
}

async function category(tid, pg, filter, extend) {
  const p = Number(pg) || 1;
  const j = await getJson(BASE + '/tvbox/vod?ac=detail&t=' + encodeURIComponent(tid) + '&pg=' + p);
  const list = (j.list || []).map(normalize);
  const total = Number(j.total || list.length);
  return {
    page: p,
    pagecount: Number(j.pagecount || Math.max(1, Math.ceil(total / ${PAGE_SIZE}))),
    limit: ${PAGE_SIZE},
    total: total,
    list: list,
  };
}

async function detail(ids) {
  const id = Array.isArray(ids) ? ids[0] : ids;
  const j = await getJson(BASE + '/tvbox/vod?ac=detail&ids=' + encodeURIComponent(id));
  return { list: (j.list || []).map(normalize) };
}

async function search(wd, quick) {
  const j = await getJson(BASE + '/tvbox/vod?ac=detail&wd=' + encodeURIComponent(wd));
  return { list: (j.list || []).map(normalize) };
}

function play(flag, id, flags) {
  // id 已是觅影 /api/play/ 的完整代理地址，直接交给播放器。
  // 同时给出 url 与 playUrl 两种字段名，兼容不同壳子的取值约定。
  return { parse: 0, jx: 0, url: id, playUrl: id, header: {} };
}

const rule = { title: '觅影', home: home, homeVod: homeVod, category: category, detail: detail, search: search, play: play };

// 同时兼容三种导出约定，覆盖主流播放器：
//  - CatVodOpen / 影视仓：export default
//  - drpy 系：__jsEvalReturn()
//  - TVBox takagen 系：具名导出
function __jsEvalReturn() { return rule; }
export default rule;
export { rule, home, homeVod, category, detail, search, play, __jsEvalReturn };
`;
}

export async function registerCatvodRoutes(app: FastifyInstance): Promise<void> {
  const serveIndex = async (request: FastifyRequest, reply: any) => {
    const base = buildBaseUrl(request);
    console.log(`[catvod] 请求 js url=${request.url} host=${request.headers.host || ''} ua=${request.headers['user-agent'] || ''}`);
    reply.header('Content-Type', 'text/javascript; charset=utf-8');
    reply.header('Cache-Control', 'no-store');
    return buildIndexJs(base);
  };

  // 订阅目录模式：请求 /catvod/ 时直接返回 index.js 内容（部分播放器不会跟随重定向）。
  app.get('/catvod/', serveIndex);
  app.get('/catvod/index.js', serveIndex);

  app.get('/catvod/index.js.md5', async (request, reply) => {
    const { createHash } = await import('node:crypto');
    const base = buildBaseUrl(request);
    const content = buildIndexJs(base);
    const md5 = createHash('md5').update(content).digest('hex');
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return md5;
  });
}
