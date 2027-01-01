# 影巢功能分离到 Cloudflare 方案（feat/cf-search-transfer-poster）

目标：只要 **搜索 + 转存 + 豆瓣海报**，部署到 Cloudflare，接到挂载页
（mount.dabolang.dpdns.org）上方，搜出整季/整分享一键保存到用户挂载的夸克盘。
不要：刮削入库（.strm/NFO 写盘）、Emby 刷新、字幕、TVBox、服务端播放代理、定时任务。

## 现有代码梳理（v0.3.2，main 4fc5ad5）

| 模块 | 文件 | 依赖 | 能否搬 CF |
|---|---|---|---|
| 豆瓣榜单/搜索/详情/海报 | `server/douban.ts`（680 行）、`/api/image` | fetch rexxar 接口 + SQLite 缓存 + 磁盘图片缓存 | ✅ fetch 直搬；缓存改 Cache API，海报只代理 doubanio/douban 域名（已有白名单） |
| 资源搜索聚合 | `server/services/search.ts`、`server/channels/*` | 各渠道都是 HTTP fetch（竹云/L9/小云/盘万搜/QuarkPanSo/自定义 HTTP/TG-QQ 频道）；`shared.ts` 纯函数（去重/相关度） | ✅ 渠道层基本直搬；`node:crypto`→WebCrypto，`gunzipSync`→DecompressionStream |
| PanSou | `server/channels/pansou.ts` + `server/services.ts` spawn 本机 Go 进程 | 本机进程 `PANSOU_AUTOSTART`，默认 `http://localhost:8888` | ⚠️ Worker 跑不了 Go 进程。两条路：① 渠道层直连 TG 公开频道预览 `t.me/s/<频道>` 自行解析夸克链接（PanSou 的 TG 部分本质就是这个）；② 指向一个外部 PanSou 实例（`PANSOU_BASE_URL` 环境变量，代码已支持）。先做 ①，②作可选上游 |
| 转存 | `src/lib/quark-client.ts`（967 行，`saveToMyDrive`） | **网页版已在浏览器完成**，凭证存 localStorage，视频字节不过服务器 | ✅ 不用搬服务端；挂载页复用这套浏览器转存逻辑，或走挂载服务已有的 PC 驱动转存接口。整季保存 = 转存整个分享目录 |
| 数据库 | `server/db.ts`（1350 行，better-sqlite3） | subjects/collections/channels/resources/search_cache/settings/jobs/history/users | ⚠️ 只保留必要：搜索结果缓存、渠道配置。**不用 D1 逐条写**（挂载服务 D1 写放大教训：免费档 10 万行/天）；优先 Cache API（零写额度），确需持久化再上 D1 且只写聚合/差异 |
| 服务端播放/入库/TVBox/调度 | `quark-stream.ts`、`routes.ts` strm 段、`tvbox.ts`、`scheduler.ts`、`lan.ts`、`direct-fetch.ts`（undici/net） | Node stream/net/fs/child_process | ❌ 不搬，本次不要 |

## CF 架构

```
挂载页 (mount Worker)
  └─ 检索卡片 ──► yingchao-cf Worker（本分支 cf/）
                    ├─ GET  /api/douban/search?q=     豆瓣搜索（海报/评分）
                    ├─ GET  /api/douban/subject/:id  详情
                    ├─ GET  /api/image?url=          海报代理（域名白名单+Cache API）
                    └─ POST /api/search {kw}         多源资源搜索（只回夸克链接）
  └─ 一键保存 ──► 浏览器夸克转存（quark-client 逻辑）/ 挂载 PC 驱动接口
```

- 鉴权：只允许挂载页同源调用（或带挂载登录 token 校验），不做公开搜索站，防滥用刷额度。
- 额度预算（免费档）：Worker 10 万请求/天；搜索结果 Cache API 缓存 1–6 小时，同关键词不重复打上游；
  渠道并发设超时（单渠道 ≤8s、整体 ≤15s），坏源跳过；**零 D1/KV 写**起步。
- 转存凭证不进 Worker：浏览器端用用户自己的夸克登录态，Worker 只回分享链接。

## 分期

1. ✅ 本分支：方案 + `cf/` Worker 骨架（health/豆瓣搜索/详情/海报代理/搜索入口占位）。
2. 渠道层移植：`channels/shared.ts` + TG 频道解析 + 2–3 个公共源，统一只回夸克链接、去重排序。
3. 挂载页接入：检索卡片置于挂载列表上方（与并行 PanSou 任务合并，避免两套搜索），
   结果带海报，一键保存整分享到用户夸克盘，保存后刷新挂载目录缓存。
4. 部署到 CF（新账号 wrangler），回归用例 + 额度观察后再开放给全部用户。

## 风险

- 豆瓣 rexxar 接口无官方承诺，可能限流/改版；加缓存和失败降级（无海报也能搜资源）。
- TG 频道解析依赖公开预览页结构；渠道做成可配置，坏了换频道不改代码。
- 公共搜索源可用性波动；多源并发 + 缓存兜底，单源失败不拖垮整体（区块隔离原则）。
