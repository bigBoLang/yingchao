import { config } from './config.js';
import {
  finishJob,
  getRuntimeSettings,
  getStats,
  getTopHotSubjects,
  listCachedResourceSubjects,
  listChannels,
  listHistorySubjects,
  listJobs,
  listUnsearchedCollectionSubjects,
  now,
  startJob,
} from './db.js';
import { refreshAllCollections } from './douban.js';
import { searchSubjectResources } from './services/search.js';
import { startPansou } from './services.js';
import { validateStaleResources } from './validator.js';
import { probePlaySpeed, type ProbeResult } from './speed-probe.js';

type JobName =
  | 'collections'
  | 'hot-resources'
  | 'coverage'
  | 'cache-refresh'
  | 'history-resources'
  | 'validate'
  | 'speed-probe';
const running = new Set<JobName>();

function lastFinished(name: JobName): number {
  const job = listJobs(100).find((item) => item.name === name && item.finishedAt);
  return job?.finishedAt || 0;
}

function due(name: JobName, hours: number): boolean {
  return now() - lastFinished(name) >= hours * 3600;
}

async function withJob<T>(
  name: JobName,
  fn: () => Promise<T>,
): Promise<{ skipped?: boolean; result?: T; error?: string }> {
  if (running.has(name)) return { skipped: true };
  running.add(name);
  const jobId = startJob(name);
  try {
    const result = await fn();
    const message =
      name === 'collections'
        ? '榜单缓存已刷新'
        : name === 'hot-resources'
          ? `已刷新 ${JSON.stringify(result)}`
          : name === 'coverage'
            ? `榜单覆盖完成：${JSON.stringify(result)}`
            : name === 'cache-refresh'
              ? `缓存资源刷新完成：${JSON.stringify(result)}`
              : `巡检完成：${JSON.stringify(result)}`;
    finishJob(jobId, 'ok', message);
    return { result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    finishJob(jobId, 'error', message);
    return { error: message };
  } finally {
    running.delete(name);
  }
}

export async function runCollectionsJob(): Promise<{ skipped?: boolean; error?: string }> {
  const outcome = await withJob('collections', async () => {
    const summary: Record<string, number> = {};
    await refreshAllCollections((key, count, error) => {
      summary[key] = count;
      if (error) console.error(`[job] ${key}: ${error}`);
    });
    return summary;
  });
  return { skipped: outcome.skipped, error: outcome.error };
}

export async function runHotResourcesJob(): Promise<{
  skipped?: boolean;
  error?: string;
  refreshed?: number;
  resources?: number;
}> {
  const runtime = getRuntimeSettings();
  const channels = listChannels(true);
  const hasHealthyChannel = channels.some(
    (channel) => channel.lastOkAt && now() - channel.lastOkAt < 7 * 86400,
  );
  if (!hasHealthyChannel) {
    return {
      skipped: true,
      error: '还没有成功使用过的渠道，先完成一次手动检索后再启用热门缓存刷新',
    };
  }
  const subjects = getTopHotSubjects(Math.max(1, runtime.hotRefreshLimit));
  let refreshed = 0;
  let resources = 0;
  const outcome = await withJob('hot-resources', async () => {
    for (const subject of subjects) {
      try {
        const result = await searchSubjectResources(subject, {
          force: true,
          cloudType: 'quark',
        });
        refreshed++;
        resources += result.resources.length;
      } catch (error) {
        console.error(`[job] 刷新《${subject.title}》资源失败：`, error);
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    return { subjects: subjects.length, refreshed, resources };
  });
  return {
    skipped: outcome.skipped,
    error: outcome.error,
    refreshed,
    resources,
  };
}

/**
 * 榜单覆盖：榜单里很多条目从没人搜过，列表上就没有资源标签。
 * 每轮挑一批「没有资源且 24 小时内没搜过」的条目补检索，慢慢把榜单铺满。
 */
export async function runCoverageJob(): Promise<{
  skipped?: boolean;
  error?: string;
  refreshed?: number;
  resources?: number;
}> {
  const channels = listChannels(true);
  const hasHealthyChannel = channels.some(
    (channel) => channel.lastOkAt && now() - channel.lastOkAt < 7 * 86400,
  );
  if (!hasHealthyChannel) {
    return {
      skipped: true,
      error: '还没有成功使用过的渠道，先完成一次手动检索后再启用榜单覆盖',
    };
  }
  const subjects = listUnsearchedCollectionSubjects(
    Math.max(1, config.coverageRefreshLimit),
    Math.max(24, config.coverageRefreshHours * 4),
  );
  if (!subjects.length) return { skipped: true };

  let refreshed = 0;
  let resources = 0;
  const outcome = await withJob('coverage', async () => {
    for (const subject of subjects) {
      try {
        const result = await searchSubjectResources(subject, {
          force: true,
          cloudType: 'quark',
        });
        refreshed++;
        resources += result.resources.length;
      } catch (error) {
        console.error(`[job] 榜单覆盖《${subject.title}》资源失败：`, error);
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    return { subjects: subjects.length, refreshed, resources };
  });
  return {
    skipped: outcome.skipped,
    error: outcome.error,
    refreshed,
    resources,
  };
}

/**
 * 缓存资源刷新：已有资源的作品按「最久没重新检索」排队，每轮挑一批重搜。
 * 这样老片能补到新出的 4K / REMUX 版本，失效或只有枪版的条目也有机会换源。
 */
export async function runCacheRefreshJob(): Promise<{
  skipped?: boolean;
  error?: string;
  refreshed?: number;
  resources?: number;
}> {
  const channels = listChannels(true);
  const hasHealthyChannel = channels.some(
    (channel) => channel.lastOkAt && now() - channel.lastOkAt < 7 * 86400,
  );
  if (!hasHealthyChannel) {
    return {
      skipped: true,
      error: '还没有成功使用过的渠道，先完成一次手动检索后再启用缓存资源刷新',
    };
  }
  const runtime = getRuntimeSettings();
  const subjects = listCachedResourceSubjects(
    Math.max(1, runtime.cacheRefreshLimit),
    now() - Math.max(1, runtime.cacheRefreshHours) * 3600,
  );
  if (!subjects.length) return { skipped: true };

  let refreshed = 0;
  let resources = 0;
  const outcome = await withJob('cache-refresh', async () => {
    for (const subject of subjects) {
      try {
        const result = await searchSubjectResources(subject, {
          force: true,
          cloudType: 'quark',
        });
        refreshed++;
        resources += result.resources.length;
      } catch (error) {
        console.error(`[job] 刷新缓存资源《${subject.title}》失败：`, error);
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    return { subjects: subjects.length, refreshed, resources };
  });
  return {
    skipped: outcome.skipped,
    error: outcome.error,
    refreshed,
    resources,
  };
}

export async function runHistoryResourcesJob(): Promise<{
  skipped?: boolean;
  error?: string;
  refreshed?: number;
  resources?: number;
}> {
  const channels = listChannels(true);
  const hasHealthyChannel = channels.some(
    (channel) => channel.lastOkAt && now() - channel.lastOkAt < 7 * 86400,
  );
  if (!hasHealthyChannel) {
    return {
      skipped: true,
      error: '还没有成功使用过的渠道，先完成一次手动检索后再启用播放记录缓存',
    };
  }
  const subjects = listHistorySubjects(Math.max(1, config.historyRefreshLimit));
  if (!subjects.length) return { skipped: true };

  let refreshed = 0;
  let resources = 0;
  const outcome = await withJob('history-resources', async () => {
    for (const subject of subjects) {
      try {
        const result = await searchSubjectResources(subject, {
          force: true,
          cloudType: 'quark',
        });
        refreshed++;
        resources += result.resources.length;
      } catch (error) {
        console.error(`[job] 刷新播放记录《${subject.title}》资源失败：`, error);
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    return { subjects: subjects.length, refreshed, resources };
  });
  return {
    skipped: outcome.skipped,
    error: outcome.error,
    refreshed,
    resources,
  };
}

export async function runValidateJob(): Promise<{
  skipped?: boolean;
  error?: string;
  checked?: number;
  valid?: number;
  invalid?: number;
  locked?: number;
  unknown?: number;
}> {
  const runtime = getRuntimeSettings();
  const outcome = await withJob('validate', () =>
    validateStaleResources(config.validateBatch, runtime.validateHours),
  );
  const result = outcome.result as
    | { checked: number; valid: number; invalid: number; locked: number; unknown: number }
    | undefined;
  return { skipped: outcome.skipped, error: outcome.error, ...(result || {}) };
}

export async function runSpeedProbeJob(): Promise<{
  skipped?: boolean;
  error?: string;
  avgSpeed?: number;
  peakSpeed?: number;
  reason?: string;
}> {
  const outcome = await withJob('speed-probe', () => probePlaySpeed());
  const result = outcome.result as ProbeResult | undefined;
  if (outcome.skipped) return { skipped: true };
  if (outcome.error) return { error: outcome.error };
  return {
    ...(result?.skipped ? { skipped: true } : {}),
    ...(result?.reason ? { reason: result.reason } : {}),
    ...(result?.avgSpeed != null
      ? {
          avgSpeed: Math.round(result.avgSpeed / 1024),
          peakSpeed: Math.round((result.peakSpeed || 0) / 1024),
        }
      : {}),
  };
}

export async function runJob(
  name: string,
): Promise<{ skipped?: boolean; error?: string; [key: string]: unknown }> {
  if (name === 'collections') return runCollectionsJob();
  if (name === 'hot-resources') return runHotResourcesJob();
  if (name === 'coverage') return runCoverageJob();
  if (name === 'cache-refresh') return runCacheRefreshJob();
  if (name === 'history-resources') return runHistoryResourcesJob();
  if (name === 'speed-probe') {
    if (config.webClientMode) return { skipped: true, reason: '网页版不启用服务端测速' };
    return runSpeedProbeJob();
  }
  if (name === 'validate') return runValidateJob();
  throw new Error(`未知任务：${name}`);
}

async function tick(): Promise<void> {
  const runtime = getRuntimeSettings();
  if (!runtime.schedulerEnabled) return;

  // PanSou 是本机检索的单点：被关掉或崩溃后，所有网盘渠道都会 fetch failed。
  // startPansou() 只在端口关着且启用自动启动时才真正拉起进程，这里每轮巡检一次。
  void startPansou().catch((error) => {
    console.error('[scheduler] PanSou 守护失败：', error);
  });

  const stats = getStats();
  if (stats.subjects === 0 || due('collections', config.collectionRefreshHours)) {
    await runCollectionsJob();
  }
  if (getStats().subjects > 0 && due('hot-resources', runtime.hotRefreshHours)) {
    await runHotResourcesJob();
  }
  if (getStats().subjects > 0 && due('coverage', config.coverageRefreshHours)) {
    await runCoverageJob();
  }
  if (stats.resources > 0 && due('cache-refresh', runtime.cacheRefreshHours)) {
    await runCacheRefreshJob();
  }
  if (stats.subjects > 0 && due('history-resources', runtime.historyRefreshHours)) {
    await runHistoryResourcesJob();
  }
  if (stats.resources > 0 && due('validate', runtime.validateHours)) {
    await runValidateJob();
  }
  // 速度探针依赖服务端夸克 Cookie / 播放缓存；网页版没有这些，直接跳过。
  if (!config.webClientMode && due('speed-probe', runtime.speedProbeHours)) {
    await runSpeedProbeJob();
  }
}

let interval: NodeJS.Timeout | null = null;

export function startScheduler(): void {
  if (interval) return;
  const runtime = getRuntimeSettings();
  if (!runtime.schedulerEnabled) {
    console.log('[scheduler] 已禁用（SCHEDULER_ENABLED=false）');
    return;
  }
  setTimeout(() => {
    tick().catch((error) => console.error('[scheduler] tick failed:', error));
  }, 5000);
  interval = setInterval(() => {
    tick().catch((error) => console.error('[scheduler] tick failed:', error));
  }, 5 * 60 * 1000);
  console.log('[scheduler] 已启动：榜单/热门资源/榜单覆盖/缓存资源刷新/链接巡检/播放记录缓存/速度探针');
}

export function stopScheduler(): void {
  if (interval) clearInterval(interval);
  interval = null;
}
