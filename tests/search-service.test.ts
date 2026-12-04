import './helpers/env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { createChannel, getSubjectSearchState, listResourcesForSubject, upsertSubject } from '../server/db.js';
import { searchSubjectResources } from '../server/services/search.js';
import type { Subject } from '../server/types.js';

/**
 * 检索主流程的集成测试：不联网，用本地 HTTP 服务扮演 PanSou。
 *
 * 覆盖这次优化的几个关键行为：
 * - 续集/无关结果不入库，相关度写进 match_score
 * - 缓存有效期内 force=false 直接返回缓存
 * - 首选渠道结果太少时，fallbackOnly 渠道在后台补充，不阻塞响应
 * - 搜不到结果时也会缓存，不会每次打开详情页都重搜
 */

function subject(id: string, title: string): Subject {
  return {
    id,
    type: 'movie',
    title,
    originalTitle: '',
    year: title === '流浪地球' ? '2019' : '2024',
    poster: '',
    rating: 0,
    ratingCount: 0,
    genres: [],
    countries: [],
    directors: [],
    actors: [],
    aka: [],
    intro: '',
    episodes: 0,
    episodesInfo: '',
    duration: '',
    pubdate: [],
  };
}

function pansouBody(
  links: Array<{ url: string; note: string; password?: string }>,
): unknown {
  return {
    code: 0,
    data: {
      total: links.length,
      results: [],
      merged_by_type: {
        quark: links.map((link) => ({
          url: link.url,
          note: link.note,
          password: link.password || '',
          datetime: '2024-01-01T00:00:00Z',
          source: 'plugin:test',
        })),
      },
    },
  };
}

interface FakePansou {
  baseUrl: string;
  hits: () => number;
  close: () => Promise<void>;
}

