import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Cloud,
  Copy,
  ExternalLink,
  FolderOpen,
  Loader2,
  LockKeyhole,
  MonitorPlay,
  Play,
  QrCode,
  Smartphone,
  Terminal,
} from 'lucide-react';
import type { QuarkFile, Resource } from '../types';
import { api, copyText } from '../api';
import { Modal } from './Modal';
import { useToast } from './Toast';
import { VideoPlayer } from './VideoPlayer';
import { QuarkLoginModal } from './QuarkLoginModal';
import { formatBytes } from '../lib/format';
import {
  QUARK_QUALITIES,
  QuarkAuthError,
  ensurePlayable,
  getQuarkAccount,
  subscribeQuarkAccount,
  type PlayResult,
  type QuarkQuality,
} from '../lib/quark-client';

function detectPlatform() {
  if (typeof navigator === 'undefined') {
    return { ios: false, mac: false, win: false, android: false };
  }
  const ua = navigator.userAgent;
  return {
    ios:
      /iPad|iPhone|iPod/.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
    android: /Android/.test(ua),
    mac: /Macintosh/.test(ua),
    win: /Windows/.test(ua),
  };
}

const PLAYER_DOWNLOADS: Record<string, { name: string; url: string; desc: string }> = {
  iina: { name: 'IINA', url: 'https://iina.io/', desc: 'macOS 现代播放器，支持 MKV/H.265/4K' },
  vlc: { name: 'VLC', url: 'https://www.videolan.org/vlc/', desc: '跨平台开源播放器，格式支持全' },
  potplayer: { name: 'PotPlayer', url: 'https://potplayer.daum.net/', desc: 'Windows 强大播放器，硬解性能好' },
  mpv: { name: 'MPV', url: 'https://mpv.io/installation/', desc: '极简命令行播放器，需配合脚本' },
  infuse: { name: 'Infuse', url: 'https://firecore.com/infuse', desc: 'iOS/macOS 顶级播放器，云同步元数据' },
  nplayer: { name: 'nPlayer', url: 'https://nplayer.tv/', desc: 'iOS 付费播放器，格式支持极全' },
  mxplayer: { name: 'MX Player', url: 'https://mxplayer.in/', desc: 'Android 老牌硬解播放器，支持 DTS/AC3' },
  vlcAndroid: { name: 'VLC for Android', url: 'https://www.videolan.org/vlc/download-android.html', desc: 'Android 版 VLC，开源免费' },
  kmplayer: { name: 'KMPlayer', url: 'https://kmplayer.com/', desc: 'Android 多格式播放器，支持云播' },
};

type PlayerKey = keyof typeof PLAYER_DOWNLOADS;

const DEFAULT_PLAYER_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'browser', label: '浏览器（页面内播放）' },
  { value: 'iina', label: 'IINA（macOS）' },
  { value: 'vlc', label: 'VLC' },
  { value: 'potplayer', label: 'PotPlayer（Windows）' },
  { value: 'infuse', label: 'Infuse（iOS/macOS）' },
  { value: 'vlcIos', label: 'VLC iOS' },
  { value: 'nplayer', label: 'nPlayer（iOS）' },
  { value: 'mxplayer', label: 'MX Player（Android）' },
  { value: 'vlcAndroid', label: 'VLC Android' },
  { value: 'kmplayer', label: 'KMPlayer（Android）' },
  { value: 'mpv', label: 'MPV（复制命令）' },
];

function isExternalPlayer(value: string): value is PlayerKey {
  return value !== 'browser' && value in PLAYER_DOWNLOADS;
}

// 电影默认打开体积最大的文件；剧集包保持自然顺序，从第一集开始。
function defaultFileIndex(files: QuarkFile[]): number {
  if (!files.length) return 0;
  const episodeLike = files.filter((file) =>
    /(?:^|[^a-z0-9])(?:s\d{1,2}e\d{1,3}|e\d{1,3}|ep\d{1,3}|第\s*\d+\s*[集话話]|\d{1,4}\s*集)/i.test(
      file.name,
    ),
  ).length;
  if (episodeLike >= 2) return 0;
  let best = 0;
  files.forEach((file, index) => {
    if ((file.size || 0) > (files[best].size || 0)) best = index;
  });
  return best;
}

