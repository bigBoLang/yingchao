import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  HardDrive,
  History,
  Info,
  ListChecks,
  Loader2,
  Pencil,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Save,
  Server,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Tv,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AdminOverview,
  Channel,
  ChannelType,
  CloudCapability,
  CollectionsResponse,
  Job,
  QuarkSpaceResponse,
  RuntimeSettings,
  SettingsResponse,
  SpeedDaySummary,
  SpeedSample,
} from '../types';
import { api } from '../api';
import { useApi } from '../hooks/useApi';
import { useToast } from '../components/Toast';
import { ChannelModal, type ChannelPreset } from '../components/ChannelModal';
import { QuarkLoginModal } from '../components/QuarkLoginModal';
import { LoadingBlock } from '../components/EmptyState';
import { formatDate, formatSpeed, relativeTime } from '../lib/format';
import {
  getQuarkAccount,
  logoutQuark,
  subscribeQuarkAccount,
} from '../lib/quark-client';

type Tab = 'channels' | 'charts' | 'cache' | 'player' | 'about';

const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {
  pansou: 'PanSou',
  zhuyun: '竹云盘搜',
  http: 'HTTP',
  quarkpanso: 'QuarkPanSo',
  yunso: '小云搜索',
  panws: '盘万搜',
};

// /api/config 还没返回时的兜底：只列觅影确实能直接播放的网盘。
const FALLBACK_CAPABILITIES: CloudCapability[] = [
  {
    cloudType: 'quark',
    label: '夸克网盘',
    mode: 'login',
    playable: true,
    requiresLogin: true,
    note: '需先配置夸克 Cookie 或扫码登录',
  },
];

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: 'channels', label: '渠道管理', icon: <Server size={16} /> },
  { id: 'charts', label: '豆瓣榜单', icon: <ListChecks size={16} /> },
  { id: 'cache', label: '缓存与巡检', icon: <Database size={16} /> },
  { id: 'player', label: '播放器', icon: <Play size={16} /> },
  { id: 'about', label: '关于', icon: <Info size={16} /> },
];