async function startPansou(
  respond: (kw: string) => unknown,
): Promise<FakePansou> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      hits += 1;
      const body = raw ? (JSON.parse(raw) as { kw?: string }) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(respond(String(body.kw || ''))));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const servers: FakePansou[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

// 主渠道：正常返回 5 条（正片 2 条、特别版 1 条、续集 1 条、无关 1 条），可按关键词返回空。
const primary = await startPansou((kw) => {
  if (kw === '空结果' || kw === '备用源命中') return pansouBody([]);
  if (kw === '饥饿游戏') {
    return pansouBody([
      { url: 'https://example.com/s/hg-right', note: '饥饿游戏：收获日出 2024 4K' },
      { url: 'https://example.com/s/hg-2012', note: '饥饿游戏（2012）1080p' },
      { url: 'https://example.com/s/hg-prequel', note: '饥饿游戏：鸣鸟与蛇之歌 2024 4K' },
      { url: 'https://example.com/s/hg-series', note: '饥饿游戏系列五部合集' },
    ]);
  }
  return pansouBody([
    { url: 'https://example.com/s/main-1', note: '流浪地球 (2019) 4K', password: '1234' },
    { url: 'https://example.com/s/main-2', note: '流浪地球 高码率 蓝光' },
    { url: 'https://example.com/s/special', note: '流浪地球 飞跃2020特别版 4K' },
    { url: 'https://example.com/s/sequel', note: '流浪地球2 4K HDR' },
    { url: 'https://example.com/s/unrelated', note: '沙丘 2160p' },
  ]);
});
servers.push(primary);

const fallback = await startPansou((kw) =>
  kw === '备用源命中'
    ? pansouBody([{ url: 'https://example.com/s/fallback', note: '备用源命中 4K' }])
    : pansouBody([]),
);
servers.push(fallback);

createChannel({
  id: 'test-primary',
  name: '测试主渠道',
  type: 'pansou',
  baseUrl: primary.baseUrl,
  enabled: true,
  priority: 10,
  config: { timeoutMs: 4000 },
});

test('检索按相关度入库：续集和无关结果被过滤', async () => {
  const movie = subject('test-1', '流浪地球');
  upsertSubject(movie);
  const response = await searchSubjectResources(movie, { force: true, cloudType: 'all' });

  assert.equal(response.cached, false);
  assert.equal(response.enriching, false, '结果足够多，不该触发备用源');
  const titles = response.resources.map((item) => item.title).sort();
  assert.deepEqual(titles, [
    '流浪地球 (2019) 4K',
    '流浪地球 飞跃2020特别版 4K',
    '流浪地球 高码率 蓝光',
  ]);

  const scores = Object.fromEntries(
    response.resources.map((item) => [item.title, item.matchScore]),
  );
  assert.equal(scores['流浪地球 (2019) 4K'], 1);
  assert.equal(scores['流浪地球 高码率 蓝光'], 1);
  assert.equal(scores['流浪地球 飞跃2020特别版 4K'], 0.6);

  // 密码要跟着链接一起入库，否则播放时解析不了分享。
  const main = response.resources.find((item) => item.title.includes('(2019)'));
  assert.equal(main?.password, '1234');
  assert.equal(main?.cloudType, 'quark');
});

test('缓存有效期内 force=false 直接返回缓存', async () => {
  const movie = subject('test-1', '流浪地球');
  const before = listResourcesForSubject(movie.id, 'all').length;
  const response = await searchSubjectResources(movie, { force: false, cloudType: 'all' });
  assert.equal(response.cached, true);
  assert.equal(response.resources.length, before);
});

test('结果太少时后台用备用源补充，且不阻塞响应', async () => {
  createChannel({
    id: 'test-fallback',
    name: '测试备用源',
    type: 'pansou',
    baseUrl: fallback.baseUrl,
    enabled: true,
    priority: 40,
    config: { timeoutMs: 4000, fallbackOnly: true },
  });

  const movie = subject('test-2', '备用源命中');
  upsertSubject(movie);
  const started = Date.now();
  const response = await searchSubjectResources(movie, { force: true, cloudType: 'all' });
  const elapsed = Date.now() - started;

  assert.equal(response.enriching, true);
  assert.equal(response.resources.length, 0, '备用源结果不该同步返回');
  assert.ok(elapsed < 3000, `主流程耗时 ${elapsed}ms，不应该等待备用源`);
  assert.equal(
    response.channels.some((item) => item.channel.id === 'test-fallback'),
    false,
    '备用源不参与首选检索',
  );

  // 后台补充是异步的，轮询等它写库。
  let resources = listResourcesForSubject(movie.id, 'all');
  for (let i = 0; i < 40 && resources.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    resources = listResourcesForSubject(movie.id, 'all');
  }
  assert.equal(resources.length, 1, '备用源结果应写入数据库');
  assert.equal(resources[0].title, '备用源命中 4K');
  assert.equal(resources[0].channelId, 'test-fallback');
});

test('搜不到结果时也缓存，避免每次打开详情页都重搜', async () => {
  const movie = subject('test-3', '空结果');
  upsertSubject(movie);
  const first = await searchSubjectResources(movie, { force: true, cloudType: 'all' });
  assert.equal(first.resources.length, 0);

  const second = await searchSubjectResources(movie, { force: false, cloudType: 'all' });
  assert.equal(second.cached, true);
  assert.equal(second.resources.length, 0);
});

test('渠道失败也会被记录，不抛整单错误', async () => {
  createChannel({
    id: 'test-broken',
    name: '测试坏渠道',
    type: 'pansou',
    baseUrl: 'http://127.0.0.1:1',
    enabled: true,
    priority: 11,
    config: { timeoutMs: 1500 },
  });
  const movie = subject('test-4', '流浪地球');
  upsertSubject(movie);
  const response = await searchSubjectResources(movie, { force: true, cloudType: 'all' });
  const broken = response.channels.find((item) => item.channel.id === 'test-broken');
  assert.ok(broken?.error, '失败渠道要带 error 字段');
  assert.ok(response.resources.length >= 3, '其它渠道的结果仍然返回');

  const state = getSubjectSearchState(movie.id);
  assert.equal(state.channels.find((item) => item.channelId === 'test-broken')?.ok, false);
});

test('结果偏少时用主标题补充，但过滤同系列噪声', async () => {
  const movie = subject('test-5', '饥饿游戏：收获日出');
  upsertSubject(movie);
  const response = await searchSubjectResources(movie, { force: true, cloudType: 'all' });
  assert.equal(response.expanding, true, '结果太少时应触发别名补充');

  // 补充在后台异步执行，轮询等它写库。
  let resources = listResourcesForSubject(movie.id, 'all');
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    resources = listResourcesForSubject(movie.id, 'all');
    if (resources.some((item) => item.title.includes('收获日出'))) break;
  }
  const titles = resources.map((item) => item.title);
  assert.ok(titles.some((title) => title.includes('收获日出')), '应补充到正片');
  assert.equal(
    titles.some((title) => title.includes('鸣鸟与蛇之歌')),
    false,
    '不该混入同系列其它影片',
  );
  assert.equal(
    titles.some((title) => title.includes('系列五部合集')),
    false,
    '不该混入整个系列合集',
  );
  assert.equal(titles.some((title) => title.includes('2012')), false, '不该混入年份不符的前作');
});
