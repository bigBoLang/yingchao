import './helpers/env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { searchPanws } from '../server/channels/panws.js';
import { makeChannel } from './helpers/fixtures.js';

/**
 * 盘万搜是 HTML 解析型渠道，站点改版就会静默失效。
 * 这里用本地 HTML 固定住当前卡片结构，改解析逻辑时能第一时间发现问题。
 */

function card(opts: { url?: string; title: string; drive: string }): string {
  const slug = opts.url ? Buffer.from(opts.url).toString('base64') : '';
  return `
<a class="card" href="/link/${slug}">
  <div class="name">${opts.title}</div>
  <img src="/drive/${opts.drive}.webp" />
</a>`;
}

const html = `
<html><body>
${card({ url: 'https://pan.quark.cn/s/abc123?pwd=1234', title: '<b>流浪地球</b> 4K', drive: 'quark' })}
${card({ url: 'https://pan.baidu.com/s/xyz', title: '流浪地球 1080p', drive: 'baidu' })}
${card({ title: '没有链接的卡片', drive: 'quark' })}
</body></html>`;

test('解析卡片列表、解码链接并按网盘类型过滤', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const channel = makeChannel({
    id: 'panws-test',
    type: 'panws',
    baseUrl: `http://127.0.0.1:${port}`,
    config: { maxResults: 10, timeoutMs: 3000 },
  });

  try {
    const links = await searchPanws(
      { title: '流浪地球', cloudType: 'quark', maxResults: 10 },
      channel,
      new AbortController().signal,
    );
    assert.equal(links.length, 1, '百度链接被过滤，无链接卡片被跳过');
    assert.equal(links[0].url, 'https://pan.quark.cn/s/abc123?pwd=1234');
    assert.equal(links[0].password, '1234');
    assert.equal(links[0].title, '流浪地球 4K', 'HTML 标签被清掉');
    assert.equal(links[0].cloudType, 'quark');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('云盘类型为 all 时保留所有可识别链接', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const channel = makeChannel({
    id: 'panws-test-2',
    type: 'panws',
    baseUrl: `http://127.0.0.1:${port}`,
    config: { maxResults: 10, timeoutMs: 3000 },
  });
  try {
    const links = await searchPanws(
      { title: '流浪地球', cloudType: 'all', maxResults: 10 },
      channel,
      new AbortController().signal,
    );
    assert.deepEqual(
      links.map((link) => link.cloudType).sort(),
      ['baidu', 'quark'],
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('上游返回非 200 时报错', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(503);
    res.end('busy');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const channel = makeChannel({
    id: 'panws-test-3',
    type: 'panws',
    baseUrl: `http://127.0.0.1:${port}`,
    config: { maxResults: 10, timeoutMs: 3000 },
  });
  try {
    await assert.rejects(
      () =>
        searchPanws(
          { title: '流浪地球', cloudType: 'all', maxResults: 10 },
          channel,
          new AbortController().signal,
        ),
      /盘万搜返回 HTTP 503/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