function tryOpenProtocol(url: string, fallbackUrl: string, playerKey: PlayerKey): void {
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  const timer = window.setTimeout(() => {
    if (confirm(`${PLAYER_DOWNLOADS[playerKey].name} 似乎未安装或未响应，是否前往下载页面？`)) {
      window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
    }
  }, 1500);
  const onBlur = () => {
    window.clearTimeout(timer);
    window.removeEventListener('blur', onBlur);
  };
  window.addEventListener('blur', onBlur, { once: true });
}

export function PlayerModal({
  resource,
  files,
  subject,
  onClose,
}: {
  resource: Resource;
  files: QuarkFile[];
  subject?: { id: string; title: string; poster: string };
  onClose: () => void;
}) {
  const toast = useToast();
  const [selected, setSelected] = useState(() => defaultFileIndex(files));
  const [quality, setQuality] = useState<QuarkQuality>('high');
  const [result, setResult] = useState<PlayResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [needLogin, setNeedLogin] = useState<'pc' | 'tv' | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [loginTab, setLoginTab] = useState<'pc' | 'tv'>('pc');
  const [account, setAccount] = useState(getQuarkAccount);
  const [copied, setCopied] = useState(false);
  const [player, setPlayer] = useState({
    iina: true,
    vlc: true,
    potplayer: false,
    mpv: true,
    infuse: true,
    vlcIos: true,
    nplayer: true,
    mxplayer: true,
    vlcAndroid: true,
    kmplayer: true,
    defaultExternal: 'browser',
  });
  const platform = useMemo(() => detectPlatform(), []);
  const [forceBrowser, setForceBrowser] = useState(false);

  useEffect(() => subscribeQuarkAccount(() => setAccount(getQuarkAccount())), []);

  const saveHistory = useCallback(
    (position?: number, duration?: number) => {
      const subjectId = subject?.id || resource.subjectId;
      if (!subjectId) return;
      void api('/api/history', {
        method: 'POST',
        body: JSON.stringify({
          subjectId,
          title: subject?.title || resource.title,
          poster: subject?.poster || '',
          resourceId: resource.id,
          resourceTitle: resource.title,
          position,
          duration,
        }),
      }).catch(() => {
        // 记录失败不影响播放
      });
    },
    [subject?.id, subject?.title, subject?.poster, resource.subjectId, resource.id, resource.title],
  );

  useEffect(() => {
    if (result?.url) saveHistory();
  }, [result?.url, saveHistory]);

  useEffect(() => {
    api<{ player: typeof player }>('/api/config')
      .then((data) => setPlayer((current) => ({ ...current, ...data.player })))
      .catch(() => {
        // 配置读取失败时使用默认播放器列表
      });
  }, []);

  const file = files[selected];
  const shareUrl = resource.url;
  const isMobile = resource.cloudType === 'mobile';
  const { ios, android, mac, win } = platform;

  // 浏览器直连夸克：先自动转存，再拿 TV 压缩流或原文件直链。
  useEffect(() => {
    if (!file) {
      setResult(null);
      setError('');
      setNeedLogin(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    setNeedLogin(null);
    setResult(null);
    ensurePlayable(resource, file, quality)
      .then((next) => {
        if (cancelled) return;
        setResult(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof QuarkAuthError) {
          setNeedLogin(err.kind);
          setError(err.message);
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file?.fid, resource.id, quality, account.pc?.accessToken, account.tv?.accessToken]);

  const playUrl = result?.url || '';
  const playFormat: 'hls' | 'video' = /\.m3u8(\?|$)/i.test(playUrl) ? 'hls' : 'video';
  const lineUrl = playUrl;

  const protocols = useMemo<Record<PlayerKey, string>>(
    () => ({
      iina: lineUrl ? `iina://weblink?url=${encodeURIComponent(lineUrl)}` : '',
      vlc: lineUrl
        ? ios || android
          ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(lineUrl)}`
          : `vlc://${lineUrl}`
        : '',
      potplayer: lineUrl ? `potplayer://${lineUrl}` : '',
      infuse: lineUrl ? `infuse://x-callback-url/play?url=${encodeURIComponent(lineUrl)}` : '',
      vlcIos: lineUrl ? `vlc-x-callback://x-callback-url/stream?url=${encodeURIComponent(lineUrl)}` : '',
      nplayer: lineUrl
        ? lineUrl.replace(/^https?:/, 'nplayer-https:').replace(/^http:/, 'nplayer-http:')
        : '',
      mxplayer: lineUrl
        ? `intent:${encodeURIComponent(lineUrl)}#Intent;package=com.mxtech.videoplayer.ad;scheme=https;end`
        : '',
      vlcAndroid: lineUrl
        ? `intent:${encodeURIComponent(lineUrl)}#Intent;package=org.videolan.vlc;scheme=https;end`
        : '',
      kmplayer: lineUrl
        ? `intent:${encodeURIComponent(lineUrl)}#Intent;package=com.kmplayer;scheme=https;end`
        : '',
    }),
    [lineUrl, ios, android],
  );

  const copy = async (value: string, message = '已复制') => {
    try {
      await copyText(value);
      setCopied(true);
      toast.push(message, 'success');
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.push('复制失败，请手动选择文本', 'error');
    }
  };

  const handlePlayerClick = useCallback((playerKey: PlayerKey, protocolUrl: string) => {
    if (!protocolUrl) return;
    const download = PLAYER_DOWNLOADS[playerKey];
    tryOpenProtocol(protocolUrl, download.url, playerKey);
  }, []);

  const mpvCommand = playUrl
    ? `mpv --cache=yes --demuxer-max-bytes=512MiB --demuxer-readahead-secs=60 --hwdec=auto-safe "${playUrl}"`
    : '';
  const defaultPlayer = player.defaultExternal || 'browser';
  const autoExternal = isExternalPlayer(defaultPlayer) && !forceBrowser;

  useEffect(() => {
    setForceBrowser(false);
  }, [file?.fid]);

  const autoOpenedUrl = useRef('');
  useEffect(() => {
    if (!lineUrl) return;
    if (!isExternalPlayer(defaultPlayer)) return;
    if (autoOpenedUrl.current === lineUrl) return;
    autoOpenedUrl.current = lineUrl;

    if (defaultPlayer === 'mpv') {
      void copy(mpvCommand || `mpv "${playUrl}"`, '已复制 MPV 命令');
      return;
    }
    const protocol = protocols[defaultPlayer];
    if (protocol) handlePlayerClick(defaultPlayer, protocol);
  }, [lineUrl, defaultPlayer, protocols, handlePlayerClick, mpvCommand, playUrl]);

  const saveDefaultPlayer = async (value: string) => {
    const next = { ...player, defaultExternal: value };
    setPlayer(next);
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ player: next }),
      });
      toast.push(
        isExternalPlayer(value)
          ? `以后点击播放将直接用 ${PLAYER_DOWNLOADS[value].name} 打开`
          : '以后点击播放将在页面内播放',
        'success',
      );
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '保存默认播放器失败', 'error');
    }
  };

  const pcLogged = Boolean(account.pc);
  const tvLogged = Boolean(account.tv);

  return (
    <>
      <Modal
        title={file?.name || '播放资源'}
        subtitle={resource.title || resource.cloudType}
        onClose={onClose}
        wide
        footer={
          <div className="player-footer">
            <span>
              <Cloud size={14} />
              播放流直接来自夸克 CDN，不经过觅影服务端
            </span>
            {resource.password ? (
              <span className="password-chip">提取码 {resource.password}</span>
            ) : null}
          </div>
        }
      >
        <div className="player-layout">
          <div className="player-main">
            <div className="player-lines">
              <span className="line-group">画质</span>
              {QUARK_QUALITIES.map((item) => (
                <button
                  type="button"
                  key={item.value}
                  className={`chip ${quality === item.value ? 'active' : ''}`}
                  onClick={() => setQuality(item.value)}
                  disabled={loading}
                >
                  {item.label}
                </button>
              ))}
              {result ? (
                <span className="line-hint player-source-hint">
                  {result.via === 'tv' ? `TV 压缩流 · ${result.resolution}` : `原文件 · ${result.resolution}`}
                </span>
              ) : null}
              {pcLogged && !tvLogged ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm player-tv-login"
                  onClick={() => {
                    setLoginTab('tv');
                    setLoginOpen(true);
                  }}
                >
                  <QrCode size={14} />
                  登录 TV 压缩画质
                </button>
              ) : null}
            </div>

            {result?.warning ? (
              <div className="player-warning">
                <AlertCircle size={15} />
                {result.warning}
              </div>
            ) : null}

            {playUrl && autoExternal ? (
              <div className="player-placeholder">
                <ExternalLink size={34} />
                <p>
                  {defaultPlayer === 'mpv'
                    ? '已复制 MPV 命令'
                    : `已用 ${PLAYER_DOWNLOADS[defaultPlayer as PlayerKey].name} 打开`}
                </p>
                <span>
                  {defaultPlayer === 'mpv'
                    ? '把命令粘贴到终端即可播放；想留在页面内播放可以点下面的按钮。'
                    : '外部播放器会接管播放，页面内不再重复拉流；想留在页面内可以点下面的按钮。'}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setForceBrowser(true)}
                >
                  <MonitorPlay size={15} />
                  改用浏览器播放
                </button>
              </div>
            ) : playUrl ? (
              <VideoPlayer
                key={playUrl}
                src={playUrl}
                format={playFormat}
                onProgress={(position, duration) => saveHistory(position, duration)}
              />
            ) : (
              <div className="player-placeholder">
                {loading ? (
                  <Loader2 size={34} className="spin" />
                ) : needLogin === 'pc' ? (
                  <LockKeyhole size={34} />
                ) : (
                  <MonitorPlay size={34} />
                )}
                <p>
                  {loading
                    ? '正在转存并解析播放地址…'
                    : needLogin === 'pc'
                      ? '请先登录夸克网盘'
                      : error
                        ? '暂时无法播放'
                        : '没有拿到可播放地址'}
                </p>
                <span>
                  {loading
                    ? '首次播放会把文件转存到你的夸克网盘，通常需要几秒；之后会直接复用。'
                    : needLogin === 'pc'
                      ? '登录只保存在本机浏览器，转存和播放都在你的账号里完成。'
                      : error || '可以复制分享链接，到夸克 App 或网页中打开。'}
                </span>
                {needLogin ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      setLoginTab(needLogin === 'tv' ? 'tv' : 'pc');
                      setLoginOpen(true);
                    }}
                  >
                    <QrCode size={15} />
                    扫码登录夸克
                  </button>
                ) : null}
              </div>
            )}

            <div className="player-actions">
              {lineUrl ? (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => copy(lineUrl, '播放地址已复制')}
                  >
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                    复制直链
                  </button>
                  {!ios && !android ? (
                    <>
                      {mac && player.iina ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('iina', protocols.iina)}
                          title="macOS 推荐：IINA"
                        >
                          <ExternalLink size={15} />
                          IINA
                        </button>
                      ) : null}
                      {win && player.potplayer ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('potplayer', protocols.potplayer)}
                          title="Windows 推荐：PotPlayer"
                        >
                          <ExternalLink size={15} />
                          PotPlayer
                        </button>
                      ) : null}
                      {player.vlc ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('vlc', protocols.vlc)}
                          title="跨平台：VLC"
                        >
                          <ExternalLink size={15} />
                          VLC
                        </button>
                      ) : null}
                      {player.mpv ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => copy(mpvCommand || `mpv "${playUrl}"`, '已复制 MPV 命令')}
                        >
                          <Terminal size={15} />
                          MPV 命令
                        </button>
                      ) : null}
                    </>
                  ) : android ? (
                    <>
                      {player.mxplayer ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('mxplayer', protocols.mxplayer)}
                        >
                          <Smartphone size={15} />
                          MX Player
                        </button>
                      ) : null}
                      {player.vlcAndroid ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('vlcAndroid', protocols.vlcAndroid)}
                        >
                          <Smartphone size={15} />
                          VLC
                        </button>
                      ) : null}
                      {player.kmplayer ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('kmplayer', protocols.kmplayer)}
                        >
                          <Smartphone size={15} />
                          KMPlayer
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {player.infuse ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('infuse', protocols.infuse)}
                        >
                          <Smartphone size={15} />
                          Infuse
                        </button>
                      ) : null}
                      {player.vlcIos ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('vlc', protocols.vlcIos)}
                        >
                          <Smartphone size={15} />
                          VLC
                        </button>
                      ) : null}
                      {player.nplayer ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => handlePlayerClick('nplayer', protocols.nplayer)}
                        >
                          <Smartphone size={15} />
                          nPlayer
                        </button>
                      ) : null}
                    </>
                  )}
                </>
              ) : null}
              <a className="btn btn-ghost btn-sm" href={shareUrl} target="_blank" rel="noreferrer">
                <FolderOpen size={15} />
                打开原分享
              </a>
              {lineUrl ? (
                <label
                  className="player-default-pick"
                  title="选定后，以后点击播放会直接用这个播放器打开"
                >
                  <span>默认播放器</span>
                  <select
                    value={defaultPlayer}
                    onChange={(event) => void saveDefaultPlayer(event.target.value)}
                  >
                    {DEFAULT_PLAYER_OPTIONS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            <p className="player-tip">
              {isMobile
                ? '移动云盘资源请复制链接到对应 App 打开；网页版目前只支持夸克站内直连播放。'
                : pcLogged
                  ? '首次播放会自动把文件转存到你的夸克网盘，之后直接复用。想得到更快的压缩画质，可以登录夸克 TV。'
                  : '网页版需要先扫码登录夸克网盘（仅保存于本机浏览器），才能把资源转存到你自己账号下并播放。'}
              {ios
                ? ' iOS 首次点击会弹系统「打开 VLC/Infuse？」询问，允许后再点一次即可播放 MKV/H.265。'
                : android
                  ? ' Android 首次点击会弹系统「打开 MX Player/VLC？」询问，允许后再点一次即可播放 MKV/H.265。'
                  : ' 浏览器无法播放 MKV / H.265 时，请改用 IINA 或 VLC。'}
            </p>
          </div>

          <aside className="player-files">
            <div className="player-files-head">
              <h3>文件列表</h3>
              <span>{files.length} 个</span>
            </div>
            <div className="player-file-list">
              {files.map((entry, index) => (
                <button
                  type="button"
                  key={`${entry.fid}-${entry.name}`}
                  className={`player-file ${index === selected ? 'active' : ''}`}
                  onClick={() => setSelected(index)}
                >
                  <span className="player-file-icon">
                    <Play size={14} />
                  </span>
                  <span className="player-file-name">{entry.name}</span>
                  <span className="player-file-size">
                    {entry.sizeLabel || formatBytes(entry.size) || '播放'}
                  </span>
                </button>
              ))}
            </div>
          </aside>
        </div>
      </Modal>

      <QuarkLoginModal
        open={loginOpen}
        initialTab={loginTab}
        onClose={() => setLoginOpen(false)}
      />
    </>
  );
}
