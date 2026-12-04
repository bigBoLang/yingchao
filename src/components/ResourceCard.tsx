import { useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Database,
  ExternalLink,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import type { QuarkFile, Resource, ResolveResponse, Subject } from '../types';
import { api, copyText } from '../api';
import { useToast } from './Toast';
import {
  CLOUD_COLORS,
  CLOUD_LABELS,
  STATUS_META,
  relativeTime,
} from '../lib/format';

const DIRECT_VIDEO = /^https?:\/\/.+\.(mp4|mkv|mov|m4v|webm|ts|flv|avi|m3u8)(\?|$)/i;
// 分享里常见的 .zip/.exe/.txt 都不是视频，不能拿去喂播放器
const VIDEO_NAME = /\.(mp4|mkv|avi|mov|m4v|ts|m2ts|webm|flv|wmv|rmvb|rm|iso)$/i;

// 从标题里提取画质/编码信息，不用额外请求
const QUALITY_RULES: Array<{ label: string; test: RegExp }> = [
  { label: '枪版/TC', test: /(?:枪版|抢鲜|抢先版|盗摄|盗录|影版|影院版|TS版|TC版|CAMRip|HD-?CAM|HD-?TS|TELESYNC|TELECINE|(?:^|[^A-Za-z])(?:CAM|TS|TC)(?:[^A-Za-z]|$))/i },
  { label: '4K', test: /(^|[^0-9])(2160p|4k|uhd)([^0-9]|$)/i },
  { label: '1080p', test: /1080p/i },
  { label: '720p', test: /720p/i },
  { label: 'HDR10', test: /hdr10/i },
  { label: '杜比视界', test: /(dovi|dolby.?vision|杜比视界)/i },
  { label: 'HDR', test: /(?<!10)hdr/i },
  { label: 'H.265', test: /(h\.?265|hevc|x265)/i },
  { label: 'H.264', test: /(h\.?264|avc|x264)/i },
  { label: '杜比全景声', test: /(atmos|杜比全景)/i },
  { label: 'DTS-HD', test: /dts-?hd/i },
  { label: 'REMUX', test: /remux/i },
  { label: 'WEB-DL', test: /web-?dl/i },
  { label: '蓝光', test: /(bluray|blu-ray|蓝光|原盘)/i },
  { label: '60fps', test: /60fps/i },
];

export function ResourceCard({
  resource,
  subject,
  onResolved,
  onChecked,
}: {
  resource: Resource;
  subject?: Subject;
  onResolved: (resource: Resource, files: QuarkFile[]) => void;
  onChecked: (resource: Resource) => void;
}) {
  const toast = useToast();
  const [resolving, setResolving] = useState(false);
  const [fileList, setFileList] = useState<QuarkFile[] | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [checking, setChecking] = useState(false);
  const status = STATUS_META[resource.status] || STATUS_META.unknown;
  const cloudLabel = CLOUD_LABELS[resource.cloudType] || resource.cloudType;
  const cloudColor = CLOUD_COLORS[resource.cloudType] || CLOUD_COLORS.other;
  const isQuark = resource.cloudType === 'quark';
  const isMobile = resource.cloudType === 'mobile';
  // 网页版只有夸克能在浏览器里转存 + 播放；移动云盘等保留检索，播放请到对应 App。
  const isPlayableShare = isQuark;
  const isDirectVideo = DIRECT_VIDEO.test(resource.url);

  const copy = async () => {
    try {
      await copyText(resource.url);
      toast.push('链接已复制', 'success');
    } catch {
      toast.push('复制失败', 'error');
    }
  };

  const tags = (() => {
    const text = `${resource.title || ''} ${resource.note || ''}`;
    return QUALITY_RULES.filter((rule) => rule.test.test(text)).map((rule) => rule.label);
  })();

  const loadFiles = async () => {
    if (fileList) {
      setFileList(null);
      return;
    }
    setLoadingFiles(true);
    try {
      // 网页版只取分享元数据，文件列表里的 shareFidToken 供浏览器转存使用。
      const result = await api<ResolveResponse>(`/api/resources/${resource.id}/share`, {
        method: 'POST',
      });
      if (result.error) throw new Error(result.error);
      setFileList(result.files || []);
      if (!(result.files || []).length) {
        toast.push(result.message || '这个分享里没有视频文件', 'info');
      }
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '读取文件失败', 'error');
    } finally {
      setLoadingFiles(false);
    }
  };

  const resolve = async () => {
    if (isDirectVideo) {
      onResolved(resource, [
        {
          fid: 'direct',
          name: resource.title || '视频直链',
          size: 0,
          isDir: false,
          path: resource.url,
        },
      ]);
      return;
    }
    if (!isQuark) {
      toast.push('网页版只支持夸克站内播放，请复制链接到对应网盘 App 打开', 'info');
      return;
    }
    setResolving(true);
    try {
      const result = await api<ResolveResponse>(`/api/resources/${resource.id}/share`, {
        method: 'POST',
      });
      if (result.error) throw new Error(result.error);
      const videos = (result.files || []).filter((item) => !item.isDir && VIDEO_NAME.test(item.name));
      if (!videos.length) {
        toast.push(
          result.message || '这个分享里没有视频文件（可能只有压缩包或链接文件）',
          'info',
        );
        return;
      }
      onResolved(resource, videos);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '解析失败', 'error');
    } finally {
      setResolving(false);
    }
  };

  const check = async () => {
    setChecking(true);
    try {
      const result = await api<{ resource: Resource }>(`/api/resources/${resource.id}/check`, {
        method: 'POST',
      });
      onChecked(result.resource);
      toast.push(`检测完成：${STATUS_META[result.resource.status]?.label || '未知'}`, 'success');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '检测失败', 'error');
    } finally {
      setChecking(false);
    }
  };

  return (
    <article className="resource-card">
      <div className="resource-icon" style={{ color: cloudColor, borderColor: `${cloudColor}44` }}>
        <span style={{ background: `${cloudColor}1f` }}>{cloudLabel.slice(0, 1)}</span>
      </div>

      <div className="resource-content">
        <div className="resource-topline">
          <span className={`cloud-badge cloud-${resource.cloudType}`}>{cloudLabel}</span>
          {isMobile ? <span className="playable-badge direct">需到 App 播放</span> : null}
          {isQuark ? <span className="playable-badge login">扫码转存播放</span> : null}
          <span className="channel-badge">{resource.channelName || '未知渠道'}</span>
          <span className={`status-dot ${status.className}`} title={status.hint}>
            {resource.status === 'valid' ? <ShieldCheck size={12} /> : <span />}
            {status.label}
          </span>
          <span className="resource-time">检测于 {relativeTime(resource.checkedAt)}</span>
        </div>

        <h3 className="resource-title" title={resource.title}>
          {resource.title || resource.query || '未命名资源'}
        </h3>

        {tags.length ? (
          <div className="resource-tags">
            {tags.map((tag) => (
              <span key={tag} className="quality-chip">
                {tag}
              </span>
            ))}
          </div>
        ) : null}

        <div className="resource-meta">
          {resource.note ? <span className="resource-note">{resource.note}</span> : null}
          {resource.datetime ? <span>{resource.datetime}</span> : null}
          {resource.password ? <span className="password-chip">提取码 {resource.password}</span> : null}
          {resource.matchScore > 0 ? (
            <span className="match-chip">匹配度 {Math.round(resource.matchScore * 100)}%</span>
          ) : null}
        </div>

        <div className="resource-actions">
          {isPlayableShare ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={resolve} disabled={resolving}>
              {resolving ? <Loader2 size={15} className="spin" /> : <Play size={15} fill="currentColor" />}
              {resolving ? '解析中…' : '解析播放'}
            </button>
          ) : isDirectVideo ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={resolve} disabled={resolving}>
              {resolving ? <Loader2 size={15} className="spin" /> : <Play size={15} fill="currentColor" />}
              播放直链
            </button>
          ) : null}

          <a className="btn btn-ghost btn-sm" href={resource.url} target="_blank" rel="noreferrer">
            <ExternalLink size={15} />
            打开链接
          </a>
          {isPlayableShare ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadFiles()} disabled={loadingFiles}>
              {loadingFiles ? <Loader2 size={15} className="spin" /> : <Database size={15} />}
              {fileList ? '收起文件' : '查看文件'}
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost btn-sm" onClick={copy}>
            <Copy size={15} />
            复制
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={check} disabled={checking}>
            {checking ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            检测
          </button>
          {resource.status === 'invalid' ? (
            <span className="resource-warning">
              <TriangleAlert size={14} />
              链接可能已失效
            </span>
          ) : null}
          {resource.status === 'valid' ? (
            <span className="resource-ok">
              <CheckCircle2 size={14} />
              可用
            </span>
          ) : null}
        </div>

        {fileList ? (
          <div className="resource-files">
            {fileList.length === 0 ? (
              <span className="resource-note">这个分享里没有视频文件</span>
            ) : (
              fileList.map((item) => (
                <div key={item.fid || item.name} className="resource-file-row">
                  <span className="resource-file-name" title={item.name}>
                    {item.name}
                  </span>
                  <span className="resource-file-format">
                    {(item.name.split('.').pop() || '').toUpperCase()}
                  </span>
                  <span className="resource-file-size">
                    {(item as QuarkFile & { sizeLabel?: string }).sizeLabel || ''}
                  </span>
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>
    </article>
  );
}
