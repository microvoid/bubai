# BubAI 项目画像（Team Context）

> 供 `bubai-team-leader`、`bubai-team-dev`、`bubai-team-ui`、`bubai-team-i18n`、`bubai-team-test`、`bubai-team-运维` 共享的项目事实基准。

## 1. 仓库与架构速查
- **仓库根目录**：`/Users/bytedance/Projects/github/bubai`
- **包管理与构建**：`pnpm@11.13.0` + `turbo` + `bun`（测试） + `Node >= 22`（运行）
- **线上入口**：`https://bubai.app` · 健康检查：`https://bubai.app/healthz`

| 目录 | 职责 |
|---|---|
| `apps/api` | 后端 API + WebSocket Gateway（NestJS / PostgreSQL / PGlite / Prisma） |
| `apps/web` | Web 前端（React 19 + Vite + Tailwind，默认 `http://localhost:5173`） |
| `apps/cli` | `@bubx/cli`（`bub` 命令行、本地 bridge daemon、`bub agent delegate`） |
| `apps/desktop` | macOS Tauri v2 桌面端（WebView 复用 `apps/web/dist` + Rust 托盘/菜单/Bridge） |
| `apps/mobile` | React Native / Expo 移动端（本地凭据与缓存统一使用应用私有 `expo-sqlite/kv-store`） |
| `apps/docs` | 文档站（Cloudflare Nimbus / Astro 7，独立部署至 `https://docs.bubai.app`，中英双语） |
| `apps/cf-cdn-worker` | Cloudflare Edge CDN Worker |
| `apps/deploy-cloudflare` | Cloudflare Workers 部署配置收口（`bubai-cf-cdn-worker` / `bubai-cf-public-worker` / `bubai-cf-cdn-dashboard` / `bubai-docs` / `bubai-telemetry-worker`） |
| `apps/deploy-docker` | Docker 与 GCE 部署配置收口（`bubai` / `telemetry` Dockerfile 与 Compose、`gce/` Caddyfile 与 GCP 护栏） |
| `packages/i18n` | `@bubai/i18n` 全端共享多语言内核与 10 语种词典（`en` / `zh-CN` / `zh-TW` / `ja` / `ko` / `es` / `fr` / `de` / `pt-BR` / `ru`） |
| `packages/bot-adapters` | Direct CLI / Botmux / Gateway / Webhook 运行时与适配器（含 `codex-app` Chrome 集成与 `DirectSessionPool`） |
| `packages/chat-client` | `@bubai/chat-client` BubAI HTTP/WS SDK |
| `packages/db` | `@bubai/db` 数据库 Schema 与迁移 |

## 2. 常用研发与验证命令
- **全量开发启动**：`pnpm dev`（Web `5173`，API `4000`）
- **多语言校验门禁**：
  - `pnpm i18n:check`（词典完整性、占位符/ICU 合法性、硬编码扫描、Docs 中英双语对称性；权威术语表见 `docs/i18n/GLOSSARY.md`）
- **类型检查**：
  - `pnpm --filter @bubx/bot-adapters typecheck`
  - `pnpm --filter @bubx/cli typecheck`
  - `pnpm --filter @bubai/api typecheck` / `pnpm --filter @bubai/web typecheck`
- **单元测试**：
  - `pnpm test`（全量 API + 核心包单测）
  - `bun test packages/bot-adapters/src/runtimes/cli/adapters/`
  - `bun test apps/cli/src/delegate.test.ts`
- **E2E 与无障碍测试**：
  - `pnpm test:e2e`（见 `tests/e2e/`）
  - `pnpm test:e2e:a11y`（WCAG 2.1 AA 全栈无障碍 Chrome `axe-core` + 键盘焦点验收，见 `tests/e2e/accessibility.e2e.test.ts`）
  - `bun test tests/unit/accessibility-static.test.ts`（Web / Mobile / Docs / CDN Dashboard / Design Tokens 静态无障碍守门）
- **构建 CLI 与核心适配器**：
  - `pnpm --filter @bubx/bot-adapters build && pnpm --filter @bubx/cli build`

## 3. 部署与发布流程（详见 `DEPLOY.md` 与 `.github/workflows/deploy-production.yml`）
- **Web + Server 生产部署**：推送 `origin/main` 后打 `deploy-vYYYY.MM.DD-N` tag 并推送至 `git@github.com:microvoid/bubai.git`，触发 `.github/workflows/deploy-production.yml`（构建 GHCR 镜像、同步 R2 Web CDN 并零停机滚动更新 GCE `bubai-app`），随后由 `bubai-team-leader` 自动跟踪至 Workflow `success` 并完成 `https://bubai.app/healthz` 及必要的线上回归复核。
- **Mobile iOS TestFlight 发布**：推 `origin/main` 后打 `ios-v<version>-<build>` tag 并通过 SSH 推送至 `git@github.com:microvoid/bubai.git`，触发 `.github/workflows/mobile-ios-testflight.yml`（`macos-latest` 云端自动完成归档、签名、`altool` 上传，并轮询至 `VALID` 后加入 **Bub AI Internal** 内测组；全程不触碰本机钥匙串）。
- **CLI 发布到 npm**：升级 `apps/cli/package.json` 版本号并推 `cli-v<version>` tag；本地立即生效可同步 `apps/cli/dist/main.js` 到全局 `@bubx/cli/dist/main.js` 并执行 `bub restart`。

## 4. 安全与协作红线
- 绝不在公开消息或 git 提交中泄露 `.env`、`~/.bubai/config.json`、`COOLIFY_TOKEN`、`DATABASE_URL` 等凭证。
- 未经 `bubai-team-leader` 明确指令，`bubai-team-运维` 不得擅自触发生产部署。
- 所有验收截图与交付文件写入 `$BUBAI_OUTPUT_DIR`。
- **严禁访问操作系统钥匙串（永久红线）**：严禁在 BubAI 全端（桌面端、移动端、CLI、E2E 测试或本机脚本）中访问/创建/修改操作系统钥匙串（macOS Keychain / iOS Keychain / Android Keystore / `keyring` / `keytar` / `security` 钥匙串命令 / 残留自定义 `.keychain-db`）；移动端统一使用应用私有 `expo-sqlite/kv-store` 存储凭据与状态，且所有 Chrome 自动化启动必须携带 `--use-mock-keychain --password-store=basic`（受 `tests/unit/no-keychain-access.test.ts` 自动化门禁约束）。
