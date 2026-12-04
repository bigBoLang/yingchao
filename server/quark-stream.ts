import { Readable } from 'node:stream';
import { rangeFetch as fetch } from './direct-fetch.js';

// 夸克直链对单连接有明显限速。浏览器播放时通常只发一个大 Range 请求，
// 这里把一个 Range 拆成多个小块并发拉取，再按顺序喂给播放器。
// 这样不会改变播放器看到的内容，但能利用会员账号的多连接带宽。
//
// 关键点：每一块都是「边下边推」——后台泵把字节放进该块的缓冲，
// 消费端永远从队头块按到达顺序取数据。所以即使某条连接被 CDN 限速，
// 播放器也一直有字节进账，不会出现「等整块下载完」的队头堵塞。
const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
// 实测（50GB、90GB 原盘，PC+TV 按入口去重后两条线）：每条链 4 路就吃满了，
// 单链 4 路与 8 路速度无差别。总并发 = 链数 × 4（两条链就是 4/4 共 8 路）。
const MIN_CONCURRENCY = 4;
const MAX_CONCURRENCY = 32;
const MAX_PER_LINK_CONCURRENCY = 4;
const ADAPT_INTERVAL_MS = 400;
// 预取缓冲的硬上限：不管开多少路，未消费的分片总字节数不超过这个值。
// 默认 512MB（约 8MB/s 下 64 秒）；VPS 内存只有 1.8G、服务 MemoryMax=384M，
// 用 PREFETCH_BUDGET_MB=256 压住，避免缓冲把进程撑爆。
const PREFETCH_BUDGET_BYTES =
  Math.max(64, Number(process.env.PREFETCH_BUDGET_MB) || 512) * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 120000;
// 首块只用 512KB：原来要等整块 8MB 下完才回数据，起播会卡好几秒。
const FIRST_CHUNK_SIZE = 512 * 1024;
// 首块只给「等到响应头」这么长时间：URL 失效时尽快换下一条入口，
// 但响应头到了之后不限制 body 读取时间（客户端可能先缓冲再播）。
const FIRST_HEADER_TIMEOUT_MS = 8000;
// 连接健康检查：8 秒没收到任何字节直接换链；持续 6 秒仍低于阈值也换。
// 「慢」只是换一条链重试，不能像硬错误那样把整条链冷却 60 秒——只有两条
// 链时，冷却一条直接等于吞吐腰斩，播放就会卡一下。
const IDLE_TIMEOUT_MS = 8000;
const SLOW_CHECK_AFTER_MS = 6000;
const SLOW_MIN_BPS = 0.35 * 1024 * 1024;
const SLOW_RETRY_LIMIT = 1;
const SLOW_COOLDOWN_MS = 10_000;
const HARD_COOLDOWN_MS = 60_000;

export interface QuarkRangeStream {
  status: number;
  headers: Record<string, string>;
  stream: Readable;
  cancel: () => void;
}

interface OpenQuarkRangeStreamOptions {
  url: string;
  /** 备用直链（同内容）：分片会轮流分给它们，用来叠加多条 CDN 的带宽。 */
  urls?: string[];
  /** 跳过文件头部的伪装字节（比如资源站给 MKV 前面加 8 字节 PNG 头）。 */
  skipBytes?: number;
  headers: Record<string, string>;
  range?: string;
  signal: AbortSignal;
  chunkSize?: number;
  // 固定并发数；不传或 adaptive 为 true 时按链数 × 4 分配（每链 4 路）。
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

/** 一个待消费的分片：后台泵负责下载，消费端按块顺序取走已到达的字节。 */
interface Block {
  start: number;
  end: number;
  expected: number;
  parts: Uint8Array[];
  /** 已从上游收到的字节数（含已消费部分），断流重试时从这里续传。 */
  received: number;
  /** 已交给播放器的字节数。 */
  consumed: number;
  done: boolean;
  error: unknown;
  active: boolean;
  /** 因「连接过慢」主动换链的次数，防止在全局限速时反复重连。 */
  slowRetries: number;
  waiters: Set<() => void>;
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
  // 主链 + 备用链：同一份文件的多个 CDN 入口。平时轮流分片叠加带宽；
  // 硬错误冷却 60s、单纯变慢只让路 10s，期间分片走健康链，避免坏链拖垮整条流。
  const urls = options.urls?.filter(Boolean).length ? options.urls.filter(Boolean) : [options.url];
  // 单链并发上限 4：实测单链 4 路已吃满，8 路及以上只是排队。
  // 总并发按「链数 × 4」算，两条链即 4/4 共 8 路；单链文件就 4 路。
  const maxLimit = Math.min(
    MAX_CONCURRENCY,
    Math.max(MIN_CONCURRENCY, urls.length * MAX_PER_LINK_CONCURRENCY),
  );
  // 目标就是「每链 4 路」：不再因为偶发失败把总并发降下来，否则两条链
  // 会掉到 2/2，播放中就会出现一次明显的补加载。
  const minLimit = maxLimit;
  // 显式 adaptive=false 时用固定并发（压测用，不受上限约束）。
  const fixedConcurrency = options.adaptive === false;
  let limit = fixedConcurrency
    ? Math.max(2, options.concurrency || DEFAULT_CONCURRENCY)
    : maxLimit;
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

