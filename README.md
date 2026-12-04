# 影巢 CineNest

> 豆瓣元数据 + 可插拔网盘检索 + 本地缓存 + 多端播放

![首页](docs/screenshots/home.png)

## ✨ 核心功能

- **豆瓣同步**：正在热映、Top250、热门剧集、分类浏览
- **多渠道检索**：PanSou（默认）、竹云盘搜、L9、小云搜索、盘万搜、QuarkPanSo、Telegram / 腾讯 QQ 频道、自定义 HTTP API
- **夸克 / 移动云盘原生播放**：
  - 夸克：转存 → 8M 分片并发拉流（4~8 路自适应） → 代理直链，局域网实测 7~9 MB/s
  - 移动云盘：HLS 代理重写 → 浏览器 / IINA / VLC 直接播
- **可播放网盘标注**：设置页会标出每个渠道能搜到哪些可播放网盘
  - 免登录播放：移动云盘（139）、视频直链（mp4 / m3u8）
  - 需登录播放：夸克网盘（配置 Cookie 或扫码登录后转存）
  - 其余网盘（百度、阿里、UC、迅雷、115 等）暂不支持站内播放，可复制链接到对应 App 打开
- **资源来源统计**：资源面板按网盘类型分组，横排展示每个渠道的有效资源数（只统计检测为可用的链接）
- **资源智能排序**：可用优先 → 匹配度 → 最近见过，前 5 条折叠展开
- **全平台外部播放器**：

| 平台 | 推荐 | 支持列表 |
|------|------|----------|
| macOS | IINA | IINA / VLC / MPV |
| Windows | PotPlayer | PotPlayer / VLC / MPV |
| iOS | Infuse | Infuse / VLC / nPlayer |
| Android | MX Player | MX Player / VLC / KMPlayer |

在「设置 → 播放器」或播放弹窗里选定默认播放器后，点击播放会先解析直链、再直接调起该播放器；
选择「浏览器」则留在页面内播放（播放弹窗里可随时改，改完立刻生效）。

- **代理可选**：代理开着优先走代理、关掉自动直连，播放流量始终直连优先
- **Cloudflare Tunnel**：零公网 IP、自动 HTTPS、可加 Access 认证

## 🌐 网页版模式（默认）

`WEB_CLIENT=1`（默认）时，影巢是一个纯网站：

- 服务端只负责豆瓣元数据、资源检索、分享元数据（`stoken` / 视频文件 / `share_fid_token`），以及无状态的夸克 TV token 转发。
- 用户在页面里扫码登录**自己的**夸克账号：
  - **夸克网盘（PC）**：把搜到的视频转存到自己的网盘。
  - **夸克 TV**：播放夸克压缩转码流，可选极速 / 流畅 / 1080P / 超清 / 2K / 4K。
- 转存、拉流、播放全部在浏览器里完成，视频字节不经过影巢服务器；登录凭证只保存在浏览器 `localStorage`。
- 服务端不再使用 `QUARK_COOKIE`，也不会保存任何用户 token。
- 暂不支持站内播放：移动云盘 / 百度 / 阿里 / UC / 迅雷 / 115 等（保留检索，可复制链接到 App）。
- 旧的「服务端 Cookie + 播放代理 + `.strm` 导入 + TVBox」在网页版下关闭；设 `WEB_CLIENT=0` 可恢复。

> 浏览器无法对夸克视频 CDN 做跨域并发 Range 拉流，所以网页版播放的是夸克 TV 的渐进式 MP4 转码流，由浏览器直接请求 CDN。
> 构建时会把 `QUARK_TV_SIGN_KEY` 内联到前端，请勿把构建产物随意分发。

## 🚀 快速开始

```bash
git clone https://github.com/bigBoLang/yingchao.git
cd yingchao
cp .env.example .env   # 填 QUARK_COOKIE / APP_SECRET
npm install
npm run build
npm start              # http://localhost:8787
```

> 启动时会自动拉起本机 PanSou（默认 `localhost:8888`），退出时一起关闭。
> 如果 PanSou 不在默认位置，用 `PANSOU_BIN` 指定可执行文件路径；
> 想让影巢只连接已有的远程 PanSou，把 `PANSOU_BASE_URL` 改成远程地址即可。
>
> 公共搜索源（竹云盘搜、L9、小云搜索、盘万搜、QuarkPanSo）无需登录，但都有频控或
> 人机校验，结果可能时多时少；影巢会自动跳过暂时不可用的渠道，不影响其它来源。
> Telegram 频道需要 PanSou 能访问 `t.me`（通常要开代理）；腾讯 QQ 频道需要
> PanSou 启用 `qqpd` 插件，并在 `http://localhost:8888/qqpd/<hash>` 扫码登录、配置频道。
>
> 渠道配置里加 `"fallbackOnly": true`（或直接添加预设「PanSou 公共节点（备用源）」）后，
> 该渠道只在首选渠道结果少于 10 条时于**后台**补充并写库，不占用当前请求的等待时间，
> 用户刷新详情页即可看到。社区公共节点 `https://so.252035.xyz` 索引了大量 TG 频道，
> 冷查询需要 5–15 秒，因此默认就按这种方式使用；检索词会发送到该第三方节点。

