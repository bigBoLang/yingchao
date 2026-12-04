import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cloud,
  Database,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import type {
  ChannelSearchResult,
  CloudType,
  QuarkFile,
  Resource,
  ResourceChannelStat,
  SearchResponse,
  Subject,
  SubjectBundle,
} from '../types';
import { api } from '../api';
import { useToast } from './Toast';
import { ResourceCard } from './ResourceCard';
import { EmptyState, LoadingBlock } from './EmptyState';
import { CLOUD_LABELS, relativeTime } from '../lib/format';

const VIDEO_NAME = /\.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i;

// 标题经常吹成 4K REMUX，实际文件是 TC1080P 枪版；挑最佳资源时以文件名为准。
const CAM_RE =
  /(?:枪版|抢鲜|抢先版|盗摄|盗录|影版|影院版|TS版|TC版|CAMRip|HD-?CAM|HD-?TS|TELESYNC|TELECINE|(?:^|[^A-Za-z])(?:CAM|TS|TC)(?:[^A-Za-z]|$))/i;

function isCamVersion(...texts: string[]): boolean {
  return texts.some((text) => CAM_RE.test(text || ''));
}

const CLOUD_FILTERS: Array<{ value: CloudType | 'all'; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'quark', label: '夸克' },
  { value: 'mobile', label: '移动' },
  { value: 'baidu', label: '百度' },
  { value: 'aliyun', label: '阿里' },
  { value: 'uc', label: 'UC' },
  { value: 'xunlei', label: '迅雷' },
  { value: 'magnet', label: '磁力' },
];

const STATUS_RANK: Record<Resource['status'], number> = {
  valid: 0,
  unknown: 1,
  locked: 2,
  invalid: 3,
};

// 未检测 / 需提取码的链接也直接展示（带状态徽标），只隐藏确认失效的。
// 「未检测」不代表不可用，很多链接要等后台慢慢检测才知道结果。
const VISIBLE_STATUSES = new Set<Resource['status']>(['valid', 'locked', 'unknown']);

// 资源标题里通常带着画质和字幕信息：把「高画质 + 双语/中文字幕」排到前面。
// 从真实解析结果提取最大视频文件
function biggestVideo(files: QuarkFile[]): QuarkFile | null {
  const videos = files.filter((item) => !item.isDir && /.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i.test(item.name));
  if (!videos.length) return null;
  return videos.reduce((max, item) => ((item.size || 0) > (max.size || 0) ? item : max), videos[0]);
}

function qualityScore(text: string): number {
  if (/4k|2160p|uhd|remux|原盘/i.test(text)) return 3;
  if (/1080p|bluray|blu-ray|蓝光|bdrip/i.test(text)) return 2;
  if (/720p/i.test(text)) return 1;
  return 0;
}

function subtitleScore(text: string): number {
  if (/双语|中英|简英|简繁英|中日|多字幕|多语字幕/i.test(text)) return 2;
  if (/中字|中文字幕|简中|简繁|字幕|内嵌|内置|外挂|硬字/i.test(text)) return 1;
  return 0;
}

// 标题里经常直接写着体积（如【78.39GB】）。解析优先级用它把大体积资源先排进来，
// 但最终仍以解析出来的真实文件大小为准（标题体积有虚标）。
function declaredSizeBytes(text: string): number {
  const match = text.match(/(\d+(?:\.\d+)?)\s*(?:GB|GiB|G)\b/i);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value * 1024 ** 3 : 0;
}

function resourceRank(resource: Resource): number {
  const text = `${resource.title} ${resource.note}`;
  const base = qualityScore(text) * 10 + subtitleScore(text);
  // 标题里明写枪版/TC 的直接沉底，把解析机会留给可能的正片版本。
  return isCamVersion(text) ? base - 100 : base;
}

