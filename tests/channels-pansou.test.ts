import './helpers/env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { searchPansou, testPansou } from '../server/channels/pansou.js';
import { makeChannel } from './helpers/fixtures.js';
import type { Channel } from '../server/types.js';

/**
 * PanSou 是默认检索源，解析逻辑坏了等于整个检索失效。
 * 这里用本地 HTTP 服务模拟 PanSou 的返回，验证：
 * - merged_by_type / results 两种返回结构都能解析
 * - 按网盘类型过滤、渠道级去重
 * - onlyCloudTypes 不匹配时直接跳过，不浪费一次请求
 */

type Handler = (body: Record<string, unknown>) => unknown;

async function withPansou(
  handler: Handler,
  run: (channel: Channel, hits: () => number) => Promise<void>,
): Promise<void> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      hits += 1;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const payload = handler(body);
      if (payload === 'HTTP 500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"code":500}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(makeChannel({ id: 'pansou-test', baseUrl: `http://127.0.0.1:${port}` }), () => hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function quarkLink(url: string, note: string, password = '') {
  return { url, note, password, datetime: '2024-01-01T00:00:00Z', source: 'plugin:test' };
}

const mergedResponse = {
  code: 0,
  data: {
    total: 4,
    results: [],
    merged_by_type: {
      quark: [
        quarkLink('https://pan.quark.cn/s/q1', '流浪地球 4K', '1234'),
        quarkLink('https://pan.quark.cn/s/q2', '流浪地球2 4K'),
        quarkLink('https://pan.quark.cn/s/q1', '流浪地球 4K 重复项', '1234'),
      ],
      baidu: [quarkLink('https://pan.baidu.com/s/b1', '流浪地球 1080p')],
    },
  },
};

test('解析 merged_by_type 并按网盘类型过滤、去重', async () => {
  await withPansou(
    () => mergedResponse,
    async (channel) => {
      const links = await searchPansou(
        { title: '流浪地球', year: '2019', cloudType: 'quark', maxResults: 20 },
        channel,
        new AbortController().signal,
      );
      assert.equal(links.length, 2, '百度链接被过滤，夸克重复项被合并');
      assert.ok(links.every((link) => link.cloudType === 'quark'));
      assert.equal(links[0].password, '1234');
      assert.equal(links[0].title, '流浪地球 4K');
      assert.equal(links[0].channelId, 'pansou-test');
    },
  );
});

test('仅返回 results 时优先使用链接自身的作品标题', async () => {
  await withPansou(
    () => ({
      code: 0,
      data: { results: [{
        title: '百家讲坛资源大合集',
        links: [{ url: 'https://pan.quark.cn/s/abc123', work_title: '百家讲坛 唐高宗真相', type: 'quark' }],
      }] },
    }),
    async (channel) => {
      const links = await searchPansou(
        { title: '百家讲坛', cloudType: 'all', maxResults: 10 },
        channel,
        new AbortController().signal,
      );
      assert.equal(links[0]?.title, '百家讲坛 唐高宗真相');
    },
  );
});

test('云盘类型为 all 时保留所有类型', async () => {
  await withPansou(
    () => mergedResponse,
    async (channel) => {
      const links = await searchPansou(
        { title: '流浪地球', cloudType: 'all', maxResults: 20 },
        channel,
        new AbortController().signal,
      );
      assert.equal(links.length, 3);
      assert.deepEqual(
        [...new Set(links.map((link) => link.cloudType))].sort(),
        ['baidu', 'quark'],
      );
    },
  );
});

test('maxResults 生效', async () => {
  await withPansou(
    () => mergedResponse,
    async (channel) => {
      const links = await searchPansou(
        { title: '流浪地球', cloudType: 'quark', maxResults: 1 },
        channel,
        new AbortController().signal,
      );
      assert.equal(links.length, 1);
    },
  );
});

test('只返回 results 的兼容结构也能解析', async () => {
  const resultsOnly = {
    code: 0,
    data: {
      total: 1,
      results: [
        {
          title: '流浪地球',
          content: '流浪地球 2019 4K',
          links: [{ url: 'https://pan.quark.cn/s/r1', password: '4321' }],
        },
      ],
    },
  };
  await withPansou(
    () => resultsOnly,
    async (channel) => {
      const links = await searchPansou(
        { title: '流浪地球', cloudType: 'quark', maxResults: 20 },
        channel,
        new AbortController().signal,
      );
      assert.equal(links.length, 1);
      assert.equal(links[0].url, 'https://pan.quark.cn/s/r1');
      assert.equal(links[0].password, '4321');
      assert.equal(links[0].title, '流浪地球');
    },
  );
});

test('onlyCloudTypes 不匹配时跳过请求', async () => {
  await withPansou(
    () => mergedResponse,
    async (channel, hits) => {
      const mobileChannel = makeChannel({
        ...channel,
        id: 'pansou-mobile',
        config: { onlyCloudTypes: ['mobile'] },
      });
      const links = await searchPansou(
        { title: '流浪地球', cloudType: 'quark', maxResults: 20 },
        mobileChannel,
        new AbortController().signal,
      );
      assert.deepEqual(links, []);
      assert.equal(hits(), 0, '不应该发出请求');
    },
  );
});

test('上游返回 500 时抛出可读错误', async () => {
  await withPansou(
    () => 'HTTP 500',
    async (channel) => {
      await assert.rejects(
        () =>
          searchPansou(
            { title: '流浪地球', cloudType: 'quark' },
            channel,
            new AbortController().signal,
          ),
        /PanSou 返回 HTTP 500/,
      );
    },
  );
});

test('testPansou 汇总返回条数与提示', async () => {
  await withPansou(
    () => mergedResponse,
    async (channel) => {
      const result = await testPansou(channel);
      assert.equal(result.count, 2);
      assert.ok(result.ms >= 0);
      assert.ok(result.message);
    },
  );
});
