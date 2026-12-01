import { Readable } from 'node:stream';
import { rangeFetch as fetch } from './direct-fetch.js';

// 夸克直链对单连接有明显限速。浏览器播放时通常只发一个大 Range 请求，
// 这里把一个 Range 拆成多个小块并发拉取，再按顺序喂给播放器。
// 这样不会改变播放器看到的内容，但能利用会员账号的多连接带宽。
// 分片现在是边下边推（streamBody），不存在「等整块下完」的空档，
// 所以默认 2MB 保底、实际播放/strm 走 16MB 大块叠吞吐。
const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
// 夸克对非会员是「单连接限速」，聚合带宽随连接数缓慢上升：
// 实测 8 路约 17Mbps、16 路约 21Mbps、24 路约 26Mbps，再往上开始出现连接超时。
// 所以区间放宽到 4~16，按实际吞吐动态调整，失败时继续降档保稳。
const MIN_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;
const INITIAL_CONCURRENCY = 6;
const ADAPT_INTERVAL_MS = 400;
// 预取缓冲的硬上限：不管开多少路，未消费的分片总字节数不超过这个值。
// 128MB 时 8MB 分片可同时挂 17 块，16 路自适应不会被预算压到 9 路。
const PREFETCH_BUDGET_BYTES = 256 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 120000;
// 首块只用 512KB：原来要等整块 8MB 下完才回数据，起播会卡好几秒。
const FIRST_CHUNK_SIZE = 512 * 1024;

export interface QuarkRangeStream {
  status: number;
  headers: Record<string, string>;
  stream: Readable;
  cancel: () => void;
}

interface OpenQuarkRangeStreamOptions {
  url: string;
  /** 备用直链（同内容）：分片会轮流分给它们，用来叠加两条 CDN 的带宽。 */
  urls?: string[];
  /** 跳过文件头部的伪装字节（比如资源站给 MKV 前面加 8 字节 PNG 头）。 */
  skipBytes?: number;
  headers: Record<string, string>;
  range?: string;
  signal: AbortSignal;
  chunkSize?: number;
  // 固定并发数；不传或 adaptive 为 true 时在 4~8 之间动态调整。
  concurrency?: number;
  adaptive?: boolean;
  // 每从上游收到一块数据就回调字节数，用于实时网速统计。
  onBytes?: (bytes: number) => void;
  // 当前实际并发数变化时回调，用于前端展示。
  onConcurrency?: (value: number) => void;
}

interface ParsedRange {
  start: number;
  end?: number;
}

