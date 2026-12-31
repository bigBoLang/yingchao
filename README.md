# 觅影 Miyin

> 豆瓣发现 → 全网盘搜索 → 夸克播放 → Emby / 爆米花入库 → 自动双语字幕

![首页](docs/screenshots/home.png)

觅影不囤片、不做下载器。它把「想看的片子」和「网盘里现成的资源」接起来，
一条链路完成发现、检索、播放和入库。

## 为什么用觅影

- **搜得到**：聚合 PanSou、竹云盘搜、L9、小云搜索、盘万搜、QuarkPanSo、Telegram / QQ 频道和自定义 API，多源并发，坏源自动跳过。
- **搜得准**：按相关度、季数、年份、画质排序，续集不会串；只把检测为可用的链接排在前面。
- **播得动**：夸克扫码登录后自动转存，网页里直接播夸克 TV 转码流（最高 4K）；原盘可交给 IINA / VLC / Infuse / MX Player 硬解。
- **进得了库**：一键写成 `.strm` + NFO + 海报，Emby / Jellyfin / 爆米花扫到即用，不占磁盘。
- **看得懂**：配套字幕助手自动匹配并生成中英双语 `.ass`，冷门外语片也能直接看。
- **部署轻**：单进程 Node + SQLite，Docker 或绿色包都能跑；没有公网 IP 也能用 Cloudflare Tunnel。

## 一条链路，从搜到看

```
豆瓣榜单 / 搜索
   ↓  选片，看简介、评分、季集
全网盘多源检索
   ↓  去重、可播性检测、相关度排序
夸克扫码登录 → 自动转存
   ↓
浏览器内播放（夸克 TV 转码，最高 4K）
   ├─ 调起 IINA / VLC / Infuse / MX Player 播原盘
   ├─ TVBox / 影视TV / 喵影视 直接订阅
   └─ 导入 Emby / Jellyfin / 爆米花，当媒体库条目
              ↓
        字幕助手自动补双语字幕
```

## 核心能力

### 搜索

- 默认启动本机 PanSou，再叠加竹云、L9、小云、盘万搜、QuarkPanSo 等公共源。
- 支持 Telegram / 腾讯 QQ 频道和任意自定义 HTTP API；高延迟源可设为「备用源」，在后台补充、不拖慢首屏。
- 资源按网盘类型分组，过滤失效链接，标注哪些能站内播放。
- 搜索结果入库缓存，详情页刷新即可看到后台补到的资源。

### 播放

- **夸克**：扫码登录自己的账号 → 自动转存 → 播放夸克 TV 转码流，可选极速 / 流畅 / 1080P / 超清 / 2K / 4K。
- **移动云盘（139）**：自动解析 HLS / 直链并代理，浏览器和外部播放器都能放。
- **外部播放器**：macOS（IINA / VLC / MPV）、Windows（PotPlayer / VLC / MPV）、iOS（Infuse / VLC / nPlayer）、Android（MX Player / VLC / KMPlayer）。
- **原盘模式**（`WEB_CLIENT=0`）：服务端多连接分片拉流，实测局域网 7–9 MB/s，60GB MKV 可直接交给 IINA / VLC 硬解 4K HDR。

### 入库：Emby / Jellyfin / 爆米花

- 电影：自动选体积最大的资源，生成 `.strm` + `movie.nfo` + `poster.jpg` + `fanart.jpg`。
- 剧集：整部导入，按文件名解析 `SxxExx` / 第 N 季第 N 集，自动分季。
- 导入后调用 Emby API 只刷新目标媒体库，爆米花很快就能看到。
- 媒体库与觅影指向同一路径即可（同机或已挂载共享目录）。
- **WebDAV 出口**：`STRM_DIR` 同时以只读 WebDAV 暴露在 `/dav`，
  网易爆米花（2.9.4+）直接添加「WebDAV」→ 地址 `http://<觅影所在电脑的局域网 IP>:8787`、路径 `/dav` 即可扫描 `.strm` 出海报墙，不用配 SMB/共享目录。
  读取 `.strm` 时会把里面的播放地址自动改写为客户端当前访问的 hosts，盒子上不会拿到 `127.0.0.1`。

