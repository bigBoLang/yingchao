export type MediaType = 'movie' | 'tv';

export type CloudType =
  | 'quark'
  | 'baidu'
  | 'aliyun'
  | 'uc'
  | 'xunlei'
  | '123'
  | '115'
  | 'tianyi'
  | 'mobile'
  | 'pikpak'
  | 'guangya'
  | 'magnet'
  | 'ed2k'
  | 'other';

export interface Subject {
  id: string;
  type: MediaType;
  title: string;
  originalTitle: string;
  year: string;
  poster: string;
  rating: number;
  ratingCount: number;
  genres: string[];
  countries: string[];
  directors: string[];
  actors: string[];
  aka: string[];
  intro: string;
  episodes: number;
  episodesInfo: string;
  duration: string;
  pubdate: string[];
  rank?: number | null;
  views?: number;
  heat?: number;
  detailFetchedAt?: number;
  resourceCount?: number;
}

export interface CollectionItem extends Subject {
  cardSubtitle?: string;
  description?: string;
}

export interface CollectionSection {
  key: string;
  title: string;
  subtitle?: string;
  type: MediaType;
  items: Subject[];
}

export type ChannelType =
  | 'pansou'
  | 'zhuyun'
  | 'http'
  | 'quarkpanso'
  | 'yunso'
  | 'panws';

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  baseUrl: string;
  enabled: boolean;
  priority: number;
  config: Record<string, unknown>;
  lastOkAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SearchQuery {
  title: string;
  year?: string;
  type?: MediaType | '';
  subjectId?: string;
  cloudType?: CloudType | 'all';
  maxResults?: number;
}

export interface NormalizedLink {
  title: string;
  url: string;
  password: string;
  cloudType: CloudType;
  note: string;
  datetime: string;
  channelId: string;
  channelName: string;
  raw?: unknown;
}

export interface Resource {
  id: string;
  urlKey: string;
  url: string;
  password: string;
  title: string;
  subjectId: string | null;
  query: string;
  mediaType: string;
  year: string;
  channelId: string;
  channelName: string;
  cloudType: CloudType;
  note: string;
  datetime: string;
  status: 'valid' | 'invalid' | 'locked' | 'unknown';
  statusCode: string;
  statusMessage: string;
  checkedAt: number;
  firstSeenAt: number;
  lastSeenAt: number;
  failCount: number;
  matchScore: number;
  /** 最近一次解析出的文件列表（JSON 字符串），供排序/展示用 */
  directJson: string;
  /** 上次解析成功时间戳 */
  directAt: number;
}

export interface ChannelSearchResult {
  channel: Channel;
  links: NormalizedLink[];
  error?: string;
  ms: number;
  linkCount: number;
}

export interface SearchResponse {
  query: string;
  resources: Resource[];
  channels: ChannelSearchResult[];
  /** 按网盘类型 + 渠道统计的有效资源数（只含 valid）。 */
  channelStats: ResourceChannelStat[];
  cached: boolean;
  searchedAt: number;
  /** 本次结果偏少，备用源正在后台补充；刷新后可见。 */
  enriching?: boolean;
  /** 本次结果偏少，正在用原名/别名等关键词后台补充。 */
  expanding?: boolean;
}

export interface ResourceChannelStat {
  cloudType: CloudType;
  channelId: string;
  channelName: string;
  count: number;
}

export interface PlayHistoryItem {
  id: number;
  subjectId: string;
  title: string;
  poster: string;
  resourceId: string;
  resourceTitle: string;
  /** 已播放秒数 */
  position: number;
  /** 视频总时长，未知为 0 */
  duration: number;
  completed: boolean;
  /** 上次播放所用资源当前的可用状态，资源已被清理时为空 */
  resourceStatus: string;
  resourceCheckedAt: number;
  updatedAt: number;
}

export interface QuarkFile {
  fid: string;
  name: string;
  size: number;
  isDir: boolean;
  path: string;
  directUrl?: string;
  proxyUrl?: string;
}

/** 一次速度采样：真实播放实测（play）或定时探针（probe）。 */
export interface SpeedSample {
  id: number;
  source: 'play' | 'probe';
  subjectId: string;
  title: string;
  fileName: string;
  line: string;
  host: string;
  /** 字节/秒 */
  avgSpeed: number;
  peakSpeed: number;
  bytes: number;
  seconds: number;
  createdAt: number;
}

export interface SpeedDaySummary {
  date: string;
  avgPlay: number;
  peakPlay: number;
  avgProbe: number;
  peakProbe: number;
  playCount: number;
  probeCount: number;
}

export interface QuarkResolveResult {
  shareId: string;
  files: QuarkFile[];
  message?: string;
}
