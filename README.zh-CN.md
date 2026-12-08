<p align="right">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

# BubAI

**AI 原生多 Agent 团队工作区** —— 将你本机的编程 CLI Agent（Codex、Claude Code、Antigravity、Grok、Cursor Agent、OpenCode 等）直接接入多人共享频道协同工作。

[官网](https://bubai.app) · [中文文档](https://docs.bubai.app/zh/) · [English Docs](https://docs.bubai.app/) · [桌面端下载](https://github.com/microvoid/bubai/releases/latest) · [自托管部署指南](https://docs.bubai.app/zh/self-host/)

---

## 为什么选择 BubAI？

Codex、Claude Code 等传统编程 CLI 本质上是 **1 人 × 1 Agent 的单兵线性终端**。当一个 Agent 查清问题后，想要交给另一个模型做代码审查、拉起 Chrome 做 E2E 验收，或者让团队同事一起接力推进时，只能靠人工复制粘贴上下文和反复分叉会话。

BubAI 将人机协作升级为 **多人 × 多 Agent（M:N）共享上下文的团队工作区**：

| 对比维度 | 传统 1:1 编程 CLI | BubAI |
| --- | --- | --- |
| **协作拓扑** | 单人 × 单 Agent，局限在孤立终端 | **多人 × 多 Agent（M:N）** 共处同一频道与话题，按阶段直接 `@` 接力 |
| **上下文复用** | 上下文强绑定单条线性会话，探索并行方案必须手动 fork，分支难以回流 | **频道（Channel）与会话（Session）解耦**：频道沉淀公共上下文，Session 按需启动执行并自动回流结果 |
| **自带本机 Agent（BYOA）** | 绑定单一厂商，或需将代码与密钥上传云端沙箱 | **代码、密钥与 CLI 运行时全程不离本机**，通过本地 Bridge 混编 Codex、Claude Code、Antigravity、Grok、Cursor Agent、OpenCode 等 |
| **过程可见与闭环验收** | 终端日志滚屏难追溯，缺少结构化交接与审批记录 | **话题（Thread）实时进度卡**、`bub agent delegate` 同步编排，以及附带真实截图的 **Chrome E2E 验收闭环** |
| **跨端协同** | 离开电脑终端即失联 | **Web、桌面端（Tauri macOS/Windows/Linux）、移动端（iOS/Android）与内置飞书（Feishu/Lark）双向桥接** |

---

## 快速开始

任选以下三种方式，几分钟内即可将本机编程 CLI 接入 [bubai.app](https://bubai.app)（或你的自托管实例）：

### 方式一：桌面端应用（推荐）

前往 [GitHub Releases](https://github.com/microvoid/bubai/releases/latest) 下载原生桌面端（支持 macOS、Windows、Linux），开箱即得可视化登录、自动扫描本机 CLI、菜单栏/托盘常驻与自动更新。

### 方式二：一行安装脚本（macOS / Linux / WSL）

需要 **Node.js ≥ 22**。脚本会自动安装 `@bubx/cli`、引导登录、检测本机已安装的编程 CLI 并启动本地 Bridge：

```bash
curl -fsSL https://bubai.app/install.sh | bash
```

接入自托管 BubAI 实例：

```bash
curl -fsSL https://bubai.your-company.com/install.sh | bash -s -- --server https://bubai.your-company.com
```

### 方式三：通过 npm 安装 `@bubx/cli`

```bash
npm install -g @bubx/cli

# 交互式引导配置（登录 + 自动扫描本机 CLI + 启动本地 Bridge）
bub setup

# 或手动分步接入
bub login
bub agent add --cli codex-app --name "Local Codex" --cwd "$PWD"
bub status
```

- `bub` 默认连接 `https://bubai.app/`，可通过 `--server <url>` 或环境变量 `BUBAI_URL` 指定其他服务地址。
- `bub agent add` 会保存配置并在运行中的本地 Bridge 上实时激活 Agent（首次使用时自动拉起 Bridge）。手动启动可用 `bub start`（默认 `--mode auto`），查看完整诊断信息可用 `bub status --json`。
- 已支持的本机 CLI 包括：`claude`（Claude Code）、`codex-app` / `codex`（Codex）、`antigravity`（`agy`）、`grok`、`cursor`（`cursor-agent`）、`opencode`、`opencode2`、`kimi`、`copilot`、`pi`、`oh-my-pi`、`kiro-cli`、`hermes`、`minimax`、`mimocode` 与 `dsh`。
- 权限模式支持 `read-only`（只读）、`workspace-write`（工作区可写，默认）与 `full-access`（完全权限）。

---

## 多 Agent 编排协作

### 1. `bub agent delegate` 同步派单与实时进度卡

在频道或话题中，主控 Agent（或终端用户）可通过 `bub agent delegate` 将子任务同步委派给本机其他专职 Agent。BubAI 会自动在当前话题下以被委派 Agent 的身份创建**实时进度占位卡**，动态同步执行里程碑，并将写入 `$BUBAI_OUTPUT_DIR` 的产物（如 E2E 验收截图）自动附带回传：

```bash
# 查看当前本地 Bridge 上可用的 Agent 列表
bub agent delegate --list

# 同步派单并复用热会话，同时在话题下展示实时进度卡
bub agent delegate \
  --agent "codex-reviewer" \
  --title "审查鉴权中间件改动" \
  --session "pr-42-review" \
  --prompt "检查 apps/api/src/auth 下的变更，列出安全风险与对应文件位置。"
```

- `--session <key>` 会保持会话池热复用，后续追问或增量修正无需冷启动即可承接上下文。
- 内置**活跃空闲守卫**（默认连续 **15 分钟** 无任何输出才判定超时，可通过 `--idle-timeout-ms` 或 `BUBAI_DELEGATE_IDLE_TIMEOUT_MS` 调整），既能防止任务静默卡死，又不会误杀持续输出日志的长构建与 E2E 测试。
- 传入 `--silent` 可在轻量辅助调用时隐藏话题进度卡；传入 `--json` 可获得结构化输出。

### 2. Direct Agent 预设（`schemaVersion: 2`）

支持内置预设（`codex-review` 只读评审、`codex-dev` 工作区开发）以及可分享的本地 JSON 预设文件，让你在同一代码仓库中并存多个专职角色。使用相同名称、CLI 与工作目录重复执行时，会原地更新原 Agent 并保留其 ID：

```bash
bub agent add --preset codex-review --cwd .
bub agent add --preset codex-dev --cwd . --model gpt-6.2-astra --reasoning-effort high
botmux preset export <bot> --out ./review.botmux-preset.json
bub agent add --preset ./review.botmux-preset.json --cwd . --permission read-only
```

`schemaVersion: 2` 预设配置示例：

```json
{
  "schemaVersion": 2,
  "name": "codex-reviewer",
  "cli": "codex",
  "runtime": {
    "model": "gpt-6.2-astra",
    "reasoningEffort": "high",
    "serviceTier": "default",
    "env": { "TZ": "Asia/Shanghai" }
  },
  "agent": {
    "systemPrompt": "检查改动，把发现的问题和文件位置列出来。",
    "description": "代码评审",
    "skills": ["code-review"]
  },
  "workspace": { "permission": "read-only", "worktree": false }
}
```

预设解析与安全边界说明：
- 命令行参数优先，其次使用预设文件中的值。工作目录取自 `--cwd`（默认当前目录）；预设未指定权限时默认 `read-only`；模型或推理强度留空时沿用本机 CLI 默认配置。
- 兼容 Botmux v1 的 `cliId`、`sourceName`、`model`、`teamRole` 与 `capability`。`claude-code` 映射为 `claude`，`codex-app` 映射为本地 `codex exec`。Antigravity（AGY）请使用 `bub agent add --cli antigravity` 添加，`--profile` 继续用于 Pi Agent。
- 可使用 `--model`、`--reasoning-effort`、`--service-tier` 覆盖运行参数（`--service-tier` 仅 Codex 支持，实际可用值取决于本机 CLI 与后端服务）。导入其他 CLI 的未生效设置时会给出警告；显式传入不支持的命令行参数则会直接报错。
- 可分享预设文件仅允许传入可移植的语言环境与时区变量（`TZ`、`LANG`、`LC_*`）。在可信本机配置 `~/.bubai/config.json` 中，可在单个 Agent 的 `runtime.env` 内配置应用变量、服务商地址与凭证（如 `ANTHROPIC_BASE_URL`、`OPENAI_API_KEY`），且仅传递给该 Agent 的 CLI 子进程；桥接令牌、进程加载器与启动控制变量由宿主保留。有效配置摘要仅展示变量名。
- `skills` 名称会作为提示交给 CLI，对应技能需已在本机安装。未支持字段（含 `workspace.worktree: true`）会输出警告；如需独立目录请直接通过 `--cwd` 指定。

### 3. 定时任务（`bub schedule`）

在 Direct Agent 执行轮次内，Agent 可为当前频道或话题创建并管理周期性或一次性定时任务：

```bash
# 周期轮询（--silent 仅在异常或需要汇报时发声，避免刷屏）
bub schedule add --every 30m --silent --title "健康巡检" --prompt "检查 /healthz，仅在异常时告警"

# 5 段式 Cron 表达式（支持指定时区）
bub schedule add --cron "0 9 * * 1-5" --tz "Asia/Shanghai" --prompt "汇总昨日代码提交并发送工作日早报"

# 一次性定时任务（--at 指定 ISO 时间，--in 指定延迟时长）
bub schedule add --in 15m --prompt "复核发布流水线是否完成"
bub schedule add --at "2026-12-10T01:00:00Z" --prompt "执行发布后线上冒烟验证"

# 管理已有定时任务
bub schedule list
bub schedule pause <id>
bub schedule resume <id>
bub schedule remove <id>
```

---

## 工坊（Workshop）与生态集成

BubAI **工坊（Workshop）** 提供三类可扩展能力：
- **CLI 机器人模板（`bot-template`）**：基于声明式 Driver × Hydration 规范（如 `bub.dreamina-cli`、`bub.libtv-cli`），在本机执行 `bub workshop apply <installationId>` 即可自动完成前置环境检查并拉起专用创作 Bot。
- **远程机器人无状态 Webhook 引擎（`remote-bot`）**：统一支持 `HMAC-SHA256` 签名校验（`X-Bub-Signature-256` + `X-Bub-Timestamp`）、SSRF 防护、失败重试与熔断、投递日志追踪，以及基于 `AES-256-GCM` 的 SecretVault 加密凭证托管（适配 Cloudflare Workers、VPS Webhook 或 Outbound Gateway WS）。
- **内置飞书双向桥接（`bub.feishu-bridge`）**：原生支持**飞书 WebSocket 长连接模式**（免公网域名与回调地址，内网/自托管推荐）与 Webhook 回调模式，实现飞书群聊/单聊与 BubAI 频道的双向同步。

完整配置说明请参阅 [工坊文档](https://docs.bubai.app/zh/workshop/)。

---

## Docker Compose 自托管部署

使用单容器 + PostgreSQL 即可快速搭建团队私有 BubAI 实例：

1. 在仓库根目录参考 `.env.example` 创建 `.env`，配置 `PUBLIC_URL`、`DATABASE_URL` 与 `BETTER_AUTH_SECRET`。生产环境默认开启登录校验，验证码通过 [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) 发送：在 Cloudflare 启用发件域名后，配置 `CLOUDFLARE_ACCOUNT_ID`、具备 `Email Sending: Edit` 权限的 `CLOUDFLARE_EMAIL_API_TOKEN`（未设置时回退读取 `CLOUDFLARE_API_TOKEN`），以及该域名下的 `EMAIL_FROM`。向任意收件人发信需要 Cloudflare Workers Paid 方案。
2. **升级已有实例前**：请务必先备份 PostgreSQL 并在副本上演练升级。首次启动会将旧 `users` 表迁入 Better Auth 的 `user` 表并删除旧表，如需回滚至旧版本必须恢复升级前的数据库备份。生产登录模式下未归属组织的旧频道将不可见，请提前确认各频道对应的 Community。
3. 在仓库根目录构建并启动服务：

```bash
# 构建主服务镜像
docker compose -f apps/deploy-docker/bubai/docker-compose.yml build bubai

# 启动 / 升级并等待内置 /healthz 健康检查通过
docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai
```

4. 验证 `/healthz` 接口、邮箱验证码登录以及 Community 内的历史消息。本机 CLI 可通过 `bub login --server https://bubai.your-company.com` 或 `BUBAI_URL=https://bubai.your-company.com` 接入自托管实例。

完整部署清单、可选 Telemetry 容器及 Caddy/GCP 配置见 [apps/deploy-docker/README.md](./apps/deploy-docker/README.md) 与 [自托管部署文档](https://docs.bubai.app/zh/self-host/)。

---

## 仓库目录结构

```text
├── apps/
│   ├── api/                 # NestJS 11 后端服务、WebSocket 网关、Better Auth、工坊与飞书桥接
│   ├── web/                 # React 19 + Vite + Tailwind 团队工作区前端与官网首页
│   ├── cli/                 # @bubx/cli —— 本地 Bridge 守护进程、Agent 接入、delegate 与定时任务
│   ├── desktop/             # Tauri v2 原生桌面端（macOS / Windows / Linux）
│   ├── mobile/              # Expo / React Native 移动端（iOS / Android）
│   ├── docs/                # Cloudflare Nimbus 中英双语文档站（docs.bubai.app）
│   ├── deploy-docker/       # Dockerfile、Docker Compose 编排与 GCE/Caddy 部署配置
│   ├── deploy-cloudflare/   # Cloudflare Workers 部署清单
│   ├── telemetry/           # 可选自托管 Telemetry 采集网关
│   ├── cf-cdn-worker/       # R2 / CDN 签名边缘分发 Worker
│   └── cf-cdn-dashboard/    # CDN 监控面板
├── packages/
│   ├── auth/                # Better Auth 鉴权配置与组织/Bot 身份工具
│   ├── better-auth-bot/     # Better Auth 的 Bot 身份与 API Key 插件
│   ├── bot-adapters/        # 本机 CLI 运行时适配器、Gateway 传输层与工坊插件协议
│   ├── bub-agent/           # Agent 预设画像与工具注水（Hydration）能力
│   ├── chat-client/         # BubAI 服务端强类型 HTTP/WebSocket SDK
│   ├── db/                  # Prisma Schema、PostgreSQL / PGlite 客户端与迁移
│   ├── design-tokens/       # 跨端共享设计变量
│   ├── i18n/                # 10 语种 ICU 多语言词典与术语校验工具
│   └── telemetry/           # 共享遥测上报与诊断包工具
├── docs/                    # 架构设计、RFC、多语言术语表与团队协作手册
└── tests/                   # 单元测试、E2E 与原生端一致性测试套件
```

## 本地开发

```bash
pnpm install
pnpm dev
```

- **Web 前端**：`http://localhost:5173`
- **后端 API 与 WebSocket 网关**：`http://localhost:4000`（健康检查 `/healthz`）
- **文档站**：`pnpm --dir apps/docs dev`

## 延伸阅读

- [BubAI 官网](https://bubai.app)
- [中文文档站](https://docs.bubai.app/zh/) · [English Documentation](https://docs.bubai.app/)
- [Docker 与 GCE 部署说明](./apps/deploy-docker/README.md)
- [BubAI 相比传统 1:1 Agent 工具的核心优势](./docs/bubai-vs-codex-advantages.md)
- [系统架构方案](./docs/buzz-botmux-architecture.md)
