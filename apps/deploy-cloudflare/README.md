# Cloudflare Workers 部署配置收口（`apps/deploy-cloudflare/`）

本目录为纯部署配置目录（刻意不建立 `package.json`，避免影响 workspace 依赖图与 `pnpm-lock.yaml`），统一收口仓库内全部 5 个部署到 Cloudflare Workers 的 Wrangler `.toml` 配置文件（文件名与 Worker `name` 一一对应）。

> 注：`templates/cf-worker-bot/wrangler.toml` 与 `templates/feishu-bridge-worker/wrangler.toml` 是面向外部用户的独立模板工程，保持在 `templates/` 目录内不迁入本目录。

## Worker 配置总览

| Worker 名称 | TOML 配置路径 | 对应源码 / 产物目录 | 路由 / 域名 | CI 工作流 |
| --- | --- | --- | --- | --- |
| `bubai-cf-cdn-worker` | `apps/deploy-cloudflare/bubai-cf-cdn-worker.toml` | `apps/cf-cdn-worker`（入口 `dist/worker.js`） | `r2-cdn.microvoid.io`、`files.marktion.cn/*`（强鉴权私有 R2 回源） | `.github/workflows/deploy-cf-cdn-worker.yml` |
| `bubai-cf-public-worker` | `apps/deploy-cloudflare/bubai-cf-public-worker.toml` | `apps/cf-cdn-worker`（入口 `dist/worker.js`） | `r2-public.microvoid.io/*`、`cdn.marktion.cn/*`（仅公开前缀 `bubai/public/`） | `.github/workflows/deploy-cf-cdn-worker.yml` |
| `bubai-cf-cdn-dashboard` | `apps/deploy-cloudflare/bubai-cf-cdn-dashboard.toml` | `apps/cf-cdn-dashboard`（入口 `src/worker.ts`，D1 迁移 `migrations/`） | `*.workers.dev` + Cron `0 * * * *` | `.github/workflows/deploy-cf-cdn-dashboard.yml` |
| `bubai-docs` | `apps/deploy-cloudflare/bubai-docs.toml` | `apps/docs`（静态资源 `dist/`） | `docs.bubai.app`（Custom Domain） | 手动 `pnpm --dir apps/docs run deploy` |
| `bubai-telemetry-worker` | `apps/deploy-cloudflare/bubai-telemetry-worker.toml` | `apps/telemetry`（入口 `src/worker/index.ts`，D1 v2 迁移 `migrations/`，纯 CF 三层栈 `AE + D1 + R2`） | `telemetry.bubai.app`（经 GCE Caddy 反代 + `X-Origin-Secret`）+ Cron `17 3 * * *` | `.github/workflows/deploy-telemetry.yml` |
| `bubai-site-db-worker` | `apps/deploy-cloudflare/bubai-site-db-worker.toml` | `apps/deploy-cloudflare/site-db-worker/index.ts`（每站物理隔离 Durable Objects SQLite GA，0 GCE 磁盘） | `*.workers.dev`（`X-Site-Db-Secret` 内网鉴权） | `.github/workflows/deploy-site-db-worker.yml` |

## 本地 Dry-Run 校验命令

执行前先确保前置构建产物已生成：

```bash
pnpm --filter @bubai/cf-cdn-worker build
pnpm --filter @bubai/telemetry build
(cd apps/docs && pnpm run build)
```

在仓库根目录逐一执行本地打包校验（不触发线上发布）：

```bash
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-cf-cdn-worker.toml --dry-run --outdir /tmp/cf-dryrun-cdn
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-cf-public-worker.toml --dry-run --outdir /tmp/cf-dryrun-public
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-cf-cdn-dashboard.toml --dry-run --outdir /tmp/cf-dryrun-dashboard
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-docs.toml --dry-run --outdir /tmp/cf-dryrun-docs
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-telemetry-worker.toml --dry-run --outdir /tmp/cf-dryrun-telemetry
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-site-db-worker.toml --dry-run --outdir /tmp/cf-dryrun-site-db
```

## 常用部署与 Secret 命令

各应用 `package.json` 均已显式透传 `--config ../deploy-cloudflare/<worker>.toml`，既可从应用目录运行，也可在仓库根目录直接指定 `--config`：

```bash
# 1. 私有与公开 CDN Worker
pnpm --filter @bubai/cf-cdn-worker run deploy
pnpm --filter @bubai/cf-cdn-worker run deploy:public
npx --yes wrangler@4 secret put CDN_SIGN_KEY --config apps/deploy-cloudflare/bubai-cf-cdn-worker.toml
npx --yes wrangler@4 secret put ORIGIN_SECRET --config apps/deploy-cloudflare/bubai-cf-cdn-worker.toml

# 2. CDN Dashboard Worker 与 D1 迁移
pnpm --filter @bubai/cf-cdn-dashboard run deploy:worker
npx --yes wrangler@4 d1 migrations apply bubai-cdn-dashboard-db --remote --config apps/deploy-cloudflare/bubai-cf-cdn-dashboard.toml

# 3. 文档站（docs.bubai.app）
(cd apps/docs && pnpm run deploy)

# 4. Telemetry Gateway Worker（纯 Cloudflare Serverless：Analytics Engine + D1 v2 + R2）
npx --yes wrangler@4 d1 migrations apply bubai-telemetry --remote --config apps/deploy-cloudflare/bubai-telemetry-worker.toml
pnpm --filter @bubai/telemetry-server run worker:dry-run
pnpm --filter @bubai/telemetry-server run worker:deploy
npx --yes wrangler@4 secret put TELEMETRY_SERVER_TOKEN --config apps/deploy-cloudflare/bubai-telemetry-worker.toml
npx --yes wrangler@4 secret put TELEMETRY_ADMIN_TOKEN --config apps/deploy-cloudflare/bubai-telemetry-worker.toml
npx --yes wrangler@4 secret put ORIGIN_SECRET --config apps/deploy-cloudflare/bubai-telemetry-worker.toml
# Worker v2 上线验证通过后，手动清理旧 v1 三张表（保留 telemetry_diagnostic_index）：
npx --yes wrangler@4 d1 execute bubai-telemetry --remote --file apps/telemetry/scripts/drop-legacy-v1-tables.sql --config apps/deploy-cloudflare/bubai-telemetry-worker.toml

# 5. Site Hosting SQLite Engine Worker（每站独立 Durable Objects SQLite GA）
npx --yes wrangler@4 deploy --config apps/deploy-cloudflare/bubai-site-db-worker.toml
npx --yes wrangler@4 secret put SITE_DB_SECRET --config apps/deploy-cloudflare/bubai-site-db-worker.toml
```
