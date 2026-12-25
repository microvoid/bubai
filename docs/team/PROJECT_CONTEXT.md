# BubAI 项目画像（Team Context）

> 供 BubAI 团队核心三角色（`leader` / `dev` / `test`）及专职 E2E 机器人（`bubai-e2e-bot`）共享的项目事实基准（原可选旧角色手册已归档至 `docs/archive/team/`）。顶层六条铁律与每次迭代双门禁见根目录 `AGENTS.md`。

## 1. 仓库与架构速查
- **仓库根目录**：`/Users/bytedance/Projects/github/bubai`
- **包管理与构建**：`pnpm@11.13.0` + `turbo` + `bun`（测试） + `Node >= 22`（运行）
- **线上入口**：`https://bubai.app` · 健康检查：`https://bubai.app/healthz`
- **历史 RFC 归档**：`docs/archive/`（代码与集成测试为唯一真源，不再维护长篇 RFC）

| 目录 | 职责 |
|---|---|
| `apps/api` | 后端 API + WebSocket Gateway（NestJS / PostgreSQL / PGlite / Prisma，单文件 ESLint 上限 400 非空行）；集成 Better Auth、官方 LLM 网关与配额策略（Free 10 / Pro 50 / Ultra 200 席位 + 小时/月 Token 双窗口配额） |
| `apps/web` | Web 前端（React 19 + Vite + Tailwind，默认 `http://localhost:5173`，含官方 AI Token 配额/官方 Bot 状态与 Workshop IM 桥接配置） |
| `apps/cli` | `@bubx/cli`（`bub` 命令行、本地 bridge daemon、`bub agent delegate`、`bub im chats/send`、`bub login`/`setup` 自动创建官方默认 Pi Bot、活动感知平滑重启 `bub restart`、配额自动 `fallbackRuntime`） |
| `apps/desktop` | macOS Tauri v2 桌面端（WebView 复用 `apps/web/dist` + Rust 托盘/菜单直接内嵌 `packages/i18n/locales/*/desktop.json`；登录后幂等拉起官方默认 Bot） |
| `apps/mobile` | React Native / Expo 移动端（本地凭据与缓存统一使用应用私有 `expo-sqlite/kv-store`，对齐 `packages/design-tokens` 与 `.impeccable.md`） |
| `apps/docs` | 文档站（Astro 7，`https://docs.bubai.app`，中英双语） |
| `apps/telemetry` | 遥测采集与查询服务（Cloudflare Workers Serverless：Analytics Engine + D1 v2 + R2 归档） |
| `apps/cf-cdn-worker` / `apps/cf-cdn-dashboard` | 私有 R2 双 CDN 分发 Worker 与管理面板 |
| `apps/deploy-cloudflare` / `apps/deploy-docker` | Cloudflare Workers 与 Docker/GCE 生产部署配置 |
| `packages/auth` / `packages/better-auth-bot` / `packages/better-auth-llm-gateway` | Better Auth 核心、Bot 认证与可拓展官方 LLM 网关/原子 Token 配额插件 |
| `packages/bub-agent` | `@bubx/agent`，可嵌入官方 Pi Agent 运行时（默认 `workspace-write` 高权限本地工具） |
| `packages/bot-adapters` | Direct CLI / Gateway / Webhook 运行时与适配器（默认关闭本地空闲强杀 `DEFAULT_TURN_IDLE_TIMEOUT_MS = 0`，由服务端心跳超时兜底僵尸回合） |
| `packages/i18n` | `@bubai/i18n` 词典内核（Tier-1：`en` + `zh-CN` 强制完整；Tier-2 8 语种构建期自动回退补齐；`desktop` 全 10 语种强制完整） |
| `packages/design-tokens` / `packages/telemetry` / `packages/chat-client` / `packages/db` | 跨端设计 Token、遥测 SDK、BubAI HTTP/WS SDK 与 Prisma DB Schema |

## 2. 支持分级（聚焦核心体验）
- **Tier-1（发版必保）**：CLI 运行时 `antigravity`、`codex-app`、`claude`、官方内置 Pi Bot（`BubAI Official (DeepSeek)`）；IM 桥接 `bub.feishu-bridge`（默认话题回复 `reply_in_thread`、支持受控主动外发 `bub im chats/send`）。
- **Community / Best-effort**：其余 CLI 适配器（`grok`/`cursor`/`kimi` 等）与 Slack/Telegram 桥接示例。