  let urlCursor = 0;
  const linkCooldown = urls.map(() => 0);

  const pickPrimary = (): number => {
    const now = Date.now();
    const healthy = urls.map((_, i) => i).filter((i) => linkCooldown[i] <= now);
    const pool = healthy.length ? healthy : urls.map((_, i) => i);
    return pool[urlCursor++ % pool.length];
  };

  // 每连接近期平均速度（字节/秒），由 adapt() 采样窗口更新。
  let recentPerConnBps = 0;

  async function fetchChunk(
    urlIndex: number,
    start: number,
    end: number,
    deadlineMs?: number,
    attemptSignal?: AbortSignal,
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
        ...(attemptSignal ? [attemptSignal] : []),
      ]),
    });
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`上游不支持分段拉流（HTTP ${response.status}）`);
    }
    return response;
  }

  // 单个分片的总耗时死线：按近期每连接均速的 2 倍耗时估算。
  // 队头现在是边下边推，慢但持续出数据的连接不该被误杀——真正僵死的
  // 连接交给 12s 空闲超时处理，明显慢于其它链的交给慢连接检查处理。
  // 所以这里只兜底极端情况，区间放宽到 [15s, 120s]。
  const chunkDeadlineMs = (expected: number): number => {
    const floorBps = Math.max(recentPerConnBps / 2, 0.12 * 1024 * 1024);
    // AbortSignal.timeout 只接受整数毫秒。
    const ms = Math.round((expected / floorBps) * 1000);
    return Math.min(Math.max(ms, 15_000), 120_000);
  };

  try {
    const firstStart = parsed.start;
    const firstEnd = Math.min(
      parsed.end ?? firstStart + firstSize - 1,
      firstStart + firstSize - 1,
    );
    // 首块可能拿到一条坏入口：轮流换链，短超时，别让起播卡死。
    let firstResponse: Response | null = null;
    const firstAttempts = Math.max(2, urls.length);
    for (let attempt = 0; attempt < firstAttempts && !firstResponse; attempt++) {
      const headerController = new AbortController();
      const headerTimer = setTimeout(
        () => headerController.abort(new Error('首块连接超时')),
        FIRST_HEADER_TIMEOUT_MS,
      );
      try {
        firstResponse = await fetchChunk(
          pickPrimary(),
          firstStart,
          firstEnd,
          undefined,
          headerController.signal,
        );
      } catch {
        if (controller.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 120));
      } finally {
        // 响应头已到就撤掉计时器，body 只受 120s 总超时约束。
        clearTimeout(headerTimer);
      }
    }
    if (!firstResponse) {
      cleanup();
      controller.abort();
      return null;
    }
    const first = firstResponse;
    const upstreamTotal = parseTotal(first.headers.get('content-range'));
    const total = upstreamTotal ? upstreamTotal - skip : null;
    if (!total || firstStart >= total) {
      await first.body?.cancel().catch(() => {});
      cleanup();
      controller.abort();
      return null;
    }

    const end = Math.min(parsed.end ?? total - 1, total - 1);
    const firstExpected = Math.min(firstSize, end - firstStart + 1);

    const status = options.range ? 206 : 200;
    const contentLength = end - firstStart + 1;
    const contentType = first.headers.get('content-type') || 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(contentLength),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    if (status === 206) {
      headers['Content-Range'] = `bytes ${firstStart}-${end}/${total}`;
    }

    // —— 分片泵与消费队列 ——
    // 每个分片都由独立的泵异步拉取，收到的字节按顺序进入该块的 parts。
    // 消费端从队头块取数据，因此「预取」和「边下边推」同时成立：
    // 后面的块在后台攒，队头的块有多少推多少。
    const pending = new Map<number, Block>();
    let pendingBytes = 0;
    let activeCount = 0;
    let fetchedInWindow = 0;
    let failedChunks = 0;
    let sampleAt = Date.now();
    let nextStart = firstStart + firstExpected;

    const wake = (block: Block) => {
      if (!block.waiters.size) return;
      for (const notify of block.waiters) notify();
      block.waiters.clear();
    };

    // 采样窗口：既用于给分片算动态死线，也用于判断「这条连接是不是太慢」。
    const adapt = () => {
      const now = Date.now();
      const elapsed = (now - sampleAt) / 1000;
      if (elapsed * 1000 < ADAPT_INTERVAL_MS) return;
      const previousLimit = limit;
      if (!fixedConcurrency) {
        // 无失败就逐块爬升，只有出现失败/超时才降档。
        if (failedChunks > 0) {
          limit = Math.max(minLimit, limit - 1);
        } else {
          limit = Math.min(maxLimit, limit + 4);
        }
        if (limit !== previousLimit) options.onConcurrency?.(limit);
      }
      if (elapsed > 0 && activeCount > 0) {
        recentPerConnBps = fetchedInWindow / elapsed / activeCount;
      }
      fetchedInWindow = 0;
      sampleAt = now;
      failedChunks = 0;
    };

    const slowThresholdBps = () =>
      Math.max(SLOW_MIN_BPS, Math.min(recentPerConnBps * 0.3, 2 * 1024 * 1024));

    // 拉一个分片。失败时从已收字节处续传，绝不重复已喂出的数据。
    const pump = async (block: Block): Promise<void> => {
      block.active = true;
      activeCount++;
      try {
        const attempts = Math.max(2, urls.length);
        let lastError: unknown;
        for (let attempt = 0; attempt < attempts; attempt++) {
          if (controller.signal.aborted) break;
          if (block.received >= block.expected) break;
          const remaining = block.expected - block.received;
          const urlIndex = pickPrimary();
          const attemptStart = Date.now();
          const attemptBase = block.received;
          const attemptController = new AbortController();
          let idleTimer: NodeJS.Timeout | undefined;
          const armIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(
              () => attemptController.abort(new Error('连接空闲超时')),
              IDLE_TIMEOUT_MS,
            );
          };
          armIdle();
          try {
            const response = await fetchChunk(
              urlIndex,
              block.start + block.received,
              block.end,
              chunkDeadlineMs(remaining),
              attemptController.signal,
            );
            const reader = response.body?.getReader();
            if (!reader) throw new Error('上游没有返回数据流');
            // 响应头已到，重新计时：等头的时间不该算进空闲窗口。
            armIdle();
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.length) continue;
                armIdle();
                block.received += value.length;
                block.parts.push(value);
                pendingBytes += value.length;
                fetchedInWindow += value.length;
                // 按实际到达的字节回调，这样并发分片下网速统计也是连续的。
                options.onBytes?.(value.length);
                wake(block);
                adapt();
                // 慢路径：6 秒内明显低于其它连接的平均速度，换一条链重试。
                if (
                  urls.length > 1 &&
                  block.slowRetries < SLOW_RETRY_LIMIT &&
                  Date.now() - attemptStart >= SLOW_CHECK_AFTER_MS &&
                  (block.received - attemptBase) / ((Date.now() - attemptStart) / 1000) <
                    slowThresholdBps()
                ) {
                  block.slowRetries += 1;
                  const now = Date.now();
                  if (urls.some((_, i) => i !== urlIndex && linkCooldown[i] <= now)) {
                    // 只是慢，不是坏：短暂让路即可，别把整条链冷却 60 秒。
                    linkCooldown[urlIndex] = now + SLOW_COOLDOWN_MS;
                  }
                  const slowError = new Error('连接过慢，切换线路') as Error & { slow?: boolean };
                  slowError.slow = true;
                  throw slowError;
                }
              }
            } finally {
              if (block.received < block.expected) {
                await reader.cancel().catch(() => {});
              }
            }
            if (block.received !== block.expected) {
              throw new Error('上游分段数据不完整');
            }
            break;
          } catch (error) {
            lastError = error;
            // 客户端主动断开（快进/关播放器）时不刷错误日志，也不标记坏链。
            if (controller.signal.aborted) break;
            const slow = (error as Error & { slow?: boolean }).slow === true;
            // 慢链换线不算失败，不触发降档；只有真正的错误才长冷却。
            if (!slow) failedChunks += 1;
            console.error(
              `[stream] 分片 ${block.start}+${block.received} 第 ${attempt + 1} 次尝试失败: ${(error as Error).message}`,
            );
            if (urls.length > 1) {
              const now = Date.now();
              if (urls.some((_, i) => i !== urlIndex && linkCooldown[i] <= now)) {
                linkCooldown[urlIndex] = now + (slow ? SLOW_COOLDOWN_MS : HARD_COOLDOWN_MS);
              }
            }
            if (block.received >= block.expected) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          } finally {
            if (idleTimer) clearTimeout(idleTimer);
          }
        }
        if (block.received < block.expected && !controller.signal.aborted) {
          block.error = lastError ?? new Error('上游分段拉流失败');
        }
      } finally {
        block.active = false;
        activeCount--;
        block.done = true;
        wake(block);
      }
    };

    const ensureBlock = (start: number): Block => {
      const existing = pending.get(start);
      if (existing) return existing;
      const chunkEnd = Math.min(start + chunkSize - 1, end);
      const block: Block = {
        start,
        end: chunkEnd,
        expected: chunkEnd - start + 1,
        parts: [],
        received: 0,
        consumed: 0,
        done: false,
        error: null,
        active: false,
        slowRetries: 0,
        waiters: new Set(),
      };
      pending.set(start, block);
      void pump(block).catch(() => {});
      return block;
    };

    // 工作槽位 = 正在消费的队头 + 预取分片；队头没占用连接时留一个槽给它。
    const fill = (headPos: number, headNeedsSlot: boolean) => {
      const capacity = Math.max(0, limit - (headNeedsSlot ? 0 : 1));
      while (
        nextStart <= end &&
        activeCount < capacity &&
        pendingBytes < PREFETCH_BUDGET_BYTES
      ) {
        if (nextStart === headPos || pending.has(nextStart)) {
          nextStart += chunkSize;
          continue;
        }
        ensureBlock(nextStart);
        nextStart += chunkSize;
      }
    };

    // 消费一个分片：有多少推多少，没有数据才等；断流时先推完已收的再报错。
    async function* consumeBlock(block: Block): AsyncGenerator<Uint8Array> {
      while (block.consumed < block.expected) {
        const part = block.parts.shift();
        if (part) {
          // 防御：CDN 若忽略 Range 多给了字节，只输出本块范围内的部分。
          const remain = block.expected - block.consumed;
          const out = part.length > remain ? part.subarray(0, remain) : part;
          block.consumed += out.length;
          pendingBytes -= part.length;
          yield out;
          continue;
        }
        if (controller.signal.aborted) throw new Error('播放已取消');
        if (block.error) throw block.error;
        if (block.done) throw new Error('上游分段数据不完整');
        await new Promise<void>((resolve) => {
          const wakeOne = () => {
            block.waiters.delete(wakeOne);
            resolve();
          };
          block.waiters.add(wakeOne);
        });
      }
    }

    async function* chunks(): AsyncGenerator<Uint8Array> {
      let position = firstStart;
      try {
        // 首块边读边推：起播不等整块，512KB 一到就开始出画面。
        let firstReceived = 0;
        const firstReader = first.body?.getReader();
        if (!firstReader) throw new Error('上游没有返回数据流');
        while (true) {
          const { done, value } = await firstReader.read();
          if (done) break;
          if (!value || !value.length) continue;
          firstReceived += value.length;
          fetchedInWindow += value.length;
          options.onBytes?.(value.length);
          yield value;
        }
        if (firstReceived !== firstExpected) throw new Error('上游分段数据不完整');
        position += firstExpected;

        while (position <= end) {
          const block = pending.get(position) ?? ensureBlock(position);
          // 先把预取槽位补满，再开始喂队头，保证多连接一直在跑。
          fill(position, !block.done);
          yield* consumeBlock(block);
          pending.delete(position);
          position += block.expected;
          adapt();
          fill(position, false);
        }
      } finally {
        cleanup();
        controller.abort();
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
