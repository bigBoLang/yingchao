import { Link } from 'react-router-dom';
import { Download, FolderOpen, HardDrive, Play } from 'lucide-react';
import { api } from '../api';
import { useToast } from './Toast';
import type { Subject } from '../types';
import { PosterImage } from './PosterImage';
import { Rating } from './Rating';
import { typeLabel } from '../lib/format';

export function MediaCard({ subject, eager = false }: { subject: Subject; eager?: boolean }) {
  const toast = useToast();

  const exportMovie = async (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    toast.push('正在导入最佳资源…', 'info');
    try {
      const result = await api<{ ok?: boolean; path?: string; error?: string }>('/api/strm/export-best', {
        method: 'POST',
        body: JSON.stringify({ subjectId: subject.id }),
      });
      if (result.error) throw new Error(result.error);
      toast.push(`已导入：${result.path || ''}${(result as any).embyRefreshed ? '，Emby 已刷新' : ''}`, 'success');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '导入失败', 'error');
    }
  };

  const exportSeries = async (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    toast.push('正在导入整部剧集…', 'info');
    try {
      const result = await api<{ ok?: boolean; count?: number; error?: string }>('/api/strm/export-series', {
        method: 'POST',
        body: JSON.stringify({ subjectId: subject.id, title: subject.title }),
      });
      if (result.error) throw new Error(result.error);
      toast.push(`已导入 ${result.count || 0} 集到媒体库${(result as any).embyRefreshed ? '，Emby 已刷新' : ''}`, 'success');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '导入失败', 'error');
    }
  };

  return (
    <Link to={`/subject/${subject.id}?type=${subject.type}`} className="media-card">
      <div className="media-card-poster">
        <PosterImage src={subject.poster} alt={subject.title} eager={eager} />
        <div className="media-card-shade" />
        {subject.rating > 0 ? (
          <span className="media-card-rating">{subject.rating.toFixed(1)}</span>
        ) : null}
        {subject.resourceCount ? (
          <span className="media-card-resources" title={`已缓存 ${subject.resourceCount} 条资源`}>
            <HardDrive size={12} />
            {subject.resourceCount}
          </span>
        ) : null}
        <div className="media-card-hover">
          <span className="media-card-play">
            <Play size={18} fill="currentColor" />
          </span>
          <span>查看资源</span>
        </div>
        <div className="media-card-quick-actions">
          {subject.type === 'tv' ? (
            <button
              type="button"
              className="media-quick-btn"
              title="整部导入媒体库"
              tabIndex={-1}
              onClick={exportSeries}
            >
              <Download size={14} />
              整部导入
            </button>
          ) : null}
          <button
            type="button"
            className="media-quick-btn"
            title="导入最佳资源"
            tabIndex={-1}
            onClick={subject.type === 'tv' ? undefined : exportMovie}
          >
            <FolderOpen size={14} />
            {subject.type === 'tv' ? '导入' : '导入最佳资源'}
          </button>
        </div>
      </div>
      <div className="media-card-body">
        <h3 title={subject.title}>{subject.title}</h3>
        <p>
          {subject.year || '年份未知'}
          <span className="dot">·</span>
          {subject.genres?.[0] || typeLabel(subject.type)}
        </p>
        {subject.rating > 0 ? <Rating value={subject.rating} size="small" /> : null}
      </div>
    </Link>
  );
}
