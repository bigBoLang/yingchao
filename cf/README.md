# yingchao-cf

影巢搜索/转存/海报分离到 Cloudflare 的 Worker。方案见 `../docs/cf-separation-plan.md`。

当前骨架：`/health`、豆瓣搜索/详情、海报代理（域名白名单 + Cache API）、
资源搜索入口（外部 PanSou 上游转发，内置渠道移植中）。

本地检查（不部署）：

```bash
npx tsc --noEmit --target es2022 --module esnext --moduleResolution bundler cf/src/index.ts
```