export function SettingsPage() {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('channels');
  const [editing, setEditing] = useState<Channel | null>(null);
  const [adding, setAdding] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [runningJob, setRunningJob] = useState<string | null>(null);
  const [cookieInput, setCookieInput] = useState('');
  const [savingCookie, setSavingCookie] = useState(false);
  const [tvLogin, setTvLogin] = useState<{ id: string; qrData: string } | null>(null);
  const [tvBusy, setTvBusy] = useState(false);
  const [runtime, setRuntime] = useState<RuntimeSettings | null>(null);
  const [player, setPlayer] = useState<SettingsResponse['player'] | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savingCharts, setSavingCharts] = useState(false);
  const [homeSections, setHomeSections] = useState<string[]>([]);
  const [space, setSpace] = useState<QuarkSpaceResponse | null>(null);
  const [spaceError, setSpaceError] = useState('');
  const [cleaningSpace, setCleaningSpace] = useState(false);
  const [speed, setSpeed] = useState<{ items: SpeedSample[]; days: SpeedDaySummary[] } | null>(null);
  const [quarkLoginOpen, setQuarkLoginOpen] = useState(false);
  const [account, setAccount] = useState(getQuarkAccount);

  const overview = useApi<AdminOverview>(() => api('/api/admin/overview'), []);
  const settings = useApi<SettingsResponse>(() => api('/api/settings'), []);
  const collectionsApi = useApi<CollectionsResponse>(() => api('/api/collections'), []);
  const channelsApi = useApi<{ items: Channel[]; presets: ChannelPreset[] }>(
    () => api('/api/channels'),
    [],
  );
  const appConfig = useApi<{
    lanUrls: string[];
    sameNetwork: boolean;
    autoLanRedirect: boolean;
    playProxyMode: string;
    cloudCapabilities?: CloudCapability[];
  }>(() => api('/api/config'), []);

  const cloudCapabilities = appConfig.data?.cloudCapabilities || FALLBACK_CAPABILITIES;
  // 网页版：账号、转存、播放都在浏览器完成，设置页不再展示服务端 Cookie / TV 登录。
  const webMode = settings.data?.webClientMode !== false;

  useEffect(() => subscribeQuarkAccount(() => setAccount(getQuarkAccount())), []);
  const capabilityByType = new Map<string, CloudCapability>(
    cloudCapabilities.map((item) => [item.cloudType as string, item]),
  );
  const playableCapabilities = cloudCapabilities.filter((item) => item.playable);

  useEffect(() => {
    if (settings.data?.runtime) setRuntime(settings.data.runtime);
    if (settings.data?.player) setPlayer(settings.data.player);
    if (settings.data?.homeSections) setHomeSections(settings.data.homeSections);
  }, [settings.data]);

  const loadSpace = () => {
    api<QuarkSpaceResponse>('/api/quark/space')
      .then((data) => {
        setSpace(data);
        setSpaceError('');
      })
      .catch((error: unknown) => {
        setSpace(null);
        setSpaceError(error instanceof Error ? error.message : '读取网盘空间失败');
      });
  };

  const loadSpeed = () => {
    api<{ items: SpeedSample[]; days: SpeedDaySummary[] }>('/api/speed-samples?limit=20&days=7')
      .then(setSpeed)
      .catch(() => setSpeed(null));
  };

  useEffect(() => {
    if (tab === 'cache') {
      // 网页版没有服务端夸克 Cookie，网盘空间接口不可用。
      if (!webMode) loadSpace();
      loadSpeed();
    }
  }, [tab, webMode]);

  const cleanSpace = async () => {
    setCleaningSpace(true);
    try {
      const result = await api<{ removed: number; freedText: string }>('/api/quark/space/clean', {
        method: 'POST',
      });
      toast.push(
        result.removed > 0 ? `已清理 ${result.removed} 个缓存文件，释放 ${result.freedText}` : '没有需要清理的缓存文件',
        'success',
      );
      loadSpace();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '整理失败', 'error');
    } finally {
      setCleaningSpace(false);
    }
  };

  useEffect(() => {
    if (!tvLogin) return;
    const timer = window.setInterval(async () => {
      try {
        const result = await api<{ status: string; message: string }>(
          `/api/quark-tv/login/${tvLogin.id}`,
        );
        if (result.status === 'ok') {
          setTvLogin(null);
          toast.push('夸克 TV 登录成功', 'success');
          settings.reload();
        } else if (result.status === 'expired') {
          setTvLogin(null);
          toast.push(result.message, 'error');
        }
      } catch {
        // 网络抖动时保留二维码，下一轮继续轮询
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [tvLogin]);

  const reloadAll = () => {
    overview.reload();
    settings.reload();
    channelsApi.reload();
  };

  const toggleChannel = async (channel: Channel) => {
    try {
      await api(`/api/channels/${channel.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: !channel.enabled }),
      });
      toast.push(channel.enabled ? '渠道已停用' : '渠道已启用', 'success');
      reloadAll();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error');
    }
  };

  const testChannel = async (channel: Channel) => {
    setTestingId(channel.id);
    try {
      const result = await api<{ ok: boolean; count: number; ms: number; message: string }>(
        `/api/channels/${channel.id}/test`,
        { method: 'POST' },
      );
      toast.push(
        `${channel.name}：${result.message}（${result.count} 条 / ${result.ms}ms）`,
        result.ok ? 'success' : 'error',
      );
      reloadAll();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '测试失败', 'error');
    } finally {
      setTestingId(null);
    }
  };

  const deleteChannel = async (channel: Channel) => {
    if (!window.confirm(`确定删除渠道「${channel.name}」吗？`)) return;
    try {
      await api(`/api/channels/${channel.id}`, { method: 'DELETE' });
      toast.push('渠道已删除', 'success');
      reloadAll();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '删除失败', 'error');
    }
  };

  const runJob = async (name: string) => {
    setRunningJob(name);
    try {
      const result = await api<{ ok: boolean; result: Record<string, unknown> }>('/api/admin/run', {
        method: 'POST',
        body: JSON.stringify({ job: name }),
      });
      const message = JSON.stringify(result.result);
      toast.push(`${name} 执行完成：${message}`, 'success');
      reloadAll();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '任务执行失败', 'error');
    } finally {
      setRunningJob(null);
    }
  };

  const saveRuntime = async () => {
    if (!runtime) return;
    setSavingSettings(true);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ runtime }),
      });
      toast.push('缓存与巡检设置已保存', 'success');
      settings.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const toggleHomeSection = (key: string) => {
    const limit = collectionsApi.data?.maxHomeSections || 16;
    setHomeSections((current) => {
      if (current.includes(key)) return current.filter((item) => item !== key);
      if (current.length >= limit) return current;
      return [...current, key];
    });
  };

  const saveHomeSections = async () => {
    setSavingCharts(true);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ homeSections }),
      });
      toast.push('首页榜单已保存', 'success');
      settings.reload();
      collectionsApi.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    } finally {
      setSavingCharts(false);
    }
  };

  const saveCookie = async (value: string) => {
    setSavingCookie(true);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ quarkCookie: value }),
      });
      toast.push(value ? '夸克 Cookie 已保存' : '夸克 Cookie 已清除', 'success');
      setCookieInput('');
      settings.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    } finally {
      setSavingCookie(false);
    }
  };

  const startTvLogin = async () => {
    setTvBusy(true);
    try {
      const data = await api<{ id: string; qrData: string }>('/api/quark-tv/login', {
        method: 'POST',
      });
      setTvLogin(data);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '二维码获取失败', 'error');
    } finally {
      setTvBusy(false);
    }
  };

  const logoutTv = async () => {
    setTvBusy(true);
    try {
      await api('/api/quark-tv/login', { method: 'DELETE' });
      toast.push('已退出夸克 TV 登录', 'success');
      settings.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '退出失败', 'error');
    } finally {
      setTvBusy(false);
    }
  };

  const updateTvPrefs = async (patch: {
    quarkTvEnabled?: boolean;
    quarkTvLinkMode?: 'streaming' | 'download';
    quarkNetMode?: 'auto' | 'proxy' | 'direct';
  }) => {
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
      settings.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    }
  };

  const savePlayer = async () => {
    if (!player) return;
    setSavingSettings(true);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ player }),
      });
      toast.push('播放器设置已保存', 'success');
      settings.reload();
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.push(`${label}已复制`, 'success');
    } catch {
      toast.push('复制失败，请手动选中复制', 'error');
    }
  };

  const lanUrl = appConfig.data?.lanUrls?.[0] || '';
  let onLan = false;
  try {
    onLan = Boolean(lanUrl) && new URL(lanUrl).origin === window.location.origin;
  } catch {
    onLan = false;
  }

  if (overview.loading && !overview.data) {
    return (
      <div className="container page">
        <LoadingBlock text="正在读取设置与缓存状态…" />
      </div>
    );
  }

  return (
    <div className="container page settings-page">
      <header className="page-head">
        <div>
          <span className="eyebrow">CONTROL CENTER</span>
          <h1>设置</h1>
          <p>管理检索渠道、本地缓存、定期巡检与外部播放器。</p>
        </div>
        <div className="settings-status">
          <span className={`status-pill ${overview.data?.stats.enabledChannels ? 'ok' : 'warn'}`}>
            <Activity size={14} />
            {overview.data?.stats.enabledChannels || 0} 个渠道启用
          </span>
          {webMode ? (
            <>
              <span className={`status-pill ${account.pc ? 'ok' : 'warn'}`}>
                <ShieldCheck size={14} />
                {account.pc ? '夸克网盘已登录' : '夸克网盘未登录'}
              </span>
              <span className={`status-pill ${account.tv ? 'ok' : 'warn'}`}>
                <Tv size={14} />
                {account.tv ? '夸克 TV 已登录' : '夸克 TV 未登录'}
              </span>
            </>
          ) : (
            <span className={`status-pill ${overview.data?.quarkCookieSet ? 'ok' : 'warn'}`}>
              <ShieldCheck size={14} />
              {overview.data?.quarkCookieSet ? '夸克 Cookie 已配置' : '未配置夸克 Cookie'}
            </span>
          )}
        </div>
      </header>

      <nav className="settings-tabs">
        {TABS.map((item) => (
          <button
            type="button"
            key={item.id}
            className={tab === item.id ? 'active' : ''}
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </nav>

      {tab === 'channels' ? (
        <section className="settings-section">
          <div className="settings-section-head">
            <div>
              <h2>检索渠道</h2>
              <p>搜索时会并发调用所有启用的渠道，结果按优先级、相关度和可用性排序。</p>
            </div>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>
              <Plus size={16} />
              添加渠道
            </button>
          </div>

          <div className="playable-legend">
            <span className="playable-legend-title">
              <Play size={13} />
              可播放网盘
            </span>
            {playableCapabilities.map((cap) => (
              <span
                key={cap.cloudType}
                className={`playable-badge ${cap.requiresLogin ? 'login' : 'direct'}`}
                title={cap.note}
              >
                {cap.label}
                <em>{cap.requiresLogin ? '需登录' : '免登录'}</em>
              </span>
            ))}
            <span className="playable-legend-hint">其余网盘暂不支持站内播放，可复制链接到 App 打开。</span>
          </div>

          <div className="channel-list">
            {(channelsApi.data?.items || [])
              .filter((channel) => channel.type === 'pansou')
              .map((channel) => (
              <article key={channel.id} className={`channel-card ${channel.enabled ? '' : 'disabled'}`}>
                <div className="channel-card-main">
                  <div className={`channel-type-icon type-${channel.type}`}>
                    {channel.type === 'http' ? <Server size={19} /> : <Sparkles size={19} />}
                  </div>
                  <div className="channel-card-info">
                    <div className="channel-title-row">
                      <h3>{channel.name}</h3>
                      <span className={`mini-badge type-${channel.type}`}>
                        {CHANNEL_TYPE_LABELS[channel.type] || channel.type}
                      </span>
                      <span className={`mini-badge ${channel.enabled ? 'on' : 'off'}`}>
                        {channel.enabled ? '启用' : '停用'}
                      </span>
                    </div>
                    <p className="channel-url">{channel.baseUrl || '未填写服务地址'}</p>
                    <div className="channel-meta">
                      <span>优先级 {channel.priority}</span>
                      <span>
                        {channel.lastOkAt ? `最近成功 ${relativeTime(channel.lastOkAt)}` : '尚未成功连接'}
                      </span>
                      {channel.lastError ? (
                        <span className="channel-error" title={channel.lastError}>
                          <AlertTriangle size={12} />
                          {channel.lastError.slice(0, 60)}
                        </span>
                      ) : null}
                    </div>
                    {(() => {
                      const configured = Array.isArray(channel.config?.playableCloudTypes)
                        ? (channel.config.playableCloudTypes as string[])
                        : [];
                      const caps = configured
                        .map((type) => capabilityByType.get(type))
                        .filter((cap): cap is CloudCapability => Boolean(cap?.playable));
                      if (!caps.length) return null;
                      return (
                        <div className="channel-playable">
                          <Play size={12} />
                          <span className="channel-playable-label">可播放</span>
                          {caps.map((cap) => (
                            <span
                              key={cap.cloudType}
                              className={`playable-badge ${cap.requiresLogin ? 'login' : 'direct'}`}
                              title={cap.note}
                            >
                              {cap.label}
                              <em>{cap.requiresLogin ? '需登录' : '免登录'}</em>
                            </span>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                </div>
                <div className="channel-card-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => testChannel(channel)}
                    disabled={testingId === channel.id}
                  >
                    {testingId === channel.id ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                    测试
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(channel)}>
                    <Pencil size={15} />
                    编辑
                  </button>
                  <button
                    type="button"
                    className={`btn btn-ghost btn-sm ${channel.enabled ? '' : 'btn-accent'}`}
                    onClick={() => toggleChannel(channel)}
                  >
                    {channel.enabled ? '停用' : '启用'}
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => deleteChannel(channel)}>
                    <Trash2 size={15} />
                  </button>
                </div>
              </article>
            ))}
            {!channelsApi.data?.items.some((channel) => channel.type === 'pansou') ? (
              <div className="inline-empty">还没有渠道，点击右上角添加 PanSou。</div>
            ) : null}
          </div>

          <div className="settings-note">
            <Info size={16} />
            <p>
              PanSou 默认由觅影自动拉起并监听 <code>http://localhost:8888</code>，所有检索只保留夸克网盘链接。
              Telegram 频道需要代理才能访问 t.me；公共 PanSou 节点适合在结果不足时作为备用源。
            </p>
          </div>
        </section>
      ) : null}

      {tab === 'charts' ? (
        <section className="settings-section">
          <div className="settings-section-head">
            <div>
              <h2>豆瓣榜单</h2>
              <p>
                全部 {Object.keys(collectionsApi.data?.defs || {}).length} 个榜单都会缓存到本地；
                勾选的要展示在首页，最多 {collectionsApi.data?.maxHomeSections || 16} 个。
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={saveHomeSections}
              disabled={savingCharts}
            >
              {savingCharts ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
              保存首页榜单
            </button>
          </div>

          <div className="chart-settings">
            {(collectionsApi.data?.groups || []).map((group) => {
              const defs = collectionsApi.data?.defs || {};
              const keys = Object.keys(defs).filter((key) => defs[key].group === group.key);
              return (
                <div className="chart-settings-group" key={group.key}>
                  <div className="chart-settings-head">
                    <div>
                      <h3>{group.title}</h3>
                      <p>{group.subtitle}</p>
                    </div>
                    <span className="mini-badge">{keys.length} 个</span>
                  </div>
                  <div className="chart-settings-list">
                    {keys.map((key) => {
                      const checked = (homeSections || []).includes(key);
                      return (
                        <label
                          key={key}
                          className={`chart-toggle ${checked ? 'checked' : ''}`}
                          title={defs[key].subtitle}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleHomeSection(key)}
                          />
                          <span>
                            <strong>{defs[key].title}</strong>
                            <em>
                              {defs[key].type === 'tv' ? '剧集' : '电影'} ·{' '}
                              {defs[key].ttlHours || 6}h 刷新
                            </em>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="settings-note">
            <Info size={16} />
            <p>
              首页建议保留 4–6 个：实时热榜负责新鲜度，口碑榜和 Top 250 负责质量，分类榜负责覆盖。
              其余榜单仍会出现在「全部榜单」页面。
            </p>
          </div>
        </section>
      ) : null}

      {tab === 'cache' ? (
        <section className="settings-section">
          <div className="settings-section-head">
            <div>
              <h2>缓存与巡检</h2>
              <p>热门影视的资源信息会写入本地 SQLite，后台任务会定期刷新并检测链接可用性。</p>
            </div>
          </div>

          <div className="stats-grid">
            <StatCard label="影视条目" value={overview.data?.stats.subjects || 0} icon={<Database size={17} />} />
            <StatCard label="缓存资源" value={overview.data?.stats.resources || 0} icon={<HardDrive size={17} />} />
            <StatCard label="有效链接" value={overview.data?.stats.validResources || 0} icon={<CheckCircle2 size={17} />} />
            <StatCard label="失效链接" value={overview.data?.stats.invalidResources || 0} icon={<XCircle size={17} />} />
            <StatCard label="检索记录" value={overview.data?.stats.searches || 0} icon={<Activity size={17} />} />
            <StatCard
              label="榜单更新"
              value={overview.data?.stats.lastCollectionUpdate ? relativeTime(overview.data.stats.lastCollectionUpdate) : '—'}
              icon={<RefreshCw size={17} />}
            />
          </div>

          <div className="job-grid">
            <JobCard
              title="刷新豆瓣榜单"
              description="拉取正在热映、热门剧集、Top250 等榜单，更新本地片库。"
              running={runningJob === 'collections'}
              onRun={() => runJob('collections')}
              icon={<RefreshCw size={18} />}
            />
            <JobCard
              title="刷新热门资源"
              description={`按浏览与热度挑选 ${runtime?.hotRefreshLimit || 12} 部作品，重新检索并缓存资源。`}
              running={runningJob === 'hot-resources'}
              onRun={() => runJob('hot-resources')}
              icon={<Sparkles size={18} />}
            />
            <JobCard
              title="榜单资源覆盖"
              description="分批给榜单里还没有资源的作品补检索，列表上的资源标签会逐步补齐。"
              running={runningJob === 'coverage'}
              onRun={() => runJob('coverage')}
              icon={<ListChecks size={18} />}
            />
            <JobCard
              title="刷新缓存资源"
              description={`把已有资源的作品按「最久没重搜」轮换更新，每轮 ${runtime?.cacheRefreshLimit || 16} 部，补新链接和新画质。`}
              running={runningJob === 'cache-refresh'}
              onRun={() => runJob('cache-refresh')}
              icon={<Database size={18} />}
            />
            <JobCard
              title="刷新播放记录资源"
              description="为最近播放的作品重新检索并缓存资源，同时优先巡检这些链接。"
              running={runningJob === 'history-resources'}
              onRun={() => runJob('history-resources')}
              icon={<History size={18} />}
            />
            <JobCard
              title="巡检失效链接"
              description="批量检测缓存中的链接，标记失效或需要提取码的资源。"
              running={runningJob === 'validate'}
              onRun={() => runJob('validate')}
              icon={<ShieldCheck size={18} />}
            />
            {!webMode ? (
              <JobCard
                title="实测播放速度"
                description="从缓存直链拉几秒数据实测夸克 CDN 速度并写入曲线，用于对比掉速。"
                running={runningJob === 'speed-probe'}
                onRun={() => {
                  runJob('speed-probe');
                  setTimeout(loadSpeed, 1500);
                }}
                icon={<Zap size={18} />}
              />
            ) : null}
          </div>

          {!webMode ? (
            <>
          <div className="settings-card">
            <div className="settings-card-head">
              <h3>夸克网盘空间</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={cleanSpace}
                disabled={cleaningSpace}
              >
                {cleaningSpace ? <Loader2 size={15} className="spin" /> : <Trash2 size={15} />}
                立即整理
              </button>
            </div>
            {space ? (
              <>
                <div className="space-bar">
                  <span
                    className={space.space.percent >= space.threshold * 100 ? 'warn' : ''}
                    style={{ width: `${Math.min(100, space.space.percent)}%` }}
                  />
                </div>
                <p className="settings-hint">
                  已用 {space.space.usedText} / {space.space.totalText}（{space.space.percent}%），
                  剩余 {space.space.freeText}。占用超过 {Math.round(space.threshold * 100)}% 时，
                  转存前会自动清理《觅影播放缓存》目录里的旧文件，你自己的目录不会被改动。
                </p>
              </>
            ) : (
              <p className="settings-hint">
                {spaceError || '配置夸克 Cookie 后可查看剩余空间。'}
              </p>
            )}
          </div>

          <div className="settings-card">
            <div className="settings-card-head">
              <h3>播放速度记录</h3>
              <button type="button" className="btn btn-ghost btn-sm" onClick={loadSpeed}>
                <RefreshCw size={15} />
                刷新
              </button>
            </div>
            {speed && speed.items.length ? (
              <>
                {speed.days.length ? (
                  <ul className="speed-days">
                    {speed.days.map((day) => {
                      const best = Math.max(day.peakPlay, day.peakProbe);
                      const scale = Math.max(1, ...speed.days.map((d) => Math.max(d.peakPlay, d.peakProbe)));
                      return (
                        <li key={day.date}>
                          <span className="speed-day-date">{day.date.slice(5)}</span>
                          <span className="speed-day-bar">
                            <span style={{ width: `${Math.max(3, (best / scale) * 100)}%` }} />
                          </span>
                          <span className="speed-day-value">{formatSpeed(best)}</span>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                <ul className="speed-list">
                  {speed.items.slice(0, 8).map((item) => (
                    <li key={item.id}>
                      <span className={`speed-tag ${item.source === 'probe' ? 'probe' : ''}`}>
                        {item.source === 'probe' ? '测速' : '播放'}
                      </span>
                      <span className="speed-name" title={item.fileName}>
                        {item.title || item.fileName || item.host || '播放'}
                      </span>
                      <span className="speed-value">
                        平均 {formatSpeed(item.avgSpeed)} / 峰值 {formatSpeed(item.peakSpeed)}
                      </span>
                      <span className="speed-time">{relativeTime(item.createdAt / 1000)}</span>
                    </li>
                  ))}
                </ul>
                <p className="settings-hint">
                  采样保留 30 天。真实播放会记录平均与峰值速度，定时探针每小时实测一次，
                  掉速时可以对比不同时段和线路。数值为「本机到夸克 CDN」的实际吞吐。
                </p>
              </>
            ) : (
              <p className="settings-hint">
                还没有速度记录。播放任意一部影片，或点上面「实测播放速度」测一次就会出现。
              </p>
            )}
          </div>
            </>
          ) : null}

          {runtime ? (
            <div className="settings-card">
              <div className="settings-card-head">
                <h3>任务参数</h3>
                <button type="button" className="btn btn-primary btn-sm" onClick={saveRuntime} disabled={savingSettings}>
                  {savingSettings ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
                  保存参数
                </button>
              </div>
              <div className="form-grid">
                <label>
                  <span>搜索结果缓存时长（小时）</span>
                  <input
                    type="number"
                    min={0}
                    value={runtime.searchCacheHours}
                    onChange={(event) => setRuntime({ ...runtime, searchCacheHours: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>链接巡检间隔（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={runtime.validateHours}
                    onChange={(event) => setRuntime({ ...runtime, validateHours: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>热门资源刷新间隔（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={runtime.hotRefreshHours}
                    onChange={(event) => setRuntime({ ...runtime, hotRefreshHours: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>每轮刷新作品数</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={runtime.hotRefreshLimit}
                    onChange={(event) => setRuntime({ ...runtime, hotRefreshLimit: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>缓存资源刷新间隔（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={runtime.cacheRefreshHours ?? 6}
                    onChange={(event) => setRuntime({ ...runtime, cacheRefreshHours: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>每轮刷新缓存作品数</span>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    value={runtime.cacheRefreshLimit ?? 16}
                    onChange={(event) => setRuntime({ ...runtime, cacheRefreshLimit: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>播放记录资源刷新间隔（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={runtime.historyRefreshHours ?? 6}
                    onChange={(event) => setRuntime({ ...runtime, historyRefreshHours: Number(event.target.value) })}
                  />
                </label>
                <label>
                  <span>速度探针间隔（小时）</span>
                  <input
                    type="number"
                    min={1}
                    value={runtime.speedProbeHours ?? 1}
                    onChange={(event) => setRuntime({ ...runtime, speedProbeHours: Number(event.target.value) })}
                  />
                </label>
                <label className="switch-label">
                  <span>启用后台自动任务</span>
                  <button
                    type="button"
                    className={`switch ${runtime.schedulerEnabled ? 'on' : ''}`}
                    onClick={() => setRuntime({ ...runtime, schedulerEnabled: !runtime.schedulerEnabled })}
                    aria-pressed={runtime.schedulerEnabled}
                  >
                    <span />
                  </button>
                </label>
              </div>
            </div>
          ) : null}

          <div className="settings-card">
            <div className="settings-card-head">
              <h3>最近任务</h3>
            </div>
            <div className="job-table">
              <div className="job-table-head">
                <span>任务</span>
                <span>状态</span>
                <span>开始时间</span>
                <span>耗时</span>
                <span>信息</span>
              </div>
              {(overview.data?.jobs || []).slice(0, 10).map((job) => (
                <JobRow key={job.id} job={job} />
              ))}
              {!overview.data?.jobs.length ? <div className="inline-empty">还没有任务记录。</div> : null}
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-card-head">
              <h3>榜单缓存</h3>
            </div>
            <div className="collection-grid">
              {(overview.data?.collections || []).map((collection) => (
                <div key={collection.key} className="collection-item">
                  <strong>{overview.data?.collectionDefs[collection.key]?.title || collection.key}</strong>
                  <span>{collection.count} 条 · {relativeTime(collection.updatedAt)}</span>
                </div>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      {tab === 'player' ? (
        <section className="settings-section">
          <div className="settings-section-head">
            <div>
              <h2>播放器</h2>
              <p>
                {webMode
                  ? '夸克视频由浏览器直连 CDN 播放，服务端只负责检索和分享元数据。'
                  : '网盘视频会解析为直链，通过本机代理转发给浏览器或外部播放器。'}
              </p>
            </div>
          </div>

          {webMode ? (
            <div className="settings-card">
              <div className="settings-card-head">
                <div>
                  <h3>夸克账号（只存在浏览器）</h3>
                  <p>
                    PC 账号用于把资源转存到你自己的网盘；TV 账号用于播放夸克压缩画质。
                    两者互不影响，可以只登录其中一个。
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setQuarkLoginOpen(true)}
                >
                  <QrCode size={15} />
                  {account.pc || account.tv ? '管理账号' : '扫码登录'}
                </button>
              </div>
              <div className="quark-account-summary">
                <span className={account.pc ? 'ok' : 'warn'}>
                  <ShieldCheck size={14} />
                  夸克网盘：{account.pc ? '已登录' : '未登录'}
                </span>
                <span className={account.tv ? 'ok' : 'warn'}>
                  <Tv size={14} />
                  夸克 TV：{account.tv ? '已登录' : '未登录'}
                </span>
                {account.pc ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      logoutQuark('pc');
                      toast.push('已退出夸克网盘', 'success');
                    }}
                  >
                    退出网盘
                  </button>
                ) : null}
                {account.tv ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      logoutQuark('tv');
                      toast.push('已退出夸克 TV', 'success');
                    }}
                  >
                    退出 TV
                  </button>
                ) : null}
              </div>
              <p className="form-note">
                登录凭证只保存在本机浏览器 localStorage，不会上传服务端。换浏览器或换设备需要重新扫码。
              </p>
            </div>
          ) : null}

          {!webMode ? (
            <>
          <div className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>夸克 Cookie</h3>
                <p>搜索和链接有效性检测不需要 Cookie；解析网盘内文件、生成播放直链时需要。</p>
              </div>
              <span className={`status-pill ${settings.data?.quarkCookieSet ? 'ok' : 'warn'}`}>
                {settings.data?.quarkCookieSet ? '已配置' : '未配置'}
              </span>
            </div>
            <div className="cookie-row">
              <input
                type="password"
                value={cookieInput}
                onChange={(event) => setCookieInput(event.target.value)}
                placeholder={settings.data?.quarkCookieSet ? settings.data.quarkCookiePreview : '粘贴 pan.quark.cn 请求头中的 Cookie'}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => saveCookie(cookieInput)}
                disabled={savingCookie || !cookieInput.trim()}
              >
                {savingCookie ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
                保存
              </button>
              {settings.data?.quarkCookieSet ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => saveCookie('')}
                  disabled={savingCookie}
                >
                  清除
                </button>
              ) : null}
            </div>
            <ol className="cookie-steps">
              <li>在浏览器登录 <code>pan.quark.cn</code>，打开开发者工具。</li>
              <li>刷新页面，在 Network 里找任意 <code>drive-pc.quark.cn</code> 请求。</li>
              <li>复制请求头里的完整 Cookie，粘贴到上方保存。</li>
            </ol>
            <p className="form-note">
              Cookie 仅保存在本机 SQLite，不会上传。失效后解析会提示更新。
            </p>
          </div>

          <div className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>夸克 TV 驱动</h3>
                <p>
                  扫码登录夸克 TV 后，播放弹窗会提供「原画」和「TV 转码」两种画质：
                  转码起播更快，原画走原文件直链，画质无损；代理播放默认用 8M 分片并发加速。
                </p>
              </div>
              <span
                className={`status-pill ${settings.data?.quarkTv.loggedIn ? 'ok' : 'warn'}`}
              >
                {settings.data?.quarkTv.loggedIn ? '已登录' : '未登录'}
              </span>
            </div>

            {tvLogin ? (
              <div className="tv-login">
                <img src={tvLogin.qrData} alt="夸克 TV 登录二维码" />
                <div>
                  <strong>用夸克 App 扫码确认</strong>
                  <p>扫码后本页会自动更新登录状态，二维码约 5 分钟内有效。</p>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setTvLogin(null)}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <div className="cookie-row">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={startTvLogin}
                  disabled={tvBusy}
                >
                  {tvBusy ? <Loader2 size={15} className="spin" /> : <QrCode size={15} />}
                  {settings.data?.quarkTv.loggedIn ? '重新扫码' : '扫码登录'}
                </button>
                {settings.data?.quarkTv.loggedIn ? (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={logoutTv}
                    disabled={tvBusy}
                  >
                    退出登录
                  </button>
                ) : null}
              </div>
            )}

            <label className="switch-label">
              <span>启用 TV 驱动</span>
              <button
                type="button"
                className={`switch ${settings.data?.quarkTv.enabled ? 'on' : ''}`}
                onClick={() =>
                  updateTvPrefs({ quarkTvEnabled: !settings.data?.quarkTv.enabled })
                }
                aria-pressed={settings.data?.quarkTv.enabled}
              >
                <span />
              </button>
            </label>

            <label className="form-inline">
              <span>默认线路</span>
              <select
                value={settings.data?.quarkTv.linkMode || 'streaming'}
                onChange={(event) =>
                  updateTvPrefs({
                    quarkTvLinkMode: event.target.value as 'streaming' | 'download',
                  })
                }
              >
                <option value="download">原画（原文件直链）</option>
                <option value="streaming">TV 转码（起播快）</option>
              </select>
            </label>

            <label className="form-inline">
              <span>网络线路</span>
              <select
                value={settings.data?.quarkNetMode || 'auto'}
                onChange={(event) =>
                  updateTvPrefs({
                    quarkNetMode: event.target.value as 'auto' | 'proxy' | 'direct',
                  })
                }
              >
                <option value="auto">自动（直连优先，失败走代理）</option>
                <option value="proxy">代理优先（失败走直连）</option>
                <option value="direct">仅直连</option>
              </select>
            </label>

            <p className="form-note">
              播放时仍可在播放弹窗里随时切换线路。TV token 仅保存在本机 SQLite，约 7 天有效；过期后重新扫码即可。
            </p>
          </div>
            </>
          ) : null}

          <div className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>网络与播放地址</h3>
                <p>视频字节会经过当前访问的地址；在家走局域网直连最快。</p>
              </div>
              <span className={`status-pill ${onLan || appConfig.data?.sameNetwork ? 'ok' : 'warn'}`}>
                {onLan ? '局域网直连' : appConfig.data?.sameNetwork ? '同一网络' : '公网访问'}
              </span>
            </div>
            <p className="form-note">
              当前页面：<code>{window.location.origin}</code>
            </p>
            {lanUrl && !onLan ? (
              <div className="cookie-row">
                <code>{lanUrl}</code>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    const target = new URL(lanUrl);
                    target.pathname = window.location.pathname;
                    target.search = window.location.search;
                    window.location.href = target.toString();
                  }}
                >
                  切换到局域网
                </button>
              </div>
            ) : null}
            <p className="form-note">
              {onLan
                ? '当前已经通过局域网直连，播放不经过 Cloudflare。'
                : appConfig.data?.autoLanRedirect
                  ? '从公网域名访问、且客户端与服务器在同一家庭网络时，会自动跳转到局域网地址，播放不再经过 Cloudflare。'
                  : '自动跳转已关闭（AUTO_LAN_REDIRECT=false）。'}
              远程访问（手机流量、公司网络）仍会经过隧道，速度受家庭上传带宽限制。
            </p>
          </div>

          {!webMode ? (
          <div className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>TVBox 电视端接入</h3>
                <p>在电视盒子的 TVBox / 影视TV 等客户端填入下方配置地址，即可用本机的豆瓣榜单和网盘资源。</p>
              </div>
              <span className="status-pill ok">
                <Tv size={14} />
                TVBox 协议
              </span>
            </div>
            <div className="cookie-row">
              <code>{window.location.origin}/tvbox/config</code>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => copyText(`${window.location.origin}/tvbox/config`, 'TVBox 配置地址')}
              >
                <Copy size={15} />
                复制配置地址
              </button>
            </div>
            <div className="cookie-row">
              <code>{window.location.origin}/tvbox/vod</code>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => copyText(`${window.location.origin}/tvbox/vod`, 'TVBox 数据接口')}
              >
                <Copy size={15} />
                复制数据接口
              </button>
            </div>
            <p className="form-note">
              支持分类浏览（正在热映、Top250、热门剧集等）、搜索与详情播放。夸克资源会自动「转存 → 直链 → 本机代理」，
              移动云盘自动解析 HLS。播放流量会经过觅影所在机器，建议电视端与觅影在同一局域网，或部署在可直连的机器上。
            </p>
          </div>
          ) : null}

          {player ? (
            <div className="settings-card">
              <div className="settings-card-head">
                <div>
                  <h3>外部播放器</h3>
                  <p>在资源播放弹窗中显示对应的协议按钮。</p>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={savePlayer} disabled={savingSettings}>
                  {savingSettings ? <Loader2 size={15} className="spin" /> : <Save size={15} />}
                  保存播放器
                </button>
              </div>
              <div className="player-pref-grid">
                {[
                  { key: 'iina' as const, label: 'IINA', desc: 'macOS，iina://weblink' },
                  { key: 'vlc' as const, label: 'VLC', desc: '跨平台，vlc:// 协议' },
                  { key: 'potplayer' as const, label: 'PotPlayer', desc: 'Windows，potplayer:// 协议' },
                  { key: 'mpv' as const, label: 'MPV', desc: '复制 mpv 命令到终端' },
                ].map((item) => (
                  <label key={item.key} className="check-card">
                    <input
                      type="checkbox"
                      checked={player[item.key]}
                      onChange={(event) => setPlayer({ ...player, [item.key]: event.target.checked })}
                    />
                    <div>
                      <strong>{item.label}</strong>
                      <span>{item.desc}</span>
                    </div>
                  </label>
                ))}
              </div>
              <div className="player-pref-grid">
                <h4 style={{gridColumn:'1/-1',margin:'8px 0 4px',fontSize:'0.9rem',color:'var(--muted)'}}>iOS / iPadOS</h4>
                {[
                  { key: 'infuse' as const, label: 'Infuse', desc: 'x-callback-url/play，支持 MKV/H.265/4K' },
                  { key: 'vlcIos' as const, label: 'VLC iOS', desc: 'vlc-x-callback://stream，免费开源' },
                  { key: 'nplayer' as const, label: 'nPlayer', desc: 'nplayer-https:// 协议，付费功能全' },
                ].map((item) => (
                  <label key={item.key} className="check-card">
                    <input
                      type="checkbox"
                      checked={player[item.key]}
                      onChange={(event) => setPlayer({ ...player, [item.key]: event.target.checked })}
                    />
                    <div>
                      <strong>{item.label}</strong>
                      <span>{item.desc}</span>
                    </div>
                  </label>
                ))}
              </div>
              <label className="form-inline">
                <span>默认播放器（点击播放时自动调起）</span>
                <select
                  value={player.defaultExternal}
                  onChange={(event) => setPlayer({ ...player, defaultExternal: event.target.value })}
                >
                  <option value="browser">浏览器（页面内播放）</option>
                  <option value="iina">IINA</option>
                  <option value="vlc">VLC</option>
                  <option value="potplayer">PotPlayer</option>
                  <option value="infuse">Infuse (iOS/macOS)</option>
                  <option value="vlcIos">VLC iOS</option>
                  <option value="nplayer">nPlayer</option>
                  <option value="mxplayer">MX Player (Android)</option>
                  <option value="vlcAndroid">VLC Android</option>
                  <option value="kmplayer">KMPlayer (Android)</option>
                  <option value="mpv">MPV（复制命令）</option>
                </select>
              </label>
              <div className="settings-note">
                <Info size={16} />
                <p>
                  选定后，点击任意资源的播放按钮会先解析直链，再用这个播放器直接打开；选择「浏览器」则留在页面内播放。
                  播放弹窗里也有同一个下拉框，可以随时切换。MPV 没有 URL 协议，选择它会自动复制播放命令。
                </p>
              </div>
              <div className="settings-note">
                <Info size={16} />
                <p>
                  {webMode
                    ? '网页版返回夸克 CDN 的观看地址，外部播放器需要能直接访问互联网；链接会随时间失效，重新打开播放弹窗即可刷新。'
                    : '播放地址形如 http://127.0.0.1:8787/api/play/...，带 Range 支持，可直接拖拽进度条。外部播放器需要能访问本机地址；服务关闭后链接失效。'}
                </p>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {tab === 'about' ? (
        <section className="settings-section">
          <div className="settings-section-head">
            <div>
              <span className="eyebrow">ABOUT</span>
              <h2>觅影 Miyin</h2>
              <p>一个把豆瓣影视元数据、网盘资源检索和本地缓存串起来的小站。</p>
            </div>
          </div>

          <div className="about-grid">
            <div className="settings-card">
              <h3>已经具备</h3>
              <ul className="feature-list">
                <li><CheckCircle2 size={15} />豆瓣正在热映、热门剧集、Top250 等榜单同步</li>
                <li><CheckCircle2 size={15} />按片名搜索豆瓣条目，详情页直接检索网盘</li>
                <li><CheckCircle2 size={15} />PanSou 渠道，只检索夸克网盘</li>
                <li><CheckCircle2 size={15} />夸克分享链接有效性检测</li>
                <li><CheckCircle2 size={15} />资源本地缓存、定时刷新与失效巡检</li>
                <li>
                  <CheckCircle2 size={15} />
                  {webMode
                    ? '浏览器扫码转存 + 夸克 TV 压缩画质播放'
                    : '夸克文件解析 + 本机代理直链播放'}
                </li>
                <li><CheckCircle2 size={15} />IINA / VLC / PotPlayer / MPV 外部播放器</li>
              </ul>
            </div>
            <div className="settings-card">
              <h3>数据与合规</h3>
              <p className="about-text">
                影视元数据来自豆瓣公开页面接口，网盘链接来自用户配置的搜索渠道。本站不存储、不转存任何视频文件，
                只做搜索结果聚合与链接可用性检测。请尊重版权，仅将资源用于个人学习与交流。
              </p>
              <p className="about-text">
                {webMode
                  ? '网页版不保存任何夸克账号凭证：扫码登录的 token 只存在你自己的浏览器 localStorage，转存与播放都直接连夸克。'
                  : '夸克 Cookie 仅保存在本机数据库。'}
                对外部署时请加反向代理认证，并遵守所在地区法律法规。
              </p>
              <div className="about-links">
                <a href="https://github.com/fish2018/pansou" target="_blank" rel="noreferrer">
                  <ExternalLink size={14} /> PanSou 项目
                </a>
                <a href="https://movie.douban.com/" target="_blank" rel="noreferrer">
                  <ExternalLink size={14} /> 豆瓣电影
                </a>
              </div>
            </div>
            <div className="settings-card">
              <h3>运行信息</h3>
              <dl className="kv-list">
                <div><dt>版本</dt><dd>0.1.0</dd></div>
                <div><dt>数据目录</dt><dd>{settings.data?.config.dataDir || '—'}</dd></div>
                <div><dt>服务端口</dt><dd>{settings.data?.config.port || 8787}</dd></div>
                <div><dt>PanSou 默认地址</dt><dd>{settings.data?.config.pansouBaseUrl || '—'}</dd></div>
                <div><dt>影视条目</dt><dd>{overview.data?.stats.subjects || 0}</dd></div>
                <div><dt>缓存资源</dt><dd>{overview.data?.stats.resources || 0}</dd></div>
              </dl>
            </div>
          </div>
        </section>
      ) : null}

      <QuarkLoginModal
        open={quarkLoginOpen}
        initialTab={account.pc ? 'tv' : 'pc'}
        onClose={() => setQuarkLoginOpen(false)}
      />

      {adding ? (
        <ChannelModal
          presets={channelsApi.data?.presets || []}
          onClose={() => setAdding(false)}
          onSaved={reloadAll}
        />
      ) : null}
      {editing ? (
        <ChannelModal
          channel={editing}
          presets={channelsApi.data?.presets || []}
          onClose={() => setEditing(null)}
          onSaved={reloadAll}
        />
      ) : null}
    </div>
  );
}

function StatCard({ label, value, icon }: { label: string; value: number | string; icon: React.ReactNode }) {
  return (
    <div className="stat-card">
      <span className="stat-card-icon">{icon}</span>
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

function JobCard({
  title,
  description,
  running,
  onRun,
  icon,
}: {
  title: string;
  description: string;
  running: boolean;
  onRun: () => void;
  icon: React.ReactNode;
}) {
  return (
    <div className="job-card">
      <span className="job-card-icon">{icon}</span>
      <div>
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onRun} disabled={running}>
        {running ? <Loader2 size={15} className="spin" /> : <Play size={15} />}
        {running ? '执行中…' : '立即执行'}
      </button>
    </div>
  );
}

function JobRow({ job }: { job: Job }) {
  const elapsed = job.finishedAt ? job.finishedAt - job.startedAt : Math.floor(Date.now() / 1000) - job.startedAt;
  return (
    <div className="job-row">
      <span className="job-name">
        {job.name === 'collections' ? '刷新榜单' : job.name === 'hot-resources' ? '热门资源' : job.name === 'coverage' ? '榜单覆盖' : job.name === 'cache-refresh' ? '缓存资源刷新' : job.name === 'history-resources' ? '播放记录资源' : job.name === 'validate' ? '链接巡检' : job.name === 'speed-probe' ? '速度探针' : job.name}
      </span>
      <span className={`job-status ${job.status}`}>
        {job.status === 'ok' ? <CheckCircle2 size={13} /> : job.status === 'error' ? <XCircle size={13} /> : <Loader2 size={13} className="spin" />}
        {job.status === 'ok' ? '成功' : job.status === 'error' ? '失败' : '运行中'}
      </span>
      <span>{formatDate(job.startedAt)}</span>
      <span>{elapsed}s</span>
      <span className="job-message" title={job.message}>{job.message || '—'}</span>
    </div>
  );
}
