import './helpers/env.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after } from 'node:test';
import { openQuarkRangeStream } from '../server/quark-stream.js';

/**
 * 夸克分片拉流引擎的回归测试：不联网，用本地 HTTP 服务扮演 CDN。
 *
 * 重点是「边下边推」：队头分片的字节一到达就应交给播放器，
 * 不能等整块下载完——否则一条慢连接会把播放卡住整块时间。
 */

const FIRST = 512 * 1024;
const BLOCK = 2 * 1024 * 1024;
const FILE_SIZE = FIRST + BLOCK;

// 固定内容，便于校验顺序和完整性。
const file = Buffer.alloc(FILE_SIZE);
for (let i = 0; i < file.length; i++) file[i] = (i * 31 + 7) % 251;

// 512KB 之后的那一块按 64KB / 50ms 涓流发送（约 1.6 秒），
// 模拟 CDN 只给队头一条慢连接的情况。
const TRICKLE_STEP = 64 * 1024;
const TRICKLE_MS = 50;

const server = http.createServer((req, res) => {
  const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
  if (!match) {
    res.writeHead(416);
    res.end();
    return;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), FILE_SIZE - 1) : FILE_SIZE - 1;
  if (start > end || start >= FILE_SIZE) {
    res.writeHead(416);
    res.end();
    return;
  }
  const slice = file.subarray(start, end + 1);
  res.writeHead(206, {
    'Content-Type': 'video/x-matroska',
    'Content-Range': `bytes ${start}-${end}/${FILE_SIZE}`,
    'Content-Length': String(slice.length),
  });
  if (start < FIRST) {
    res.end(slice);
    return;
  }
  let offset = 0;
  const timer = setInterval(() => {
    if (offset >= slice.length) {
      clearInterval(timer);
      res.end();
      return;
    }
    res.write(slice.subarray(offset, offset + TRICKLE_STEP));
    offset += TRICKLE_STEP;
  }, TRICKLE_MS);
  res.on('close', () => clearInterval(timer));
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as AddressInfo;
after(() => server.close());

test('队头分片边下边推：慢连接也不会等整块下完', async () => {
  const abort = new AbortController();
  const stream = await openQuarkRangeStream({
    url: `http://127.0.0.1:${port}/video.mkv`,
    headers: {},
    range: 'bytes=0-',
    signal: abort.signal,
    chunkSize: BLOCK,
    concurrency: 2,
    adaptive: false,
  });
  assert.ok(stream, '应该返回并发分片流');

  const chunks: Buffer[] = [];
  let total = 0;
  let firstBlockAt = 0;
  let nextByteAt = 0;
  const started = Date.now();

  for await (const chunk of stream.stream) {
    const buf = Buffer.from(chunk);
    chunks.push(buf);
    const before = total;
    total += buf.length;
    if (before < FIRST && total >= FIRST) firstBlockAt = Date.now() - started;
    // 第一块（512KB）之后收到的第一个字节：旧实现要等整块 2MB 下完才出现。
    if (before >= FIRST && !nextByteAt) nextByteAt = Date.now() - started;
  }

  assert.equal(total, FILE_SIZE, '总字节数应与文件一致');
  assert.ok(Buffer.concat(chunks).equals(file), '内容顺序应与源文件一致');

  assert.ok(firstBlockAt > 0 && nextByteAt > 0, '应收到完整的两段数据');
  const gap = nextByteAt - firstBlockAt;
  assert.ok(
    gap < 600,
    `队头块应在下载完成前就开始输出（实际等待 ${gap}ms，整块约需 1600ms）`,
  );
});

test('小范围请求交给单流路径处理', async () => {
  const abort = new AbortController();
  const stream = await openQuarkRangeStream({
    url: `http://127.0.0.1:${port}/video.mkv`,
    headers: {},
    range: 'bytes=0-1023',
    signal: abort.signal,
  });
  assert.equal(stream, null);
});