### 字幕助手

配套脚本扫描媒体库里缺字幕的 `.strm`，从 OpenSubtitles 取中文 + 英文，
生成护眼双语 `.ass`（中文 64px / 英文 42px，黑描边），再通知 Emby 刷新。
导入完片子不用再手动找字幕。

## 快速开始

```bash
git clone https://github.com/bigBoLang/yingchao.git
cd yingchao
cp .env.example .env      # 填 APP_SECRET；网页版还要填 QUARK_TV_SIGN_KEY
npm install
npm run build
npm start                 # http://localhost:8787
```

> 网页版（默认 `WEB_CLIENT=1`）：转存、拉流、播放都在浏览器完成，视频字节不经过服务器，夸克凭证只存 `localStorage`。
> 构建时会把 `QUARK_TV_SIGN_KEY` 内联进前端，产物请勿随意分发。

## 部署

```bash
# 局域网访问
HOST=0.0.0.0 npm start

# 公网临时域名
cloudflared tunnel --url http://localhost:8787

# Docker
docker compose up -d
```

- 固定域名：域名 NS 托管到 Cloudflare，建 Named Tunnel + DNS 路由。
- 要用服务端播放代理、TVBox 和导入媒体库，设 `WEB_CLIENT=0`。
- 播放流量走访问它的域名。生产环境建议把 `/api/stream` 挂在已有反向代理的子路径（如 `/yc`）上直连，速度远好于 Cloudflare 隧道。
- 同一家庭网络从公网域名访问时，会自动跳到局域网直连。

### TVBox

配置地址：`http://<觅影地址>:8787/tvbox/config`
数据接口：`http://<觅影地址>:8787/tvbox/vod`
分类对应豆瓣榜单，详情页实时检索资源并生成播放地址（夸克自动转存 + 代理，有效期 6 小时）。

## 常用配置

| 变量 | 说明 |
|---|---|
| `WEB_CLIENT` | `1` 网页版（默认）；`0` 服务端 Cookie + 播放代理 + TVBox + 入库 |
| `QUARK_TV_SIGN_KEY` | 夸克 TV 签名密钥，网页版构建时内联 |
| `QUARK_COOKIE` | 夸克 Cookie，仅 `WEB_CLIENT=0` 使用 |
| `APP_SECRET` | 播放链接签名密钥，生产环境必改 |
| `HOST` / `PORT` | 监听地址 / 端口，默认 `127.0.0.1:8787` |
| `PANSOU_AUTOSTART` / `PANSOU_BIN` | 自动拉起本机 PanSou / 指定其路径 |
| `ENABLE_ZHUYUN` / `ENABLE_L9` / `ENABLE_YUNSO` / `ENABLE_PANWS` / `ENABLE_QUARKPANSO` | 首次启动时创建对应公共渠道 |
| `STRM_DIR` | 导入媒体库的根目录（同时是 WebDAV `/dav` 的根），默认 `~/Movies/Miyin`（旧的 `CineNest` 目录会自动沿用） |
| `EMBY_URL` / `EMBY_TOKEN` / `EMBY_LIBRARY_NAME` | 导入后自动刷新 Emby 媒体库 |
| `AUTH_USER` / `AUTH_PASS` | 可选 HTTP Basic 登录，公网部署建议开启 |
| `HTTPS_PROXY` | 可选出站代理，离线自动直连 |

完整说明见 [`.env.example`](.env.example)。

## 安全提醒

- 夸克凭证只保存在本机 SQLite 或浏览器 `localStorage`，不会上传。
- 服务默认无鉴权，仅建议在可信网络使用；暴露公网前务必配置 `AUTH_USER` / `AUTH_PASS`。
- 多地同时播放大文件容易触发夸克风控，建议限制访问来源。

![详情页资源列表](docs/screenshots/detail-resources.jpg)

## License

MIT
