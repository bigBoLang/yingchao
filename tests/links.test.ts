import './helpers/env.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalizeUrl,
  cleanHtml,
  detectCloudType,
  extractPassword,
  firstString,
  mapLimit,
  normalizeCloudType,
  normalizeLink,
  resolveJsonPath,
  urlKeyFor,
} from '../server/channels/shared.js';

/**
 * 链接规范化决定去重是否可靠：
 * 同一个分享链接在不同渠道里常带不同的跟踪参数、pwd、尾斜杠，
 * 规范化错一次就会在详情页里出现一堆重复项。
 */

test('夸克/百度/阿里/UC/迅雷分享链接归一化成短链', () => {
  assert.equal(
    canonicalizeUrl('https://pan.quark.cn/s/abc123?pwd=1234&utm=1'),
    'https://pan.quark.cn/s/abc123',
  );
  assert.equal(
    canonicalizeUrl('https://www.baidu.com/s/1xyz?pwd=abcd'),
    'https://pan.baidu.com/s/1xyz',
  );
  assert.equal(
    canonicalizeUrl('https://www.aliyundrive.com/s/abcDEF?foo=1'),
    'https://www.alipan.com/s/abcDEF',
  );
  assert.equal(canonicalizeUrl('https://drive.uc.cn/s/uc123'), 'https://drive.uc.cn/s/uc123');
  assert.equal(canonicalizeUrl('https://pan.xunlei.com/s/xl123'), 'https://pan.xunlei.com/s/xl123');
  assert.equal(canonicalizeUrl('https://115.com/s/115abc?password=1'), 'https://115.com/s/115abc');
});

test('移动云盘的分享 ID 在 hash 里，不能丢掉', () => {
  assert.equal(
    canonicalizeUrl('https://yun.139.com/shareweb/#/w/i/ABC123'),
    'https://yun.139.com/shareweb/#/w/i/ABC123',
  );
  assert.equal(
    canonicalizeUrl('https://caiyun.139.com/w/i/XYZ789?xxx=1'),
    'https://yun.139.com/shareweb/#/w/i/XYZ789',
  );
});

test('磁力/电驴与普通链接', () => {
  assert.equal(canonicalizeUrl('magnet:?xt=urn:btih:abc'), 'magnet:?xt=urn:btih:abc');
  assert.equal(canonicalizeUrl('ed2k://|file|a.mkv|1|hash|/'), 'ed2k://|file|a.mkv|1|hash|/');
  assert.equal(canonicalizeUrl('https://example.com/a/'), 'https://example.com/a');
  assert.equal(canonicalizeUrl(''), '');
  assert.equal(canonicalizeUrl('not a url'), 'not a url');
});

test('urlKeyFor 把密码算进去', () => {
  // URL 里的 pwd 只是参数，canonicalizeUrl 会丢掉；密码要靠 normalizeLink 单独提取后传入。
  assert.equal(
    urlKeyFor('https://pan.quark.cn/s/abc?pwd=1111'),
    urlKeyFor('https://pan.quark.cn/s/abc'),
  );
  assert.equal(urlKeyFor('https://pan.quark.cn/s/abc', '1111'), 'https://pan.quark.cn/s/abc#1111');
  assert.notEqual(
    urlKeyFor('https://pan.quark.cn/s/abc', '1111'),
    urlKeyFor('https://pan.quark.cn/s/abc', '2222'),
  );
});

test('detectCloudType 识别常见网盘', () => {
  assert.equal(detectCloudType('https://pan.quark.cn/s/x'), 'quark');
  assert.equal(detectCloudType('https://pan.baidu.com/s/x'), 'baidu');
  assert.equal(detectCloudType('https://www.alipan.com/s/x'), 'aliyun');
  assert.equal(detectCloudType('https://drive.uc.cn/s/x'), 'uc');
  assert.equal(detectCloudType('https://pan.xunlei.com/s/x'), 'xunlei');
  assert.equal(detectCloudType('https://yun.139.com/shareweb/#/w/i/x'), 'mobile');
  assert.equal(detectCloudType('https://pan.123684.com/s/x'), '123');
  assert.equal(detectCloudType('magnet:?xt=urn:btih:x'), 'magnet');
  assert.equal(detectCloudType('ed2k://|file|x|'), 'ed2k');
  assert.equal(detectCloudType('https://example.com/x'), 'other');
});

test('normalizeCloudType 兼容中文名', () => {
  assert.equal(normalizeCloudType('夸克'), 'quark');
  assert.equal(normalizeCloudType('夸克网盘'), 'quark');
  assert.equal(normalizeCloudType('百度'), 'baidu');
  assert.equal(normalizeCloudType('阿里云盘'), 'aliyun');
  assert.equal(normalizeCloudType('139'), 'mobile');
  assert.equal(normalizeCloudType('移动云盘'), 'mobile');
  assert.equal(normalizeCloudType('不知道'), 'other');
});

test('extractPassword 支持常见参数名', () => {
  assert.equal(extractPassword('https://pan.quark.cn/s/x?pwd=abcd'), 'abcd');
  assert.equal(extractPassword('https://pan.quark.cn/s/x?password=zz11'), 'zz11');
  assert.equal(extractPassword('https://pan.quark.cn/s/x', ' 1234 '), '1234');
  assert.equal(extractPassword('https://pan.quark.cn/s/x', 'given'), 'given');
  assert.equal(extractPassword('https://pan.quark.cn/s/x'), '');
});

test('normalizeLink 统一字段并兜底标题', () => {
  const link = normalizeLink({
    title: '',
    note: '备注标题',
    url: 'https://pan.quark.cn/s/abc?pwd=1234',
    channelId: 'ch1',
    channelName: '测试渠道',
  });
  assert.ok(link);
  assert.equal(link.title, '备注标题');
  assert.equal(link.password, '1234');
  assert.equal(link.cloudType, 'quark');
  assert.equal(link.channelId, 'ch1');
  assert.equal(normalizeLink({ title: 'x', url: '', channelId: 'c', channelName: 'n' }), null);
});

test('mapLimit 保序且不超过并发上限', () => {
  const items = Array.from({ length: 10 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  return mapLimit(items, 3, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return item * 2;
  }).then((results) => {
    assert.deepEqual(results, items.map((item) => item * 2));
    assert.ok(peak <= 3, `并发峰值 ${peak} 超过 3`);
  });
});

test('resolveJsonPath / cleanHtml / firstString', () => {
  assert.equal(resolveJsonPath({ data: { list: [{ title: 'A' }] } }, 'data.list[0].title'), 'A');
  assert.equal(resolveJsonPath({ data: {} }, 'data.list[0].title'), undefined);
  assert.equal(cleanHtml('<b>标题</b><br/>第二行&nbsp;&amp;结尾'), '标题\n第二行 &结尾');
  assert.equal(firstString('', null, '', 'ok'), 'ok');
  assert.equal(firstString(0), '0');
  assert.equal(firstString(undefined, null), '');
});