// 从资源里聚合「网盘类型 + 渠道」的资源数；与列表口径一致，含未检测/需提取码。
function statsFromResources(resources: Resource[]): ResourceChannelStat[] {
  const map = new Map<string, ResourceChannelStat>();
  for (const resource of resources) {
    if (!VISIBLE_STATUSES.has(resource.status)) continue;
    const channelId = resource.channelId || resource.channelName || 'unknown';
    const key = `${resource.cloudType}::${channelId}`;
    const current = map.get(key);
    if (current) {
      current.count += 1;
      continue;
    }
    map.set(key, {
      cloudType: resource.cloudType,
      channelId,
      channelName: resource.channelName || channelId,
      count: 1,
    });
  }
  return [...map.values()];
}

export function ResourcePanel({
  subject,
  initialResources,
  initialSearchState,
  initialChannels,
  shouldSearch,
  onOpenPlayer,
  bindPlayFirst,
}: {
  subject: Subject;
  initialResources: Resource[];
  initialSearchState: SubjectBundle['searchState'];
  initialChannels: SubjectBundle['channels'];
  shouldSearch: boolean;
  onOpenPlayer: (resource: Resource, files: QuarkFile[]) => void;
  bindPlayFirst: (fn: () => void) => void;
}) {
  const toast = useToast();
  const [resources, setResources] = useState<Resource[]>(initialResources);
  const [cloud, setCloud] = useState<CloudType | 'all'>('quark');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [channelResults, setChannelResults] = useState<ChannelSearchResult[]>([]);
  const [channelStats, setChannelStats] = useState<ResourceChannelStat[]>(() =>
    statsFromResources(initialResources),
  );
  const [lastSearchedAt, setLastSearchedAt] = useState(initialSearchState.lastSearchedAt);
  const [resolvedFiles, setResolvedFiles] = useState<Record<string, QuarkFile[]>>({});
  const [expanded, setExpanded] = useState(false);
  // 检索后后台还在检测链接 / 补别名结果时，轮询轻量接口把新状态拉回来。
  const [bgChecking, setBgChecking] = useState(false);
  const [expanding, setExpanding] = useState(false);
  const autoStarted = useRef(false);

  // 解析候选资源，返回最大的视频文件；失败或无视频返回 null。
  const resolveCandidate = async (
    resource: Resource,
  ): Promise<{ resource: Resource; files: QuarkFile[]; video: QuarkFile; cam: boolean } | null> => {
    let files = resolvedFiles[resource.id];
    if (!files) {
      try {
        // 网页版：服务端只返回分享元数据（stoken + 视频文件 + share_fid_token），
        // 真正的转存和播放都在浏览器里用用户自己的夸克账号完成。
        const result = await api<{ files: QuarkFile[]; error?: string; message?: string }>(
          `/api/resources/${resource.id}/share`,
          { method: 'POST' },
        );
        if (result.error || !result.files) return null;
        files = result.files;
        setResolvedFiles((current) => ({ ...current, [resource.id]: files! }));
      } catch {
        return null;
      }
    }
    if (!files) return null;
    const videos = files.filter((item) => !item.isDir && VIDEO_NAME.test(item.name));
    if (!videos.length) return null;
    // 同一个分享里可能有正片和枪版样本：优先从非枪版文件里挑最大的。
    const clean = videos.filter((item) => !isCamVersion(item.name));
    const pool = clean.length ? clean : videos;
    const video = pool.reduce((max, item) => ((item.size || 0) > (max.size || 0) ? item : max), pool[0]);
    return {
      resource,
      files,
      video,
      cam: isCamVersion(video.name) || isCamVersion(resource.title, resource.note),
    };
  };

  // 「最佳资源」按真实文件体积取最大：把候选都解析出来（最多 5 个，3 路并发），
  // 失效/无视频的自动跳过，再选体积最大的可播放文件。标题体积虚标的不会被选中。
  const chooseBestCandidate = async (candidates: Resource[]) => {
    const results: Array<Awaited<ReturnType<typeof resolveCandidate>>> = new Array(
      candidates.length,
    ).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        const index = next++;
        results[index] = await resolveCandidate(candidates[index]);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    const playable = results.filter(
      (item): item is NonNullable<(typeof results)[number]> => Boolean(item),
    );
    if (!playable.length) return null;
    // 有非枪版就只在非枪版里挑最大的；全都没有才退回枪版并标记出来。
    const clean = playable.filter((item) => !item.cam);
    const pool = clean.length ? clean : playable;
    const best = pool.reduce((max, item) =>
      (item.video.size || 0) > (max.video.size || 0) ? item : max,
    );
    return { ...best, camOnly: clean.length === 0 };
  };

  // 候选优先给标题看起来是正片的，再按体积/画质排序，避免把解析次数浪费在明写的枪版上。
  const bestCandidates = () => {
    const clean = sorted.filter((resource) => !isCamVersion(resource.title, resource.note));
    const cam = sorted.filter((resource) => isCamVersion(resource.title, resource.note));
    return [...clean, ...cam].slice(0, 6);
  };

  // 播放最佳资源：分享里可能只有压缩包/失效文件，跳过后继续找真正带视频的
  const playFirstResource = async () => {
    const candidates = bestCandidates();
    if (!candidates.length) return;
    toast.push('正在解析最佳资源…', 'info');
    const best = await chooseBestCandidate(candidates);
    if (!best) {
      toast.push('前几个资源都没有可播放的视频文件，换一个试试', 'info');
      return;
    }
    if (best.camOnly) {
      toast.push('前几个资源解析出来都是枪版/TC，没有高清正片版本', 'info');
    }
    onOpenPlayer(best.resource, best.files);
    toast.push('已打开播放器', 'success');
  };

  const runSearch = async (force = true, cloudType: CloudType | 'all' = cloud) => {
    setLoading(true);
    setError('');
    try {
      const result = await api<SearchResponse>(`/api/subjects/${subject.id}/search`, {
        method: 'POST',
        body: JSON.stringify({ force, cloudType }),
      });
      setResources(result.resources);
      setChannelResults(result.channels);
      // 与列表口径保持一致：有效 + 需提取码 + 未检测都计入来源统计。
      setChannelStats(statsFromResources(result.resources));
      setLastSearchedAt(result.searchedAt);
      // 后台还会继续检测未知链接 / 补别名结果，先开始轮询。
      setBgChecking(result.resources.some((resource) => resource.status === 'unknown'));
      setExpanding(Boolean(result.expanding || result.enriching));
      const errors = result.channels.filter((channel) => channel.error);
      if (errors.length) {
        toast.push(`${errors.length} 个渠道返回错误，可展开查看详情`, 'info');
      } else if (result.resources.length === 0) {
        toast.push('没有检索到资源，可以尝试其他网盘或稍后再试', 'info');
      } else {
        toast.push(`检索完成，共 ${result.resources.length} 条缓存资源`, 'success');
      }
      if (result.expanding || result.enriching) {
        const parts = [
          result.expanding ? '原名/别名' : '',
          result.enriching ? '备用源' : '',
        ].filter(Boolean);
        toast.push(`结果偏少，正在用${parts.join('、')}后台补充，稍后自动刷新`, 'info');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!shouldSearch || autoStarted.current) return;
    autoStarted.current = true;
    void runSearch(false, 'quark');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldSearch]);

  // 后台检测 / 备用源 / 别名补充通常要 5~30 秒，期间轮询轻量接口刷新列表。
  useEffect(() => {
    if (!bgChecking && !expanding) return;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (cancelled) return;
      attempts += 1;
      try {
        // 拉全部网盘，切换上方网盘筛选时不需要重新请求。
        const data = await api<{ resources: Resource[]; searchedAt?: number }>(
          `/api/subjects/${subject.id}/resources?cloudType=all`,
        );
        if (cancelled) return;
        if (Array.isArray(data.resources)) {
          setResources(data.resources);
          setChannelStats(statsFromResources(data.resources));
          if (data.searchedAt) setLastSearchedAt(data.searchedAt);
          const stillUnknown = data.resources.some((resource) => resource.status === 'unknown');
          setBgChecking(stillUnknown);
          const keepGoing = (stillUnknown || expanding) && attempts < 10;
          if (!keepGoing) setExpanding(false);
          if (keepGoing) timer = setTimeout(poll, 3000);
          return;
        }
      } catch {
        // 网络抖动时继续重试几次
      }
      if (!cancelled && attempts < 6) {
        timer = setTimeout(poll, 3000);
      } else {
        setBgChecking(false);
        setExpanding(false);
      }
    };
    timer = setTimeout(poll, 2500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bgChecking, expanding, subject.id]);

  const filtered = useMemo(
    () => {
      const base = cloud === 'all' ? resources : resources.filter((resource) => resource.cloudType === cloud);
      // 失效的链接不再展示；未检测 / 需提取码的保留，并带状态徽标。
      return base.filter((resource) => VISIBLE_STATUSES.has(resource.status));
    },
    [resources, cloud],
  );

  // 后台批量解析，拿到真实文件后驱动排序。用本地缓存，不重复打网盘。
  // 只解析已确认有效的链接，并限制前 12 条，避免同时打几十个未检测的分享。
  // 标题写了体积的优先解析（大的在前），这样「最大资源」不用等所有分享都解析完。
  useEffect(() => {
    let cancelled = false;
    const queue = filtered
      .filter(
        (resource) =>
          resource.cloudType === 'quark' &&
          resource.status === 'valid' &&
          !resolvedFiles[resource.id],
      )
      .sort((a, b) => {
        const sa = declaredSizeBytes(`${a.title} ${a.note}`);
        const sb = declaredSizeBytes(`${b.title} ${b.note}`);
        if (sa !== sb) return sb - sa;
        return resourceRank(b) - resourceRank(a);
      })
      .slice(0, 12);
    let index = 0;
    const worker = async () => {
      while (!cancelled && index < queue.length) {
        const resource = queue[index++];
        try {
          const result = await api<{ files: QuarkFile[] }>(`/api/resources/${resource.id}/share`, {
            method: 'POST',
          });
          if (!cancelled && result.files) {
            setResolvedFiles((current) => ({ ...current, [resource.id]: result.files }));
          }
        } catch {
          // 单条解析失败不阻塞其它
        }
      }
    };
    if (queue.length) {
      void worker();
      void worker();
      void worker();
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered]);

  const sorted = useMemo(() => {
    const scoreOf = (resource: Resource) => {
      const files = resolvedFiles[resource.id] || [];
      const video = biggestVideo(files);
      // 有真实视频的优先，体积大的优先；没有解析结果的退回标题评分
      return {
        hasVideo: video ? 1 : 0,
        size: video ? video.size || 0 : 0,
        titleRank: resourceRank(resource),
        status: STATUS_RANK[resource.status],
        match: resource.matchScore,
        last: resource.lastSeenAt,
      };
    };
    return [...filtered].sort((a, b) => {
      const sa = scoreOf(a);
      const sb = scoreOf(b);
      if (sa.hasVideo !== sb.hasVideo) return sb.hasVideo - sa.hasVideo;
      if (sa.hasVideo && sb.hasVideo && sa.size !== sb.size) {
        // 真实体积从大到小：最大的就是码率/画质最高的版本。
        return sb.size - sa.size;
      }
      if (sa.titleRank !== sb.titleRank) return sb.titleRank - sa.titleRank;
      if (sa.status !== sb.status) return sa.status - sb.status;
      if (sb.match !== sa.match) return sb.match - sa.match;
      return sb.last - sa.last;
    });
  }, [filtered, resolvedFiles]);

  const visibleResources = expanded ? sorted : sorted.slice(0, 5);

  // 顶部「播放最佳资源」按钮复用这里的同一套选择与解析逻辑
  useEffect(() => {
    bindPlayFirst(playFirstResource);
  });

  useEffect(() => {
    setExpanded(false);
  }, [cloud, subject.id]);

  const channelErrors = channelResults.filter((channel) => channel.error);
  const activeChannels = initialChannels.filter((channel) => channel.enabled);

  // 按网盘类型分组，每组下横排展示各渠道的有效资源数。
  const cloudStats = useMemo(() => {
    const map = new Map<
      CloudType,
      { cloudType: CloudType; total: number; channels: ResourceChannelStat[] }
    >();
    for (const stat of channelStats) {
      const entry =
        map.get(stat.cloudType) || { cloudType: stat.cloudType, total: 0, channels: [] };
      entry.total += stat.count;
      entry.channels.push(stat);
      map.set(stat.cloudType, entry);
    }
    for (const entry of map.values()) entry.channels.sort((a, b) => b.count - a.count);
    return [...map.values()].sort((a, b) => b.total - a.total);
  }, [channelStats]);

  const cloudTotals = useMemo(() => {
    const totals = new Map<CloudType, number>();
    for (const group of cloudStats) totals.set(group.cloudType, group.total);
    return totals;
  }, [cloudStats]);

  const totalVisibleCount = useMemo(
    () => [...cloudTotals.values()].reduce((sum, count) => sum + count, 0),
    [cloudTotals],
  );
  const validCount = useMemo(
    () => filtered.filter((resource) => resource.status === 'valid').length,
    [filtered],
  );
  const pendingCount = filtered.length - validCount;

  const countForFilter = (value: CloudType | 'all') =>
    value === 'all' ? totalVisibleCount : cloudTotals.get(value) || 0;

  return (
    <section className="resource-panel" id="resources">
      <div className="resource-panel-head">
        <div>
          <span className="eyebrow">NETDISK SEARCH</span>
          <h2>
            网盘资源
            <span className="resource-count">{resources.length}</span>
          </h2>
          <p>
            网页版支持夸克站内转存与播放；其他网盘保留检索，可复制链接到对应 App 打开。
            链接来自公开搜索渠道，缓存于本地并定期检测可用性。
          </p>
        </div>
        <div className="resource-panel-actions">
          <span className="cache-time">
            <Database size={14} />
            {lastSearchedAt ? `缓存于 ${relativeTime(lastSearchedAt)}` : '尚未检索'}
          </span>
          {bgChecking || expanding ? (
            <span className="cache-time">
              <Loader2 size={14} className="spin" />
              {expanding ? '后台补充中…' : '后台检测中…'}
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => runSearch(true)}
            disabled={loading}
          >
            {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            {loading ? '检索中…' : '重新检索'}
          </button>
        </div>
      </div>

      <div className="cloud-filter-row">
        <div className="cloud-filters">
          <Cloud size={15} />
          {CLOUD_FILTERS.map((item) => (
            <button
              type="button"
              key={item.value}
              className={`chip ${cloud === item.value ? 'active' : ''}`}
              onClick={() => setCloud(item.value)}
            >
              {item.label}
              {countForFilter(item.value) > 0 ? (
                <span className="chip-count">{countForFilter(item.value)}</span>
              ) : null}
            </button>
          ))}
        </div>
        <span className="resource-hint">
          <ShieldCheck size={14} />
          自动检测夸克 / 移动云盘分享有效性
        </span>
      </div>

      {cloudStats.length > 0 ? (
        <div className="source-stats">
          <div className="source-stats-head">
            <span>
              资源来源
              <em>{totalVisibleCount}</em>
            </span>
            <span className="source-stats-hint">
              按网盘类型分组，含有效 / 待检测 / 需提取码
            </span>
          </div>
          {cloudStats.map((group) => (
            <div className="source-stats-row" key={group.cloudType}>
              <span className="source-stats-cloud">
                {CLOUD_LABELS[group.cloudType] || group.cloudType}
                <b>{group.total}</b>
              </span>
              <div className="source-stats-channels">
                {group.channels.map((item) => (
                  <span
                    className="source-stats-chip"
                    key={`${group.cloudType}-${item.channelId}`}
                    title={`${item.channelName} · ${item.count} 条资源`}
                  >
                    {item.channelName}
                    <b>{item.count}</b>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {channelErrors.length > 0 ? (
        <details className="channel-warnings">
          <summary>
            <AlertTriangle size={15} />
            {channelErrors.length} 个渠道本次没有返回结果
          </summary>
          <ul>
            {channelErrors.map((result) => (
              <li key={result.channel.id}>
                <strong>{result.channel.name}</strong>
                <span>{result.error}</span>
                {result.channel.type === 'pansou' ? (
                  <Link to="/settings">检查 PanSou 地址</Link>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {error ? (
        <div className="inline-error">
          <AlertTriangle size={16} />
          {error}
        </div>
      ) : null}

      {loading && resources.length === 0 ? (
        <LoadingBlock text="正在并发检索已启用的渠道，首次可能需要几秒…" />
      ) : null}

      {!loading && filtered.length === 0 ? (
        <EmptyState
          icon={<Search size={26} />}
          title={
            expanding && resources.length === 0
              ? '正在后台补充资源…'
              : resources.length
                ? `暂无${CLOUD_LABELS[cloud] || ''}资源`
                : '还没有缓存资源'
          }
          description={
            resources.length
              ? `当前缓存了 ${resources.length} 条资源，但没有属于这个网盘的；切换到「全部」或重新检索试试。`
              : expanding
                ? '正在用原名 / 别名等关键词后台补充，通常需要 5~30 秒，页面会自动刷新。'
                : activeChannels.length
                  ? `已启用 ${activeChannels.length} 个渠道。点击下方按钮开始检索，结果会写入本地缓存。`
                  : '还没有启用的检索渠道，请先到设置中添加 PanSou 或其他渠道。'
          }
          action={
            <div className="empty-actions">
              <button type="button" className="btn btn-primary" onClick={() => runSearch(true)} disabled={loading}>
                {loading ? <Loader2 size={16} className="spin" /> : <Search size={16} />}
                立即检索
              </button>
              <Link to="/settings" className="btn btn-ghost">
                <Settings2 size={16} />
                渠道设置
              </Link>
            </div>
          }
        />
      ) : null}

      <div className="resource-list">
        {visibleResources.map((resource) => (
          <ResourceCard
            key={resource.id}
            resource={resource}
            subject={subject}
            onResolved={(target, files) => onOpenPlayer(target, files)}
            onChecked={(updated) =>
              setResources((current) =>
                current.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
              )
            }
          />
        ))}
      </div>

      {sorted.length > 5 ? (
        <div className="resource-more">
          <span>
            {expanded
              ? `已展开全部 ${sorted.length} 条`
              : `按画质、字幕与匹配度优先展示前 5 条，另有 ${sorted.length - 5} 条`}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? '收起' : `展开全部 ${sorted.length} 条`}
          </button>
        </div>
      ) : null}

      {resources.length > 0 ? (
        <div className="resource-footnote">
          <span>
            <Database size={14} />
            共 {filtered.length} 条资源（有效 {validCount} 条
            {pendingCount > 0 ? `，待检测 / 需提取码 ${pendingCount} 条` : ''}），当前显示{' '}
            {visibleResources.length} 条
          </span>
          <span>已过滤确认失效的链接；后台会继续检测并自动刷新。</span>
        </div>
      ) : null}
    </section>
  );
}
