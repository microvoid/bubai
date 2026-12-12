# BubAI 项目画像（Team Context）

> 供 BubAI 团队核心三角色（`leader` / `dev` / `test`）共享的项目事实基准（原可选旧角色手册已归档至 `docs/archive/team/`）。顶层六条铁律与每次迭代双门禁见根目录 `AGENTS.md`。

## 1. 仓库与架构速查
- **仓库根目录**：`/Users/bytedance/Projects/github/bubai`
- **包管理与构建**：`pnpm@11.13.0` + `turbo` + `bun`（测试） + `Node >= 22`（运行）
- **线上入口**：`https://bubai.app` · 健康检查：`https://bubai.app/healthz`
- **历史 RFC 归档**：`docs/archive/`（代码与集成测试为唯一真源，不再维护长篇 RFC）

| 目录 | 职责 |
|---|---|
| `apps/api` | 后端 API + WebSocket Gateway（NestJS / PostgreSQL / PGlite / Prisma，单文件 ESLint 上限 400 非空行） |
| `apps/web` | Web 前端（React 19 + Vite + Tailwind，默认 `http://localhost:5173`） |
| `apps/cli` | `@bubx/cli`（`bub` 命令行、本地 bridge daemon、`bub agent delegate`、配额自动 `fallbackRuntime`） |
| `apps/desktop` | macOS Tauri v2 桌面端（WebView 复用 `apps/web/dist` + Rust 托盘/菜单直接内嵌 `packages/i18n/locales/*/desktop.json`） |
| `apps/mobile` | React Native / Expo 移动端（本地凭据与缓存统一使用应用私有 `expo-sqlite/kv-store`） |
| `apps/docs` | 文档站（Astro 7，`https://docs.bubai.app`，中英双语） |
| `apps/deploy-cloudflare` / `apps/deploy-docker` | Cloudflare Workers 与 Docker/GCE 生产部署配置 |
| `packages/i18n` | `@bubai/i18n` 词典内核（Tier-1：`en` + `zh-CN` 强制完整；Tier-2 8 语种构建期自动回退补齐；`desktop` 全 10 语种强制完整） |
| `packages/bot-adapters` | Direct CLI / Gateway / Webhook 运行时与适配器 |
| `packages/chat-client` / `packages/db` | BubAI HTTP/WS SDK 与 Prisma DB Schema |

## 2. 支持分级（聚焦核心体验）
- **Tier-1（发版必保）**：CLI 运行时 `antigravity`、`codex-app`、`claude`；IM 桥接 `bub.feishu-bridge`。
- **Community / Best-effort**：其余 CLI 适配器（`grok`/`cursor`/`kimi` 等）与 Slack/Telegram 桥接示例。

## 3. 确定性运维脚本（优先于 LLM 运维委派）
- **开发机部署**：`scripts/ops-devbox-deploy.sh [git-ref]`（默认 `origin/main`，隔离 worktree → rsync 保留 `.data`/`.env.devbox` → 构建重启 → `/healthz` 与入口资源验活；支持 `--dry-run`）
- **本机 CLI 升级与多环境平滑重启**：`scripts/ops-upgrade-local-bub.sh [--version <ver> | --from-local-dist <path>]`（同步重启 `~/.bubai` 与 `~/.bubai-dev`）
- **团队配置与 Bot 漂移审计**：`node scripts/ops-sync-team.mjs [--dry-run | --apply]`（检测重复 Bot、缺失 `fallbackRuntime`、`--timeout-ms` 硬编码残留与 `systemPrompt` 漂移）

## 4. 常用研发与验证命令
- **一键防自嗨/防漂移机检（每次迭代与合入前必跑）**：
  - `pnpm check:ship`（串起 `ops-sync-team --offline`、`i18n:check`、零钥匙串、静态无障碍、进度卡/交付物条去仪式感回归、API lint 及分支 Diff 膨胀/测试配对体检）
- **多语言检查**：
  - 日常开发（Tier-1 快速通道）：`pnpm --filter @bubai/i18n build && pnpm i18n:check`
  - 发版前全 10 语种严格检查：`pnpm i18n:check --strict-all-locales`
- **构建与类型检查**：
  - `pnpm --filter '@bubai/api...' build`（跑 API `contract.spec.ts` 前必先构建 `apps/api/dist/main.js`）
  - `pnpm --filter @bubai/api lint`（含 ESLint `max-lines` + 架构依赖检查 `depcruise`）
  - `pnpm --filter @bubx/bot-adapters typecheck && pnpm --filter @bubx/cli typecheck && pnpm --filter @bubai/web typecheck`
- **测试套件**：
  - `pnpm test`（API 含真实 PGlite 集成测试 + 核心包单测）
  - `bun test tests/unit/no-keychain-access.test.ts`（钥匙串永久红线守门）
  - `bun test tests/unit/accessibility-static.test.ts`（静态无障碍守门）
  - `pnpm test:e2e:a11y`（发版前 / 重大 UI 改版的全量 WCAG 2.1 AA Chrome 扫描）

## 5. 发布流程与安全红线
- **Web + Server 生产发布**：人类确认后推 `origin/main` → 打 `deploy-vYYYY.MM.DD-N` tag 推至 `git@github.com:microvoid/bubai.git` → 自动跟踪 `.github/workflows/deploy-production.yml` 至 `success` 并核验 `https://bubai.app/healthz`。
- **iOS TestFlight**：打 `ios-v<version>-<build>` tag 推送触发云端 `macos-latest` 流水线。
- **CLI 发布 npm**：升 `apps/cli/package.json` 版本号并推 `cli-v<version>` tag。
- **凭证安全**：严禁泄露或提交 `.env`、`~/.bubai/config.json`、Token 或密钥；验收产物写入 `$BUBAI_OUTPUT_DIR`。
- **严禁访问操作系统钥匙串（永久红线）**：严禁在任何端、CLI、测试或脚本中访问/调用 macOS/iOS Keychain、`keyring`、`keytar`、`security` 钥匙串命令；所有 Chrome 自动化启动必须携带 `--use-mock-keychain --password-store=basic`（受 `tests/unit/no-keychain-access.test.ts` 约束）。
