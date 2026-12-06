// 压测觅影流式引擎：对比 PC 单路 vs PC+TV 叠路、不同分片/并发。
// 用法: DATA_DIR=/tmp/yc-bench/data MB=60 npx tsx scripts/bench-stream.ts <fid>
// 只在运行时用 getQuarkCookie() 读取 cookie，源码不含任何密钥；只打印吞吐与主机名。
import fs from 'node:fs';

const newDataDir = `${process.env.HOME}/Library/Application Support/miyin/data`;
const legacyDataDir = `${process.env.HOME}/Library/Application Support/yingchao/data`;
process.env.DATA_DIR =
  process.env.DATA_DIR ||
  (!fs.existsSync(newDataDir) && fs.existsSync(legacyDataDir) ? legacyDataDir : newDataDir);

const fid = process.argv[2];
const MB = Number(process.env.MB || 60);
if (!fid) {
  console.error('usage: tsx scripts/bench-stream.ts <fid>');
  process.exit(1);
}

const { debugDownloadUrl, getQuarkCookie, refreshQuarkTicket } = await import(
  '../server/quark.js'
);
const { isQuarkTvEnabled, resolveQuarkTvPlayUrl } = await import(
  '../server/quark-tv.js'
);
const { openQuarkRangeStream } = await import('../server/quark-stream.js');
const { config } = await import('../server/config.js');

const cookie = getQuarkCookie();

async function collectPcUrls(): Promise<string[]> {
  const urls: string[] = [];
  for (let i = 0; i < 20 && urls.length < 12; i++) {
    try {
      const u = await debugDownloadUrl(fid);
      if (u && !urls.includes(u)) urls.push(u);
    } catch {
      /* ignore */
    }
  }
  return urls;
}

async function measure(
  label: string,
  urls: string[],
  chunkMb: number,
  conc: number,
) {
  const headers: Record<string, string> = {
    Cookie: cookie,
    Referer: 'https://pan.quark.cn/',
    'User-Agent': config.userAgent,
    'Accept-Encoding': 'identity',
  };
  const size = MB * 1024 * 1024;
  const t0 = Date.now();
  let bytes = 0;
  let concSeen = 0;
  const p = await openQuarkRangeStream({
    url: urls[0],
    urls,
    headers,
    range: `bytes=0-${size - 1}`,
    signal: new AbortController().signal,
    chunkSize: chunkMb * 1024 * 1024,
    adaptive: false,
    concurrency: conc,
    onBytes: (n: number) => {
      bytes += n;
    },
    onConcurrency: (v: number) => {
      concSeen = v;
    },
  } as never);
  if (!p) {
    console.log(`${label}: stream=null`);
    return 0;
  }
  try {
    for await (const _ of p.stream as AsyncIterable<unknown>) {
      /* drain */
    }
  } catch {
    /* ignore */
  }
  const dt = (Date.now() - t0) / 1000;
  p.cancel?.();
  const speed = bytes / 1024 / 1024 / dt;
  console.log(
    `${label}: ${(bytes / 1024 / 1024).toFixed(0)}MB ${dt.toFixed(1)}s = ${speed.toFixed(2)} MB/s (conc~${concSeen}, urls=${urls.length})`,
  );
  return speed;
}

async function main() {
  try {
    await refreshQuarkTicket(true);
  } catch {
    /* ignore */
  }
  const pcUrls = await collectPcUrls();
  let tvUrl = '';
  if (isQuarkTvEnabled()) {
    const t = Date.now();
    try {
      const tv = await resolveQuarkTvPlayUrl(fid, 'download');
      tvUrl = tv.url || '';
    } catch (e) {
      console.log('TV 线路解析失败：', (e as Error).message);
    }
    console.log(`TV 下载线解析耗时 ${Date.now() - t}ms`);
  }
  let tvStreamUrl = '';
  if (isQuarkTvEnabled()) {
    try {
      const s = await resolveQuarkTvPlayUrl(fid, 'streaming');
      tvStreamUrl = s.url || '';
    } catch (e) {
      console.log('TV 转码线解析失败：', (e as Error).message);
    }
  }
  const all = [...new Set([...pcUrls, tvUrl].filter(Boolean))];
  const hosts = (list: string[]) => [...new Set(list.map((u) => new URL(u).host))];
  console.log(`PC 直链 ${pcUrls.length} 条，入口 [${hosts(pcUrls).join(', ')}]`);
  console.log(`TV 直链 ${tvUrl ? 1 : 0} 条，入口 [${hosts([tvUrl]).join(', ')}]`);
  console.log(`合计 ${all.length} 条，不同入口 ${hosts(all).length} 个，每轮 ${MB}MB\n`);
  if (!all.length) return;
  // 关键假设：按 CDN 入口去重（每个 host 只留一条），避免 4 条同机 PC 直链稀释掉 TV 快线。
  const byHost = [...new Map(all.map((u) => [new URL(u).host, u])).values()];
  const tvOnly = tvUrl ? [tvUrl] : [];
  console.log(`按入口去重后 ${byHost.length} 条：${hosts(byHost).join(', ')}\n`);
  const matrix: Array<[string, string[], number, number]> = [
    ['2MB x8', byHost, 2, 8],
    ['4MB x8', byHost, 4, 8],
    ['2MB x8', byHost, 2, 8],
    ['4MB x8', byHost, 4, 8],
  ];
  for (const [label, urls, chunk, conc] of matrix) {
    if (urls.length) await measure(label, urls, chunk, conc);
  }
}

main();

export {};
