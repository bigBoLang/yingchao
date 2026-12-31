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

export interface Section {
  key: string;
  title: string;
  subtitle: string;
  type: MediaType;
  items: Subject[];
  /** 豆瓣榜单总数，用于卡片上的「共 N 部」。 */
  total?: number;
}

export interface HomeResponse {
  hero: Subject | null;
  sections: Section[];
  stats: Stats;
}

export type CollectionGroupKey = 'hot' | 'best' | 'genre' | 'list' | 'soon';

export interface CollectionGroup {
  key: CollectionGroupKey;
  title: string;
  subtitle: string;
}

export interface CollectionDef {
  title: string;
  subtitle: string;
  type: MediaType;
  count: number;
  group: CollectionGroupKey;
  ttlHours?: number;
}

export interface ChartsResponse {
  groups: Array<CollectionGroup & { sections: Section[] }>;
  defs: Record<string, CollectionDef>;
  homeSections: string[];
  maxHomeSections: number;
}

export interface CollectionsResponse {
  items: Array<{ key: string; count: number; updatedAt: number }>;
  groups: CollectionGroup[];
  defs: Record<string, CollectionDef>;
  homeSections: string[];
  maxHomeSections: number;
}

export interface Stats {
  subjects: number;
  movies: number;
  tvs: number;
  resources: number;
  validResources: number;
  invalidResources: number;
  channels: number;
  enabledChannels: number;
  searches: number;
  lastCollectionUpdate: number;
  lastJob: {
    name: string;
    status: string;
    message: string;
    startedAt: number;
    finishedAt: number | null;
  } | null;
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
  hasApiKey?: boolean;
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
  directJson: string;
  directAt: number;
}

export interface ChannelSearchResult {
  channel: Channel;
  links: unknown[];
  error?: string;
  ms: number;
  linkCount?: number;
}

export type PlaybackMode = 'direct' | 'login' | 'none';

export interface CloudCapability {
  cloudType: CloudType;
  label: string;
  mode: PlaybackMode;
  playable: boolean;
  requiresLogin: boolean;
  note: string;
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

export interface SubjectBundle {
  subject: Subject;
  resources: Resource[];
  searchState: {
    lastSearchedAt: number;
    channels: Array<{ channelId: string; searchedAt: number; ok: boolean; error: string }>;
  };
  ttlHours: number;
  channels: Array<{
    id: string;
    name: string;
    type: ChannelType;
    enabled: boolean;
    lastOkAt: number | null;
    lastError: string | null;
  }>;
  shouldSearch: boolean;
}

export interface SearchSuggestResponse {
  query: string;
  items: Subject[];
  warning?: string;
}

export interface SettingsResponse {
  /** 网页版：服务端只做检索，账号/转存/播放在浏览器完成。 */
  webClientMode?: boolean;
  quarkCookieSet: boolean;
  quarkCookiePreview: string;
  quarkTv: {
    loggedIn: boolean;
    enabled: boolean;
    linkMode: 'streaming' | 'download';
  };
  quarkNetMode: 'auto' | 'proxy' | 'direct';
  player: {
    iina: boolean;
    vlc: boolean;
    potplayer: boolean;
    mpv: boolean;
    infuse: boolean;
    vlcIos: boolean;
    nplayer: boolean;
    mxplayer: boolean;
    vlcAndroid: boolean;
    kmplayer: boolean;
    defaultExternal: string;
  };
  runtime: RuntimeSettings;
  homeSections?: string[];
  maxHomeSections?: number;
  config: {
    port: number;
    dataDir: string;
    pansouBaseUrl: string;
  };
}

export interface RuntimeSettings {
  searchCacheHours: number;
  validateHours: number;
  hotRefreshHours: number;
  hotRefreshLimit: number;
  cacheRefreshHours: number;
  cacheRefreshLimit: number;
  historyRefreshHours: number;
  speedProbeHours: number;
  schedulerEnabled: boolean;
}

export interface SpeedSample {
  id: number;
  source: 'play' | 'probe';
  subjectId: string;
  title: string;
  fileName: string;
  line: string;
  host: string;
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

export interface QuarkSpaceResponse {
  space: {
    total: number;
    used: number;
    free: number;
    ratio: number;
    totalText: string;
    usedText: string;
    freeText: string;
    percent: number;
  };
  threshold: number;
}

export interface Job {
  id: number;
  name: string;
  status: string;
  message: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface AdminOverview {
  stats: Stats;
  jobs: Job[];
  collections: Array<{ key: string; count: number; updatedAt: number }>;
  collectionDefs: Record<string, CollectionDef>;
  channels: Channel[];
  runtime: RuntimeSettings;
  quarkCookieSet: boolean;
  serverTime: number;
}

export interface PlayHistoryItem {
  id: number;
  subjectId: string;
  title: string;
  poster: string;
  resourceId: string;
  resourceTitle: string;
  position: number;
  duration: number;
  completed: boolean;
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
  /** 分享文件凭证，浏览器转存（saveas）时需要。 */
  shareFidToken?: string;
  directUrl?: string;
  proxyUrl?: string;
  sizeLabel?: string;
}

/** 网页版从 /api/resources/:id/share 拿到的只读分享元数据。 */
export interface ShareMeta {
  shareId: string;
  password: string;
  stoken: string;
  title: string;
  totalFiles: number;
  files: QuarkFile[];
}

export interface ResolveResponse {
  shareId: string;
  files: QuarkFile[];
  message?: string;
  error?: string;
}