### 测试

```bash
npm test            # 跑一遍全部用例（2 秒左右，不联网）
npm run test:watch  # 改代码时持续跑
npm run typecheck   # 类型检查（含测试文件）
```

用例覆盖检索主流程，改完代码建议至少跑一次 `npm test`：

| 文件 | 覆盖内容 |
| --- | --- |
| `tests/scoring.test.ts` | 标题相关度：续集 / 季数 / 年份 / 画质词，防止《流浪地球》把《流浪地球2》当成同一部 |
| `tests/links.test.ts` | 链接规范化与去重键：夸克、百度、阿里、UC、移动云盘 hash 链接、磁力 |
| `tests/dedupe.test.ts` | 多渠道路径合并、保留信息更完整的一份、渠道自带评分优先 |
| `tests/channels-pansou.test.ts` | PanSou 返回解析（`merged_by_type` 与 `results` 两种结构）、类型过滤、超时/报错 |
| `tests/channels-panws.test.ts` | 盘万搜 HTML 卡片解析，站点改版时会第一时间失败 |
| `tests/search-service.test.ts` | 检索主流程集成：相关度入库、缓存命中、备用源后台补充、渠道失败隔离 |

测试会自动使用临时数据目录，不会碰 `~/Library/Application Support/yingchao/data`；
本地 HTTP 服务扮演上游通道，所以断网也能跑。

### 局域网 / 公网访问

```bash
# 开发模式
HOST=0.0.0.0 npm run dev

# 生产 + Cloudflare Tunnel（临时域名）
cloudflared tunnel --url http://localhost:8787
# → https://xxx.trycloudflare.com

# 固定域名：把域名 NS 改到 Cloudflare，建 Named Tunnel + DNS 路由
```

> **播放速度提醒**：所有视频字节都会经过访问它的那个域名。
>
> 生产环境推荐把影巢的播放代理挂在 Emby 现有的 38456 端口上（nginx 前置：
> Emby 挪到本机 38457，影巢的 `/api/stream` 挂在 `/yc/` 子路径）。这样
> `https://emby.nbacba.ccwu.cc:38456/yc/api/stream/<key>` 走 VPS 直连，
> 实测约 130Mbps；比 Cloudflare 隧道（约 15Mbps）快一个数量级。
>
> 本地开发（无 nginx）时：走 localhost:8787 或局域网地址即可，自动不走隧道。

## 📺 TVBox 电视端接入

影巢自带一个 TVBox 协议接口（苹果CMS JSON 格式），电视盒子的 TVBox / 影视TV / 喵影视等客户端可直接订阅使用：

- **配置地址**：`http://<影巢地址>:8787/tvbox/config`（返回可导入的订阅 JSON）
- **数据接口**：`http://<影巢地址>:8787/tvbox/vod`（`ac=list` 分类、`ac=detail&t=` 榜单、`ac=detail&wd=` 搜索、`ac=detail&ids=` 详情）

在 TVBox 里打开「设置 → 配置地址」，粘贴配置地址后确定即可；也可以把接口地址直接填成数据源。

分类对应豆瓣榜单：正在热映、一周口碑榜、电影 Top250、热门剧集、国产剧集、欧美剧集。搜索走豆瓣索引，详情页会实时检索已配置的网盘渠道并生成播放地址：

- 夸克资源自动「转存 → 直链 → 本机代理」，播放器直接拉影巢的 `/api/play/:token`
- 移动云盘（139）资源自动解析 HLS/直链并代理
- 播放地址有效期 6 小时，过期重新进详情即可刷新

> **注意**：播放流量会经过影巢所在机器。夸克播放需要先在「设置」中配置夸克 Cookie；局域网内使用速度最快，走 Cloudflare 隧道时速度受上传带宽限制，建议电视端与影巢同一局域网，或把影巢部署在可直连的机器上。

## 📥 导入到 Emby / 爆米花

详情页的资源卡片上有「导入到媒体库」按钮，把网盘里的视频写成一个极小的 `.strm` 文件（只是指向影巢的播放地址，不占磁盘），Emby / Jellyfin / 爆米花扫到后即可像本地文件一样播放：

- **电影**：自动挑选该条目下「真实文件最大」的那个资源导入，同目录生成 `movie.nfo`、`poster.jpg` 和 `fanart.jpg`，不依赖 Emby 联网刮削
- **剧集**：点卡片上的「整部导入」，自动选一个视频数量最多的分享，按文件名解析 `SxxExx` / `第N季第N集` 分季，写成 `<剧名>/Season N/<剧名>.S01E01.strm`，并写 `tvshow.nfo` + `poster.jpg` + `fanart.jpg`
- **目录结构**：电影和剧集不再分子目录，全部散列在媒体库根目录下，Emby 里直接平铺展示
- **自动刷新**：导入后调用 Emby API 只刷新目标媒体库，不用手动「扫描媒体库」，爆米花很快就能看到新条目