## 3. 确定性运维脚本（优先于 LLM 运维委派）
- **开发机部署**：`scripts/ops-devbox-deploy.sh [git-ref]`（默认 `origin/main`，隔离 worktree → rsync 保留 `.data`/`.env.devbox` → 构建重启 → `/healthz` 与入口资源验活；支持 `--dry-run`）
- **本机 CLI 升级与多环境平滑重启**：`scripts/ops-upgrade-local-bub.sh [--version <ver> | --from-local-dist <path>]`（同步重启 `~/.bubai` 与 `~/.bubai-dev`，默认走活动感知排空、不设硬编码 1h 超时）
- **团队配置与 Bot 漂移审计**：`node scripts/ops-sync-team.mjs [--dry-run | --apply]`（检测重复 Bot、缺失 `fallbackRuntime`/`reasoningEffort`、`--timeout-ms` 硬编码与过时 15 分钟空闲文案残留，以及 `bubai-team-*` / `bubai-e2e-bot` `systemPrompt`/`description` 漂移）
- **独立 `origin/main` 全量 E2E**：`~/.bubai/scripts/run-e2e-origin-main.sh`（在独立干净 worktree 中安装、构建并执行 `pnpm test:e2e`，供 `bubai-e2e-bot` 专职调用）

## 4. 常用研发与验证命令
- **一键防自嗨/防漂移机检（每次迭代与合入前必跑）**：
  - `pnpm check:ship`（串起 `ops-sync-team --offline`、`i18n:check`、零钥匙串、headless Chrome 隔离、静态无障碍、进度卡/交付物条去仪式感回归、API lint 及分支 Diff 膨胀/测试配对体检）
- **多语言检查**：
  - 日常开发（Tier-1 快速通道）：`pnpm --filter @bubai/i18n build && pnpm i18n:check`
  - 发版前全 10 语种严格检查：`pnpm i18n:check --strict-all-locales`
- **构建与类型检查**：
  - `pnpm --filter '@bubai/api...' build`（跑 API `contract.spec.ts` 前必先构建 `apps/api/dist/main.js`）
  - `pnpm --filter @bubai/api lint`（含 ESLint `max-lines` + 架构依赖检查 `depcruise`）
  - `pnpm --filter @bubai/better-auth-llm-gateway typecheck && pnpm --filter @bubx/agent typecheck && pnpm --filter @bubx/bot-adapters typecheck && pnpm --filter @bubx/cli typecheck && pnpm --filter @bubai/web typecheck`
- **测试套件**：
  - `pnpm test`（API 含真实 PGlite 集成测试 + `packages/bub-agent` / `packages/bot-adapters` / `packages/chat-client` + 核心红线单测）
  - `pnpm --filter @bubai/better-auth-llm-gateway test`（独立网关与真 PGlite 原子配额测试）
  - `bun test tests/unit/no-keychain-access.test.ts tests/unit/headless-chrome-isolation.test.ts tests/unit/accessibility-static.test.ts`（钥匙串 / headless Chrome 隔离 / 静态无障碍守门）
  - `pnpm test:e2e`（全量真 Chrome E2E）；`pnpm test:e2e:a11y`（发版前 / 重大 UI 改版的全量 WCAG 2.1 AA Chrome 扫描）

## 5. 发布流程与安全红线
- **Web + Server 生产发布 & CLI 补丁发版**：S/M 级低风险小改动与常规修复（无破坏性 DB 迁移/核心安全计费大改，且 `pnpm check:ship`、相关真实集成测试与 `pnpm i18n:check --strict-all-locales` 全绿）可直接推 `origin/main` → 打 `deploy-vYYYY.MM.DD-N` tag（及按需升 `apps/cli/package.json` 打 `cli-v<version>`）推至 `git@github.com:microvoid/bubai.git` → 自动跟踪 `.github/workflows/deploy-production.yml` 至 `success` 并核验 `https://bubai.app/healthz`；L 级大改或破坏性迁移仍须人类确认。
- **高风险发版 Tag（必经人类确认）**：iOS TestFlight（`ios-v<version>-<build>`）、macOS Desktop（`desktop-v<version>`）、Telemetry Worker（`telemetry-v<version>`）、CF CDN（`cf-cdn-worker-v*` / `cf-cdn-dashboard-v*`），以及 L 级变更的 `deploy-v*` / `cli-v*`。
- **凭证安全**：严禁泄露或提交 `.env`、`~/.bubai/config.json`、Token 或密钥；验收产物写入 `$BUBAI_OUTPUT_DIR`。
- **零钥匙串 + Headless Chrome 隔离 + Chrome 归口（永久红线）**：
  - 严禁在任何端、CLI、测试或脚本中访问/调用 macOS/iOS Keychain、`keyring`、`keytar`、`security` 钥匙串命令；
  - 所有自启 Chrome 自动化必须携带 `--use-mock-keychain --password-store=basic`（`tests/unit/no-keychain-access.test.ts`）与 `--disable-extensions --disable-background-networking`（`CHROME_HEADLESS_ISOLATION_ARGS`，`tests/unit/headless-chrome-isolation.test.ts`）；
  - 凡需交互式操作真实 Chrome / 复用用户已登录浏览器，统一归口 `bubai-team-test`（`codex-app`），严禁 `antigravity` 自行手搓 `DevToolsActivePort` / CDP 脚本。