function parseRange(range?: string): ParsedRange | null {
  if (!range) return { start: 0 };
  // 多段 Range 很少见，交给原来的单流路径处理。
  const match = /^bytes=(\d+)-(\d*)$/i.exec(range.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (end != null && (!Number.isSafeInteger(end) || end < start)) return null;
  return { start, end };
}

function parseTotal(contentRange: string | null): number | null {
  const match = /\/(\d+)\s*$/.exec(contentRange || '');
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

export async function openQuarkRangeStream(
  options: OpenQuarkRangeStreamOptions,
): Promise<QuarkRangeStream | null> {
  const parsed = parseRange(options.range);
  if (!parsed) return null;

  const chunkSize = Math.max(1, options.chunkSize || DEFAULT_CHUNK_SIZE);
  const skip = Math.max(0, options.skipBytes || 0);
  // 默认自适应；显式 adaptive=false 时用固定并发（压测用）。
  const fixedConcurrency = options.adaptive === false;
  let limit = fixedConcurrency
    ? Math.max(2, options.concurrency || DEFAULT_CONCURRENCY)
    : Math.min(
        Math.max(options.concurrency || INITIAL_CONCURRENCY, MIN_CONCURRENCY),
        MAX_CONCURRENCY,
      );
  // 按预算反推最多能同时挂几个分片（含正在消费的那一块）。
  const budgetSlots = Math.max(2, Math.floor(PREFETCH_BUDGET_BYTES / chunkSize) + 1);
  limit = Math.min(limit, budgetSlots);
  const firstSize = Math.min(chunkSize, FIRST_CHUNK_SIZE);
  // 小于首块的 Range 直接走单流，避免为几百 KB 数据额外建连。
  if (parsed.end != null && parsed.end - parsed.start + 1 < firstSize) return null;
  options.onConcurrency?.(limit);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal.addEventListener('abort', onAbort, { once: true });

  const cleanup = () => {
    options.signal.removeEventListener('abort', onAbort);
  };

  // 主链 + 备用链：同一份文件的多个 CDN 入口。平时轮流分片叠加带宽；
  // 某条链失败后进入 60s 冷却，期间分片只走健康链，避免坏链拖垮整条流。
  const urls = options.urls?.filter(Boolean).length ? options.urls.filter(Boolean) : [options.url];
  let urlCursor = 0;
  const linkCooldown = urls.map(() => 0);

  const pickPrimary = (): number => {
    const now = Date.now();
    const healthy = urls.map((_, i) => i).filter((i) => linkCooldown[i] <= now);
    const pool = healthy.length ? healthy : urls.map((_, i) => i);
    return pool[urlCursor++ % pool.length];
  };

  // 每连接近期平均速度（字节/秒），由 adapt() 采样窗口更新。
  // 用于给分片设动态死线：明显慢于平均水平的连接直接掐掉重连。
  let recentPerConnBps = 0;

  async function fetchChunk(
    urlIndex: number,
    start: number,
    end: number,
    deadlineMs?: number,
  ): Promise<Response> {
    const response = await fetch(urls[urlIndex], {
      headers: {
        ...options.headers,
        Range: `bytes=${start + skip}-${end + skip}`,
        // 避免 CDN 对视频做压缩后导致 Range 长度对不上。
        'Accept-Encoding': 'identity',
      },
      redirect: 'follow',
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(CHUNK_TIMEOUT_MS),
        ...(deadlineMs ? [AbortSignal.timeout(deadlineMs)] : []),
      ]),
    });
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`上游不支持分段拉流（HTTP ${response.status}）`);
    }
    return response;
  }

  // 单个分片的总耗时死线：按近期每连接均速的 2 倍耗时估算，
  // 钳制在 [10s, 60s]。健康的慢连接（并发摊薄后单条 ~0.5MB/s、块约 30s）
  // 不会被误杀；而 CDN 坏路径连接（涓流+海量重传）会尽快被掐断换新连接。
  const chunkDeadlineMs = (expected: number): number => {
    const floorBps = Math.max(recentPerConnBps / 2, 0.4 * 1024 * 1024);
    // AbortSignal.timeout 只接受整数毫秒。
    const ms = Math.round((expected / floorBps) * 1000);
    return Math.min(Math.max(ms, 10_000), 60_000);
  };

  // 预取分片要「积极」把数据拉进内存：undici 的流有背压，
  // 不消费的话连接会停滞，并发就名存实亡。所以除当前块边推边读外，
  // 预取块一律整块并行下载。
  async function readBody(response: Response, expected: number): Promise<Buffer> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('上游没有返回数据流');
    const parts: Uint8Array[] = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.length) continue;
      parts.push(value);
      received += value.length;
      fetchedInWindow += value.length;
      // 按实际到达的字节回调，这样并发分片下网速统计也是连续的。
      options.onBytes?.(value.length);
    }
    if (received !== expected) throw new Error('上游分段数据不完整');
    return Buffer.concat(parts, received);
  }

  let fetchedInWindow = 0;

  try {
    const firstStart = parsed.start;
    const firstEnd = Math.min(
      parsed.end ?? firstStart + firstSize - 1,
      firstStart + firstSize - 1,
    );
    const firstResponse = await fetchChunk(0, firstStart, firstEnd);
    const upstreamTotal = parseTotal(firstResponse.headers.get('content-range'));
    const total = upstreamTotal ? upstreamTotal - skip : null;
    if (!total || firstStart >= total) {
      await firstResponse.body?.cancel().catch(() => {});
      cleanup();
      controller.abort();
      return null;
    }

    const end = Math.min(parsed.end ?? total - 1, total - 1);
    const firstExpected = Math.min(firstSize, end - firstStart + 1);

    const status = options.range ? 206 : 200;
    const contentLength = end - firstStart + 1;
    const contentType =
      firstResponse.headers.get('content-type') || 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(contentLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (status === 206) {
      headers['Content-Range'] = `bytes ${firstStart}-${end}/${total}`;
    }

    const pending = new Map<number, Promise<Buffer>>();
    let pendingBytes = firstExpected;
    let nextStart = firstStart + firstExpected;
    // 采样窗口内失败的分片数，用于触发降并发。
    let failedChunks = 0;

    const schedule = (start: number) => {
      const chunkEnd = Math.min(start + chunkSize - 1, end);
      const expected = chunkEnd - start + 1;
      // 每个分片换一条链，让两条 CDN 同时出力；链进冷却后自动避开。
      const primary = pickPrimary();
      // CDN 偶发断流会让整条播放中断；单块失败时换一条链重试一次。
      const fetchWithRetry = async (): Promise<Buffer> => {
        let lastError: unknown;
        // 即使只有一条链也重试一次：掐掉慢连接后新建连接，
        // 往往能换到健康的 CDN 路径。
        const attempts = Math.max(2, urls.length);
        for (let attempt = 0; attempt < attempts; attempt++) {
          const urlIndex = attempt === 0 ? primary : (primary + attempt) % urls.length;
          try {
            const attemptStart = Date.now();
            const body = await readBody(
              await fetchChunk(urlIndex, start, chunkEnd, chunkDeadlineMs(expected)),
              expected,
            );
            const tookMs = Date.now() - attemptStart;
            // 慢分片采样日志：定位「队头被慢块堵住」的具体元凶。
            if (tookMs > 8_000) {
              console.error(
                `[stream] 慢分片 ${start}: ${(expected / 1048576).toFixed(0)}MB 耗时 ${tookMs}ms（${((expected / 1048576) / (tookMs / 1000)).toFixed(2)}MB/s）`,
              );
            }
            return body;
          } catch (error) {
            lastError = error;
            failedChunks += 1;
            console.error(`[stream] 分片 ${start} 第 ${attempt + 1} 次尝试失败: ${(error as Error).message}`);
            if (urls.length > 1) linkCooldown[urlIndex] = Date.now() + 60_000;
            if (controller.signal.aborted) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        throw lastError;
      };
      const promise = fetchWithRetry();
      // 预取分片可能先于当前分片失败；先挂一个空 catch，避免
      // Node 把它当成未处理的 Promise rejection。真正消费时仍会抛出。
      promise.catch(() => {});
      pending.set(start, promise);
      pendingBytes += expected;
    };

    // 工作槽位 = 正在消费的 1 块 + 预取的分片；按当前 limit 补齐。
    // headPos（当前正要消费的块）不预取——它由消费端流式拉取，保证字节不断流。
    const fill = (headPos: number) => {
      while (
        nextStart <= end &&
        pending.size < Math.max(1, limit - 1) &&
        pendingBytes < PREFETCH_BUDGET_BYTES
      ) {
        if (nextStart === headPos) {
          nextStart += chunkSize;
          continue;
        }
        schedule(nextStart);
        nextStart += chunkSize;
      }
    };

    fill(firstStart + firstExpected);

    async function* chunks(): AsyncGenerator<Uint8Array> {
      let position = firstStart;
      let consumed = 0;
      let sampleAt = Date.now();

      // 调度采用 TCP 慢启动式：无失败就逐块爬升并发直到吃满带宽，
      // 只有出现失败/超时才降档。不用「速度变慢就降」——那会死锁在低并发
      //（速度低→降档→更慢→继续降），VideoFunnel 同款策略实测能稳在 10MB/s+。
      const adapt = () => {
        if (fixedConcurrency) return;
        const now = Date.now();
        const elapsed = (now - sampleAt) / 1000;
        if (elapsed * 1000 < ADAPT_INTERVAL_MS) return;
        const previousLimit = limit;
        if (failedChunks > 0) {
          limit = Math.max(MIN_CONCURRENCY, limit - 1);
        } else {
          // 每个窗口 +2 路（vf 同款 rampStep），几秒内爬满 16 路，
          // 不然起播阶段长时间半速跑。
          limit = Math.min(MAX_CONCURRENCY, limit + 2);
        }
        if (limit !== previousLimit) options.onConcurrency?.(limit);
        // 记录每连接近期均速，供分片动态死线判断「这条连接是不是坏路径」。
        if (elapsed > 0 && limit > 0) recentPerConnBps = fetchedInWindow / elapsed / limit;
        fetchedInWindow = 0;
        sampleAt = now;
        failedChunks = 0;
      };

      // 流式队头：当前块边下边推，到多少推多少。这是「永不饿死播放器」的关键——
      // 即使夸克把单连接限速到 0.4MB/s，播放器也一直有字节进账，
      // 不会陷入「零字节饥饿 → 超时重连 → 再饥饿」的死循环。
      // 中途被掐/断流时，从已收字节处换连接续传，绝不重复已喂出的数据。
      async function* streamHead(
        start: number,
        chunkEnd: number,
        expected: number,
      ): AsyncGenerator<Uint8Array> {
        let lastError: unknown;
        let received = 0;
        const attempts = Math.max(2, urls.length);
        for (let attempt = 0; attempt < attempts; attempt++) {
          const urlIndex = pickPrimary();
          try {
            const resp = await fetchChunk(urlIndex, start + received, chunkEnd);
            const reader = resp.body?.getReader();
            if (!reader) throw new Error('上游没有返回数据流');
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || !value.length) continue;
              received += value.length;
              consumed += value.length;
              fetchedInWindow += value.length;
              options.onBytes?.(value.length);
              yield value;
            }
            if (received !== expected) throw new Error('上游分段数据不完整');
            return;
          } catch (error) {
            lastError = error;
            failedChunks += 1;
            console.error(
              `[stream] 队头 ${start}+${received} 第 ${attempt + 1} 次尝试失败: ${(error as Error).message}`,
            );
            if (urls.length > 1) linkCooldown[urlIndex] = Date.now() + 60_000;
            if (controller.signal.aborted) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        throw lastError ?? new Error('队头拉流失败');
      }

      try {
        // 首块边读边推：起播不等整块，512KB 一到就开始出画面。
        let firstReceived = 0;
        const firstReader = firstResponse.body?.getReader();
        if (!firstReader) throw new Error('上游没有返回数据流');
        while (true) {
          const { done, value } = await firstReader.read();
          if (done) break;
          if (!value || !value.length) continue;
          firstReceived += value.length;
          consumed += value.length;
          fetchedInWindow += value.length;
          options.onBytes?.(value.length);
          yield value;
        }
        if (firstReceived !== firstExpected) throw new Error('上游分段数据不完整');
        position += firstExpected;

        while (position <= end) {
          const chunkEnd = Math.min(position + chunkSize - 1, end);
          const expected = chunkEnd - position + 1;
          const promise = pending.get(position);
          if (promise) {
            try {
              const buffer = await promise;
              pending.delete(position);
              pendingBytes -= expected;
              yield buffer;
            } catch {
              // 预取分片失败（超时/被掐）：清掉后走流式队头兜底，
              // 不再让整条流直接挂掉。
              pending.delete(position);
              pendingBytes -= expected;
              yield* streamHead(position, chunkEnd, expected);
            }
          } else {
            yield* streamHead(position, chunkEnd, expected);
          }
          position += expected;
          consumed += expected;
          // 消费完一块后顺带做一次自适应，并补满工作槽位。
          adapt();
          fill(position);
        }
      } finally {
        cleanup();
        controller.abort();
        await Promise.allSettled(pending.values());
      }
    }

    return {
      status,
      headers,
      stream: Readable.from(chunks()),
      cancel: () => {
        cleanup();
        controller.abort();
      },
    };
  } catch {
    cleanup();
    controller.abort();
    return null;
  }
}
