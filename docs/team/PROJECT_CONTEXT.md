# BubAI 项目画像（Team Context）

> 供 `bubai-team-leader`、`bubai-team-dev`、`bubai-team-ui`、`bubai-team-test`、`bubai-team-运维` 共享的项目事实基准。

## 1. 仓库与架构速查
- **仓库根目录**：`/Users/bytedance/Projects/github/bubai`
- **包管理与构建**：`pnpm@11.13.0` + `turbo` + `bun`（测试） + `Node >= 22`（运行）
- **线上入口**：`https://bubai.app` · 健康检查：`https://bubai.app/healthz`

| 目录 | 职责 |
|---|---|
| `apps/api` | 后端 API + WebSocket Gateway（NestJS / PostgreSQL / Drizzle） |
| `apps/web` | Web 前端（React 19 + Vite + Tailwind，默认 `http://localhost:5173`） |
| `apps/cli` | `@bubx/cli`（`bub` 命令行、本地 bridge daemon、`bub agent delegate`） |
| `apps/desktop` | macOS Tauri v2 桌面端 |
| `apps/mobile` | React Native / Expo 移动端 |
| `apps/cf-cdn-worker` | Cloudflare Edge CDN Worker |
| `packages/bot-adapters` | Direct CLI / Botmux / Gateway / Webhook 运行时与适配器（含 `codex-app` Chrome 集成与 `DirectSessionPool`） |
| `packages/chat-client` | BubAI HTTP/WS SDK |
| `packages/db` | 数据库 Schema 与迁移 |

## 2. 常用研发与验证命令
- **全量开发启动**：`pnpm dev`（Web `5173`，API `4000`）
- **类型检查**：
  - `pnpm --filter @bubx/bot-adapters typecheck`
  - `pnpm --filter @bubx/cli typecheck`
  - `pnpm --filter @bubai/api typecheck` / `pnpm --filter @bubai/web typecheck`
- **单元测试**：
  - `pnpm test`（全量 API + 核心包单测）
  - `bun test packages/bot-adapters/src/runtimes/cli/adapters/`
  - `bun test apps/cli/src/delegate.test.ts`
- **E2E 测试**：
  - `pnpm test:e2e`（见 `tests/e2e/`）
- **构建 CLI 与核心适配器**：
  - `pnpm --filter @bubx/bot-adapters build && pnpm --filter @bubx/cli build`

## 3. 部署与发布流程（详见 `DEPLOY.md` 与 `.github/workflows/deploy-production.yml`）
- **Web + Server 生产部署**：推送 `origin/main` 后打 `deploy-vYYYY.MM.DD-N` tag 并推送至 `git@github.com:microvoid/bubai.git`，触发 `.github/workflows/deploy-production.yml`（构建 GHCR 镜像、同步 R2 Web CDN 并零停机滚动更新 GCE `bubai-app`），随后由 `bubai-team-leader` 自动跟踪至 Workflow `success` 并完成 `https://bubai.app/healthz` 及必要的线上回归复核。
- **CLI 发布到 npm**：升级 `apps/cli/package.json` 版本号并推 `cli-v<version>` tag；本地立即生效可同步 `apps/cli/dist/main.js` 到全局 `@bubx/cli/dist/main.js` 并执行 `bub restart`。

## 4. 安全与协作红线
- 绝不在公开消息或 git 提交中泄露 `.env`、`~/.bubai/config.json`、`COOLIFY_TOKEN`、`DATABASE_URL` 等凭证。
- 未经 `bubai-team-leader` 明确指令，`bubai-team-运维` 不得擅自触发生产部署。
- 所有验收截图与交付文件写入 `$BUBAI_OUTPUT_DIR`。
