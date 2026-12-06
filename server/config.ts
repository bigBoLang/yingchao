import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import dotenv from 'dotenv';

dotenv.config({ override: true });

// 让服务端 fetch 遵循 HTTP(S)_PROXY / NO_PROXY。
// 某些公共搜索节点会按出口 IP 触发风控，配置本地代理后可以正常访问；
// NO_PROXY 里的本机地址（如 PanSou）仍然直连。
if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY) {
  setGlobalDispatcher(new EnvHttpProxyAgent());
}

const root = process.cwd();
const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(root, 'data');

fs.mkdirSync(dataDir, { recursive: true });

// 项目从「影巢」改名为「觅影」：旧数据文件/媒体目录继续沿用，避免丢播放记录。
function legacyFirst(nextPath: string, legacyPath: string): string {
  return !fs.existsSync(nextPath) && fs.existsSync(legacyPath) ? legacyPath : nextPath;
}

// 版本号统一从 package.json 读取，避免发版时多处手改
const pkg = JSON.parse(
  fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
) as { version?: string };

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const config = {
  port: num(process.env.PORT, 8787),
  host: process.env.HOST || '127.0.0.1',
  root,
  version: pkg.version || '0.0.0',
  dataDir,
  dbPath: process.env.DB_PATH
    ? path.resolve(process.env.DB_PATH)
    : legacyFirst(path.join(dataDir, 'miyin.db'), path.join(dataDir, 'yingchao.db')),
  pansouBaseUrl: (process.env.PANSOU_BASE_URL || 'http://localhost:8888').replace(/\/$/, ''),
  // 启动觅影时自动拉起本机 PanSou（仅当 PanSou 地址指向本机时生效）。
  pansouAutostart: process.env.PANSOU_AUTOSTART !== 'false',
  pansouBin: process.env.PANSOU_BIN || '',
  zhuyunBaseUrl: (process.env.ZHUYUN_BASE_URL || 'https://pan.zhuyunso.top').replace(/\/$/, ''),
  enableZhuyun: process.env.ENABLE_ZHUYUN !== 'false',
  l9BaseUrl: (process.env.L9_BASE_URL || 'https://pan.l9.lc').replace(/\/$/, ''),
  enableL9: process.env.ENABLE_L9 !== 'false',
  yunsoBaseUrl: (process.env.YUNSO_BASE_URL || 'https://www.yunso.net').replace(/\/$/, ''),
  enableYunso: process.env.ENABLE_YUNSO !== 'false',
  panwsBaseUrl: (process.env.PANWS_BASE_URL || 'https://panws.net').replace(/\/$/, ''),
  enablePanws: process.env.ENABLE_PANWS !== 'false',
  quarkpansoBaseUrl: (process.env.QUARKPANSO_BASE_URL || 'https://www.quarkpanso.com').replace(
    /\/$/,
    '',
  ),
  enableQuarkPanSo: process.env.ENABLE_QUARKPANSO !== 'false',
  quarkCookie: process.env.QUARK_COOKIE || '',
  // 网页版模式：服务端只做检索 + 分享元数据，夸克账号/转存/播放全部在浏览器完成。
  // 用 WEB_CLIENT=0 可恢复原来的「服务端 Cookie + 播放代理」模式。
  webClientMode: process.env.WEB_CLIENT !== '0',
  // TV 线路的客户端签名密钥。网页版浏览器需要直接调用 TV 接口，构建时会内联到前端；
  // 服务端只用它完成无状态的 token 换取转发。
  quarkTvSignKey: process.env.QUARK_TV_SIGN_KEY || '',
  searchCacheHours: num(process.env.SEARCH_CACHE_HOURS, 12),
  metadataCacheHours: num(process.env.METADATA_CACHE_HOURS, 24),
  collectionRefreshHours: num(process.env.COLLECTION_REFRESH_HOURS, 6),
  hotRefreshHours: num(process.env.HOT_REFRESH_HOURS, 6),
  validateHours: num(process.env.VALIDATE_HOURS, 3),
  hotRefreshLimit: num(process.env.HOT_REFRESH_LIMIT, 12),
  // 榜单覆盖：每轮为若干「还没有资源」的榜单条目补检索，避免列表大量空标签。
  coverageRefreshHours: num(process.env.COVERAGE_REFRESH_HOURS, 6),
  coverageRefreshLimit: num(process.env.COVERAGE_REFRESH_LIMIT, 24),
  // 缓存资源刷新：把已经有资源的作品按「最久没搜」轮换重搜，补充新链接/新画质。
  cacheRefreshHours: num(process.env.CACHE_REFRESH_HOURS, 6),
  cacheRefreshLimit: num(process.env.CACHE_REFRESH_LIMIT, 16),
  validateBatch: num(process.env.VALIDATE_BATCH, 60),
  schedulerEnabled: process.env.SCHEDULER_ENABLED !== 'false',
  appSecret: process.env.APP_SECRET || '',
  // 可选访问密码：同时配置用户名和密码才会启用 HTTP Basic 鉴权
  authUser: process.env.AUTH_USER || '',
  authPass: process.env.AUTH_PASS || '',
  // 允许自定义渠道/直链访问内网地址（默认关闭，避免被用来探测内网）
  allowPrivateHosts: process.env.ALLOW_PRIVATE_HOSTS === 'true',
  // 播放记录相关影片的资源缓存与巡检
  historyRefreshHours: Number(process.env.HISTORY_REFRESH_HOURS || 6),
  historyRefreshLimit: Number(process.env.HISTORY_REFRESH_LIMIT || 8),
  // 速度探针间隔（小时）：定期实测夸克 CDN 速度并落库，便于对比掉速。
  speedProbeHours: Number(process.env.SPEED_PROBE_HOURS || 1),
  // 夸克网盘占用达到阈值后，只清理《觅影播放缓存》目录里的旧文件
  quarkSpaceThreshold: Number(process.env.QUARK_SPACE_THRESHOLD || 0.7),
  quarkSpaceTarget: Number(process.env.QUARK_SPACE_TARGET || 0.6),
  nodeEnv: process.env.NODE_ENV || 'development',
  // 播放代理模式：'tunnel'=走 Cloudflare Tunnel 域名，'direct'=直连 IP
  playProxyMode: (process.env.PLAY_PROXY_MODE as 'tunnel' | 'direct') || 'tunnel',
  // 直连模式下的公网/IP 地址（不含协议和端口，如 192.168.1.100 或 miyin.example.com）
  publicIp: process.env.PUBLIC_IP || '',
  // 可选：显式指定播放地址前缀（含协议、端口、路径）。
  // 页面走 Cloudflare Tunnel、但视频需要绕过隧道直连时很有用，例如
  // https://emby.example.com:38456/yc
  playBaseUrl: (process.env.PLAY_BASE_URL || '').replace(/\/+$/, ''),
  // 从公网域名访问且客户端和服务器在同一家庭网络时，自动跳到局域网直连（播放不再绕 Cloudflare）
  autoLanRedirect: process.env.AUTO_LAN_REDIRECT !== 'false',
  // 有多块网卡时可手动指定局域网地址，不填则自动选择 en0 / 192.168.x
  lanIp: process.env.LAN_IP || '',
  // Emby 媒体库目录：导入 .strm 时写到这里
  strmDir:
    process.env.STRM_DIR ||
    legacyFirst(
      path.join(os.homedir(), 'Movies', 'Miyin'),
      path.join(os.homedir(), 'Movies', 'CineNest'),
    ),
  // Emby 服务地址 + token：导入后自动触发该媒体库刷新，让客户端（爆米花等）立刻可见
  embyUrl: process.env.EMBY_URL || '',
  embyToken: process.env.EMBY_TOKEN || '',
  embyLibraryName: process.env.EMBY_LIBRARY_NAME || '觅影',
  // Emby 默认用自签证书，Node 的 fetch 会直接拒绝；本地访问时默认放行（EMBY_INSECURE=0 可关闭）
  embyInsecure: process.env.EMBY_INSECURE !== '0',
  // 导入 .strm 时写入的对外地址（如 https://miyin.example.com）；不填则按浏览器访问地址推断
  strmBaseUrl: process.env.STRM_BASE_URL || '',
  userAgent:
    process.env.USER_AGENT ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

export type AppConfig = typeof config;
