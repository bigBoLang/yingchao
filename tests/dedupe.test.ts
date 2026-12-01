import './helpers/env.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { dedupeLinks } from '../server/channels/index.js';
import type { Channel, ChannelSearchResult, NormalizedLink } from '../server/types.js';

function channel(id: string, name = id): Channel {
  return {
    id,
    name,
    type: 'pansou',
    baseUrl: '',
    enabled: true,
    priority: 10,
    config: {},
    lastOkAt: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

function link(partial: Partial<NormalizedLink> & { url: string }): NormalizedLink {
  return {
    title: '',
    password: '',
    cloudType: 'quark',
    note: '',
    datetime: '',
    channelId: 'ch1',
    channelName: '渠道 1',
    ...partial,
  };
}

function result(id: string, links: NormalizedLink[]): ChannelSearchResult {
  return { channel: channel(id), links, ms: 1, linkCount: links.length };
}

test('同一分享链接合并为一条', () => {
  const merged = dedupeLinks(
    [
      result('a', [link({ url: 'https://pan.quark.cn/s/abc?pwd=1234', title: '流浪地球' })]),
      result('b', [link({ url: 'https://pan.quark.cn/s/abc', title: '流浪地球 (2019)' })]),
    ],
    '流浪地球',
  );
  assert.equal(merged.length, 1);
});

test('合并时保留信息更完整的一份', () => {
  const sparse = link({ url: 'https://pan.quark.cn/s/abc', title: '' });
  const rich = link({
    url: 'https://pan.quark.cn/s/abc?pwd=9999',
    title: '流浪地球 4K',
    password: '9999',
    note: '内封字幕',
  });
  const merged = dedupeLinks([result('a', [sparse]), result('b', [rich])], '流浪地球');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].link.title, '流浪地球 4K');
  assert.equal(merged[0].link.password, '9999');
});

test('合并时取较高的相关度', () => {
  const merged = dedupeLinks(
    [
      result('a', [link({ url: 'https://pan.quark.cn/s/abc', title: '流浪地球2' })]),
      result('b', [link({ url: 'https://pan.quark.cn/s/abc', title: '流浪地球' })]),
    ],
    '流浪地球',
    { year: '2019' },
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].score, 1);
});

test('不同链接各自保留，续集相关度更低', () => {
  const merged = dedupeLinks(
    [
      result('a', [
        link({ url: 'https://pan.quark.cn/s/one', title: '流浪地球 (2019)' }),
        link({ url: 'https://pan.quark.cn/s/two', title: '流浪地球2 4K' }),
      ]),
    ],
    '流浪地球',
    { year: '2019' },
  );
  assert.equal(merged.length, 2);
  const first = merged.find((item) => item.link.url.endsWith('/one'));
  const second = merged.find((item) => item.link.url.endsWith('/two'));
  assert.equal(first?.score, 1);
  assert.ok((second?.score || 0) < 0.3);
});

test('渠道自带的 matchScore 优先于标题计算', () => {
  const merged = dedupeLinks(
    [result('a', [link({ url: 'https://pan.quark.cn/s/x', title: '完全无关', raw: { matchScore: 0.8 } })])],
    '流浪地球',
  );
  assert.equal(merged[0].score, 0.8);
});