> Emby 默认使用自签证书，影巢对 Emby 请求默认放行；如需严格校验证书，设置 `EMBY_INSECURE=0`。
> 导入目录必须和 Emby 媒体库指向同一个路径（同一台机器或已挂载的共享目录）。

![export](docs/screenshots/detail-resources.jpg)

## 📸 界面预览

| 首页 | 详情页资源列表 |
|------|----------------|
| ![home](docs/screenshots/home.png) | ![detail](docs/screenshots/detail-resources.jpg) |

| 播放弹窗（外部播放器） | 设置-播放器 |
|------------------------|-------------|
| ![player](docs/screenshots/player-modal.png) | ![settings-player](docs/screenshots/settings-player.png) |

| 设置-渠道管理 | 移动端播放器 |
|---------------|--------------|
| ![settings-channels](docs/screenshots/settings-channels.png) | ![mobile](docs/screenshots/mobile-player.png) |

## 🎬 4K 原盘播放演示

> 夸克分享 60GB MKV → 转存 → 8M 分片并发拉流 → **IINA / VLC 硬解 4K HDR**

![4k](docs/screenshots/4k-playback.png)

## ⚙️ 配置说明

| 环境变量 | 说明 |
|----------|------|
| `WEB_CLIENT` | 网页版模式（默认 `1`）；设 `0` 恢复服务端 Cookie + 播放代理模式 |
| `QUARK_TV_SIGN_KEY` | 夸克 TV 签名密钥；网页版构建时内联，TV 扫码与压缩播放需要 |
| `QUARK_COOKIE` | 夸克登录 Cookie（仅 `WEB_CLIENT=0` 使用） |
| `APP_SECRET` | 播放链接签名密钥，**生产环境必改** |
| `HTTPS_PROXY` | 可选出站代理；代理在线时优先使用，离线时自动直连 |
| `PLAY_PROXY_MODE` | `tunnel`（跟随访问域名，默认）/ `direct`（配合 `PUBLIC_IP` 直连） |
| `PANSOU_AUTOSTART` | 启动时自动拉起本机 PanSou（默认 `true`） |
| `PANSOU_BIN` | PanSou 可执行文件路径，不填则自动查找 |
| `ENABLE_ZHUYUN` | 是否在首次启动时创建竹云盘搜渠道（默认 `true`） |
| `ZHUYUN_BASE_URL` / `L9_BASE_URL` / `YUNSO_BASE_URL` / `PANWS_BASE_URL` / `QUARKPANSO_BASE_URL` | 对应公共搜索源地址 |
| `ENABLE_L9` / `ENABLE_YUNSO` / `ENABLE_PANWS` / `ENABLE_QUARKPANSO` | 是否自动创建对应公共渠道（默认 `true`） |
| `AUTO_LAN_REDIRECT` | 同一家庭网络从公网域名访问时，自动跳到局域网直连（默认 `true`） |
| `LAN_IP` | 多网卡时手动指定局域网地址（如 `192.168.1.10`） |
| `HOST=0.0.0.0` | 局域网访问 |
| `PORT=8787` | 服务端口 |
| `AUTH_USER` / `AUTH_PASS` | 可选访问密码，两者都填即启用 HTTP Basic 登录 |
| `ALLOW_PRIVATE_HOSTS` | 允许自定义渠道/视频直链访问内网地址（默认 `false`） |
| `HISTORY_REFRESH_HOURS` | 播放记录相关作品的资源刷新与优先巡检间隔（默认 6 小时） |
| `QUARK_SPACE_THRESHOLD` | 网盘占用超过该比例时，转存前清理播放缓存目录（默认 0.7） |
| `STRM_DIR` | 导入到媒体库的根目录（默认 `~/Movies/CineNest`） |
| `EMBY_URL` / `EMBY_TOKEN` | Emby 地址与 API Key，配置后导入会自动刷新媒体库 |
| `EMBY_LIBRARY_NAME` | 要刷新的 Emby 媒体库名称（默认 `影巢`） |
| `EMBY_INSECURE` | Emby 自签证书放行（默认 `1`，设为 `0` 则严格校验） |

> **关于移动云盘资源**：公开索引里 139 分享远少于夸克，PanSou 的 TG 频道里不少 139 链接是多人有声剧，会被相关性过滤掉。
> 影巢已内置「移动云盘（全源聚合）」「移动云盘（PanSou TG）」「移动云盘（QQ 频道）」三个渠道，
> 其中 QQ 频道需要先在 PanSou 的 `/qqpd` 管理页扫码登录并添加频道，否则不会返回结果。

## 🔐 安全提醒

- Cookie 仅存在本机 SQLite，**绝不上传**
- 服务默认无鉴权，**仅在可信网络**或配合 Cloudflare Access 使用；暴露到公网前请配置 `AUTH_USER` / `AUTH_PASS`
- 多地同时播放大文件易触发夸克风控，建议配合 Access 限制访问

## 📄 License

MIT