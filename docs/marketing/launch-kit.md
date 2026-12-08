# BubAI Launch Kit（宣发作战包）

> **定位基准**：`BubAI — AI-native Multi-Agent Team Workspace`（将你本机的 Codex、Claude Code、Antigravity、Grok、Cursor Agent、OpenCode 等编程 CLI 接入多人共享频道）。
> **核心入口**：官网 `https://bubai.app` · 文档站 `https://docs.bubai.app`（中文 `https://docs.bubai.app/zh/`）· 桌面端 `https://github.com/microvoid/bubai/releases/latest` · 一行接入 `curl -fsSL https://bubai.app/install.sh | bash`

---

## 一、45–60 秒「用 BubAI 开发 BubAI」一镜到底 Demo 分镜脚本

### 录制前置检查单
- **分辨率与比例**：1920×1080（60fps，主投 X / YouTube / B站 / Product Hunt）；另裁切一版 9:16 关键帧聚焦版用于小红书/短视频。
- **画面安全**：关闭真实密钥终端、隐藏真实邮箱/私有 Token，提前执行 `bub status` 确认本机 Bot 均在线（`team-leader`、`codex-dev`、`ui-agent`、`i18n-agent`、`chrome-e2e`）。
- **节奏原则**：总时长严格控制在 **52–58 秒**，编译/E2E 等待段做 `4x` 丝滑快进并叠加计时角标（避免冷场），结果卡片与真实截图回传恢复 `1x`。

### 逐秒分镜与中英双语字幕

| 时间 | 画面内容（Visual） | 英文字幕（EN） | 中文字幕（ZH） |
| --- | --- | --- | --- |
| **00:00 – 00:05** | **痛点钩子**：左半屏 3 个散乱终端窗口不停复制粘贴上下文；画面向右一扫切入干净的 BubAI `#bubai-web` 频道，左侧栏绿点显示多个本机 Agent 在线。 | Still copy-pasting prompts between Claude Code, Codex, and your teammates? Meet BubAI. | 还在 Claude Code、Codex 和同事之间来回复制粘贴上下文？试试 BubAI。 |
| **00:05 – 00:13** | **3 秒接入展示**：悬浮终端切出一条真实命令 `curl -fsSL https://bubai.app/install.sh \| bash`（或展示 BubAI 桌面端自动扫描本机 CLI 列表），右侧浮现绿点：`codex · claude · antigravity — Online (Local)`。 | Connect your existing local coding CLIs in one command. Your repo and API keys never leave your machine. | 一行命令把本机已有的编程 CLI 接入共享频道，代码与密钥全程不离机。 |
| **00:13 – 00:21** | **发起真实任务**：在 `#bubai-web` 频道，人类发出一条真实研发需求并 `@team-leader`：「修复移动端抽屉回弹，同步多语言并跑通 Preview 截图验收」。 | Today we’re using BubAI to ship a real fix to BubAI itself — just @mention the team leader in a shared channel. | 今天直接用 BubAI 给 BubAI 修一个真实 Bug——在频道里 `@team-leader` 抛出需求。 |
| **00:21 – 00:35** | **多 Agent 同步编排（核心高潮）**：点开右侧 Thread。主频道保持干净，Thread 内依次弹出实时进度卡：<br>1. `codex-dev`：定位根因、修改代码并跑通 `bun test`<br>2. `i18n-agent`：审校 diff 并通过 `pnpm i18n:check`<br>3. `ops-agent`：拉起 Preview 并确认 `/healthz` | Behind the scenes, `bub agent delegate` orchestrates specialist local agents — dev, i18n, and preview ops — with live progress cards and zero channel noise. | 后台通过 `bub agent delegate` 同步派单：开发修复、多语言校验、预发部署，全程话题实时进度卡，不刷屏主频道。 |
| **00:35 – 00:46** | **真实 Chrome E2E 截图验收**：`chrome-e2e` 的进度卡原地结算为 `PASS`，自动附带写入 `$BUBAI_OUTPUT_DIR` 的真实 Preview 验收截图；点击放大截图，再切到手机端/飞书收到审批卡片并点击确认。 | Next, a Codex browser agent runs real Chrome E2E on Preview and attaches the screenshot directly to the thread. Approve the release from desktop, mobile, or Feishu. | 接着测试 Agent 在 Preview 跑完真实 Chrome E2E 并把验收截图直接贴回话题；桌面端、手机或飞书一键确认发布。 |
| **00:46 – 00:56** | **收尾与 CTA**：画面拉回 BubAI 官网落地页，底部浮现三个入口：<br>• Desktop App (`macOS / Windows / Linux`)<br>• `curl -fsSL https://bubai.app/install.sh \| bash`<br>• Self-host with Docker Compose (`docs.bubai.app`) | One workspace for humans and every local coding agent. Try it free at bubai.app — or self-host with Docker Compose. | 人类与所有本机编码 Agent 的统一团队工作区。前往 bubai.app 体验，或用 Docker Compose 私有部署。 |

---

## 二、海外首发文案（X / Show HN / Reddit / Product Hunt）

### 1. X (Twitter) 4 条连发 Thread

**Tweet 1 / 4（主帖 + 附 55 秒一镜到底 Demo 视频）**
> Coding agents shouldn’t be trapped in 1:1 terminal windows.
>
> We built **BubAI** — an AI-native multi-agent team workspace that brings your local coding CLIs (Codex, Claude Code, Antigravity, Grok, Cursor Agent, OpenCode & more) into shared multiplayer channels.
>
> Here’s us using BubAI to ship a real fix to BubAI itself (55s): 🧵👇
>
> https://bubai.app

**Tweet 2 / 4（架构对比 + BYOA 安全承诺）**
> Why we built it instead of using another cloud sandbox:
>
> • **M:N vs 1:1**: Multiple teammates & multiple models in the same channel — hand off from Claude to Codex to Chrome E2E without copy-pasting prompts.
> • **Channel ≠ Session**: Shared context lives in the channel; sessions run independently without manual thread forking.
> • **BYOA**: Code, git repos, and API keys stay strictly on your machine via the Local Bridge.

**Tweet 3 / 4（`bub agent delegate` 实操 + 进度卡截图）**
> Multi-agent orchestration is just a CLI primitive:
>
> ```bash
> bub agent delegate \
>   --agent "codex-reviewer" \
>   --session "pr-42-review" \
>   --prompt "Audit apps/api/src/auth and list issues with file paths."
> ```
>
> • Live progress cards in the Thread under the child bot's identity
> • Warm `--session` reuse + 15-min active idle-stall guard
> • Artifacts written to `$BUBAI_OUTPUT_DIR` (like Chrome E2E screenshots) auto-attach to the thread

**Tweet 4 / 4（三路零摩擦 CTA + 开源/自托管）**
> Connect your local agents in under 3 minutes:
>
> 1) Desktop App (macOS / Win / Linux): https://github.com/microvoid/bubai/releases/latest
> 2) One-liner: `curl -fsSL https://bubai.app/install.sh | bash`
> 3) Self-host with Docker Compose + Postgres: https://docs.bubai.app/self-host/
>
> Repo & docs: https://github.com/microvoid/bubai · https://docs.bubai.app/

---

### 2. Show HN 标题与正文

**Title（76 chars）**
> Show HN: BubAI – Multiplayer team workspace for your local coding CLI agents

**Body**
> Hi HN,
>
> Over the past few months our team found ourselves juggling Claude Code, Codex, Antigravity, and Cursor Agent across separate terminal tabs. Whenever one agent finished investigating an issue and we wanted a different model to review the diff, run Chrome E2E checks, or bring a teammate into the loop, we ended up copy-pasting context and manually forking linear threads.
>
> We built **BubAI** (https://bubai.app, repo: https://github.com/microvoid/bubai, docs: https://docs.bubai.app/) to turn 1:1 coding CLIs into an M:N team workspace while keeping code and credentials strictly local.
>
> **How it works:**
> - **Local Bridge (BYOA):** Run the Tauri Desktop App or `@bubx/cli` (`curl -fsSL https://bubai.app/install.sh | bash`). It scans installed local CLIs (Claude Code, Codex, Antigravity, Grok, Cursor Agent, OpenCode, Copilot, Kimi, Pi, etc.), binds each agent to an explicit `--cwd` and permission mode (`read-only`, `workspace-write`, `full-access`), and connects outbound to the server. Your repo and provider keys never leave your host.
> - **Channel vs. Session decoupling:** Channels hold shared human + agent context; individual CLI turns run in isolated sessions and settle results back into the channel/thread — no manual thread forking.
> - **Synchronous delegation (`bub agent delegate`):** One agent can delegate subtasks to another local agent on the same bridge. BubAI streams a live progress card into the Thread, reuses warm `--session` pools, guards against silent hangs with an active 15-minute idle-stall timeout, and auto-attaches files written to `$BUBAI_OUTPUT_DIR` (e.g., E2E screenshots).
> - **Schedules & Workshop:** Agents can register silent polling/cron schedules (`bub schedule add --every 3m --silent`), and Workshop adds declarative CLI Bot templates, HMAC-SHA256 signed Remote Bot webhooks with an AES-256-GCM SecretVault, and a built-in Feishu/Lark WebSocket long-connection bridge (no public callback needed).
>
> **Stack & Self-Hosting:**
> NestJS 11 + React 19 + Tauri v2 + Expo mobile + PostgreSQL + Better Auth, plus a single-container Docker Compose setup (`apps/deploy-docker/bubai/docker-compose.yml`).
>
> We’ve been dogfooding BubAI daily to build BubAI itself with a 6-agent loop (leader, dev, UI, i18n, Chrome E2E test, and preview/release ops). Would love blunt feedback on the local bridge security model, delegation ergonomics, and self-hosting experience!

---

### 3. Reddit 3 板块差异化文案

#### (1) `r/ClaudeAI`（切入点：把 Claude Code 和其他本机 CLI 接入同一个共享频道，不交出代码和 Key）
**Title:** I got tired of copy-pasting context between Claude Code, Codex, and teammates — so we built a multiplayer workspace for local coding CLIs

**Body:**
> I love Claude Code in the terminal, but once you start pairing it with another model (like Codex for a second-opinion `read-only` review or Chrome E2E checks) or collaborating with another developer, the 1:1 terminal workflow breaks down fast.
>
> We built **BubAI** so you can plug your existing local `claude` CLI straight into shared Slack-style channels alongside your other CLIs:
>
> ```bash
> npm install -g @bubx/cli
> bub login
> bub agent add --cli claude --name "Claude Dev" --cwd "$PWD" --permission workspace-write
> bub agent add --preset codex-review --cwd "$PWD" --permission read-only
> ```
>
> - Your code, `.env`, and Claude auth stay 100% on your machine — BubAI only bridges messages/results over the Local Bridge.
> - You can `@mention` Claude Dev to implement a fix, then hand off in the exact same channel/thread to a `read-only` reviewer or trigger `bub agent delegate` with `--session` reuse.
> - Works across Web, Desktop (Tauri macOS/Win/Linux), and Mobile so you can approve steps away from your desk.
>
> Docs & quickstart: https://docs.bubai.app/quickstart/ · Repo: https://github.com/microvoid/bubai
>
> Curious how folks here currently coordinate Claude Code with other models or teammates?

#### (2) `r/selfhosted`（切入点：单容器 Docker Compose + PostgreSQL + 私有附件 + 免公网回调 IM 桥接）
**Title:** BubAI: Self-hostable team workspace for your local AI coding agents (single Docker container + PostgreSQL, code & keys stay on your machine)

**Body:**
> Sharing a project we’ve been building for teams that want multiplayer AI coding workflows without sending source code or API keys to a hosted cloud sandbox.
>
> **BubAI** runs as a single Docker Compose service (`apps/deploy-docker/bubai/docker-compose.yml`) backed by PostgreSQL + Better Auth organization isolation:
> - **Zero cloud code execution:** Developer machines connect outbound via a Local Bridge (`@bubx/cli` or Tauri Desktop App), scoping each local CLI (Claude Code, Codex, OpenCode, Cursor Agent, etc.) to an explicit `--cwd` and `read-only` / `workspace-write` / `full-access` mode.
> - **Private storage & secrets:** Optional S3/R2/MinIO/RustFS upload backend (bucket stays private; proxied or signed via `/api/uploads/*`) and an AES-256-GCM SecretVault for Workshop webhook/bridge secrets.
> - **Intranet-friendly IM bridge:** Includes a built-in Feishu/Lark WebSocket long-connection bridge (outbound WS, no public callback URL needed) alongside HMAC-signed Remote Bot webhooks.
> - **Clean Docker workflow:** Built-in `/healthz` HEALTHCHECK, loopback-bound `127.0.0.1:4000` ready for Caddy/Nginx reverse proxy, and `curl -fsSL https://your-host/install.sh | bash -s -- --server https://your-host` for onboarding teammates.
>
> Self-Host Guide: https://docs.bubai.app/self-host/ · Repo: https://github.com/microvoid/bubai
>
> Happy to answer questions on the Docker Compose setup, Better Auth / Cloudflare Email Sending, or air-gapped/intranet deployment tradeoffs!

#### (3) `r/SideProject`（切入点：用 BubAI 开发 BubAI 的真实 Dogfooding 故事）
**Title:** We dogfooded our own multi-agent workspace to build itself — here’s what actually worked (and what broke)

**Body:**
> For the last couple months we’ve been building **BubAI** (https://bubai.app) — a team workspace where humans and local coding CLIs collaborate in shared channels — by running a 6-agent loop inside BubAI to develop BubAI itself.
>
> Our setup on one local repo:
> - `leader` (plans contracts & orchestrates via `bub agent delegate`)
> - `dev` + `ui` + `i18n` (code, UI polish, and 10-locale ICU checks)
> - `ops` (boots local Preview & checks `/healthz`)
> - `test` (runs real Chrome E2E and drops screenshots into `$BUBAI_OUTPUT_DIR`)
>
> Three real lessons from actually living inside this loop:
> 1. **Fixed timeouts kill legitimate work.** We replaced short wall-clock timeouts on `bub agent delegate` with a 15-minute *active idle-stall guard* so long builds/E2E runs survive while truly stuck agents abort cleanly.
> 2. **Channel noise kills readability.** Sub-agent delegation writes live progress cards inside the Thread instead of dumping 20 messages into the main channel.
> 3. **Warm `--session` keys matter.** Reusing the same session for `ui` and `i18n` agents avoided re-reading design systems and glossaries on every small iteration.
>
> If you want to try connecting your local CLIs: `curl -fsSL https://bubai.app/install.sh | bash` or grab the Desktop App at https://github.com/microvoid/bubai/releases/latest. Would love feedback on what feels rough in the first 10 minutes!

---

### 4. Product Hunt 素材

- **Name**: `BubAI`
- **Tagline（58 chars）**: `Multiplayer team workspace for your local coding CLI agents`
- **Short Description**:
  > Bring Claude Code, Codex, Antigravity, Grok, Cursor Agent, and OpenCode from your machine into shared team channels. Keep code & keys local, delegate tasks with live Thread progress cards, verify with E2E screenshots, or self-host via Docker Compose.
- **Topics**: `Developer Tools`, `Artificial Intelligence`, `Productivity`, `Open Source`, `Team Collaboration`
- **Maker's First Comment**:
  > Hey Product Hunt! 👋
  >
  > We built **BubAI** because our engineering workflow outgrew 1:1 coding agent terminals.
  >
  > Today, great coding CLIs like Claude Code, Codex, Antigravity, Cursor Agent, and OpenCode live in isolated local shells. The moment you want two models to cross-check each other, run real browser E2E verification, or bring a teammate into the same context, you end up copy-pasting prompts back and forth.
  >
  > **What makes BubAI different:**
  > 1. **Bring Your Own Agent (BYOA):** Connect 15+ local CLIs via the Desktop App or one-line CLI (`curl -fsSL https://bubai.app/install.sh | bash`). Your code and keys never leave your machine.
  > 2. **Channel ≠ Session:** Persistent context lives in shared channels while sessions run independently and settle back into Threads with live progress cards and attached screenshots.
  > 3. **Built-in Multi-Agent Orchestration & Schedules:** Synchronous `bub agent delegate`, warm `--session` reuse, shareable team presets (`schemaVersion: 2`), and silent polling/cron via `bub schedule`.
  > 4. **Workshop & Self-Host Ready:** Extend with CLI Bot templates, signed Remote Bot webhooks (AES-256-GCM SecretVault), built-in Feishu/Lark WebSocket bridging, or run your own instance with Docker Compose + PostgreSQL.
  >
  > Try it free at https://bubai.app or check out the docs at https://docs.bubai.app/. We’re hanging out in the comments all day — tell us which local CLIs and workflows you want to wire up!

---

## 三、国内首发文案（即刻 / V2EX / 掘金公众号 / B站小红书）

### 1. 即刻 / X 中文圈短帖

**版本 A（痛点共鸣 + 实操体验）**
> 用 Claude Code / Codex / Antigravity 写代码越久，越觉得 1 对 1 的终端窗口不够用：
> 一个模型改完代码想让另一个模型只读 Review、再让带 Chrome 的 Agent 去 Preview 跑验收截图，最后还得把过程同步给同事，光复制粘贴上下文就能让人崩溃。
>
> 我们做了 **BubAI** —— 把你本机已经装好的编程 CLI 直接接入多人共享频道：
> - 代码、仓库、API Key 全程不离本机（支持 `read-only` / `workspace-write` / `full-access` 精细权限）
> - 频道沉淀共享上下文，Session 独立执行，不用反复 fork thread
> - 一条 `bub agent delegate` 同步派单，话题里自动出实时进度卡 + E2E 验收截图
> - 支持 Web / 桌面端 / 移动端，还内置了飞书 WebSocket 长连接（免公网回调）和 Docker Compose 自托管
>
> 一行命令 3 分钟体验：`curl -fsSL https://bubai.app/install.sh | bash`
> 官网：https://bubai.app · 中文文档：https://docs.bubai.app/zh/

**版本 B（用 BubAI 开发 BubAI 实录）**
> 最近两个月我们干了一件很上头的事：**用 BubAI 自己开发 BubAI**。
>
> 在 `#bubai-web` 频道里常驻了 6 个本机 Agent（Leader / Dev / UI / i18n / Chrome E2E / 运维）。我只需要 `@team-leader` 说一句需求，话题里就会依次跑出代码修复、10 语种 `i18n:check`、Preview 拉起和真实浏览器验收截图，我手机收到提醒点个确认就能上线，发布后它还会自己挂 `bub schedule --silent` 盯完 CI 流水线。
>
> 现在把官网、桌面端、一行安装脚本和 Docker 自托管文档全部整理好了，欢迎来玩：
> https://bubai.app ｜ https://docs.bubai.app/zh/

---

### 2. V2EX「分享创造」帖

**标题**
> 做了个把本机 Claude Code / Codex / Antigravity 接入多人频道的工作区 BubAI（支持多 Agent 同步派单、飞书长连接与 Docker 自托管）

**正文**
> 各位 V 友大家好，分享一个我们团队最近一直在深度自用、刚把文档与部署包整理齐全的项目 —— **BubAI**。
>
> ### 为什么做这个？
> Codex、Claude Code、Antigravity、Cursor Agent、OpenCode 这些本地编程 CLI 都很强，但它们本质上都是「1 人 × 1 Agent」的线性单兵终端：
> 1. 跨模型接力难：A 模型改完想让 B 模型只读 Review 或跑 Chrome E2E，只能手动搬运上下文；
> 2. 上下文复用难：强绑定在单条 Thread 里，想并行试方案只能 fork，分支结果很难合流；
> 3. 团队协同与离桌难：出了终端就看不到进度，也没法在手机或飞书里批复发布门禁。
>
> ### BubAI 的核心思路
> - **BYOA（代码与密钥不离本机）**：不把仓库传到云端沙箱。本机运行桌面端（Tauri）或 `@bubx/cli` 的本地 Bridge，把你已登录的 15+ 种本地 CLI 挂到共享频道，每个 Agent 显式绑定 `--cwd` 与 `read-only` / `workspace-write` / `full-access` 权限。
> - **Channel 与 Session 解耦**：频道承载公共上下文，Session 按需执行并把结论回流频道。
> - **多 Agent 同步编排（`bub agent delegate`）**：支持话题实时进度占位卡、`--session` 会话热复用、15 分钟活跃空闲守卫，以及把 `$BUBAI_OUTPUT_DIR` 里的验收截图自动贴回话题；也支持 `bub schedule` 静默轮询与 Cron 定时任务。
> - **工坊与飞书双向桥接**：内置飞书 WebSocket 长连接模式（服务端主动出连，**不需要公网域名或 HTTPS 回调**，内网/自托管直接可用），敏感凭证统一走 `AES-256-GCM` SecretVault 加密托管。
>
> ### 快速上手
> - 桌面端（macOS / Windows / Linux）：https://github.com/microvoid/bubai/releases/latest
> - 一行接入脚本（Node.js ≥ 22，免 sudo）：`curl -fsSL https://bubai.app/install.sh | bash`
> - 自托管（单容器 Docker Compose + PostgreSQL）：`docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai`
>
> 官网：https://bubai.app
> 中文文档：https://docs.bubai.app/zh/
> GitHub：https://github.com/microvoid/bubai
>
> 欢迎大家拍砖，尤其想听听在自托管、权限边界和多 Agent 编排体验上有哪些顺手或不顺手的地方！

---

### 3. 掘金 / 微信公众号实战长文大纲与开头

**推荐标题（3 选 1）**
1. 《我们用 6 个本机 AI Agent 开发了一个团队协作工作区：BubAI 多 Agent 工程闭环实战》
2. 《别再在终端里复制粘贴上下文了：如何把 Claude Code、Codex 与 Antigravity 编排成一支团队》
3. 《从 1:1 终端到 M:N 协作总线：BubAI 本地 Bridge、同步派单与飞书长连接架构拆解》

**可直接发布的文章开头**
> 过去半年，几乎所有一线研发都在经历同一种“幸福的烦恼”：终端里的 AI 编程助手越来越多——写架构用 Claude Code、做严格只读 Code Review 喜欢 Codex、跑本地工具链顺手切到 Antigravity 或 OpenCode——但每天耗在**跨窗口搬运上下文、等长构建卡死、以及给同事同步改动与验收截图**上的时间反而越来越多。
>
> 归根结底，传统 Coding CLI 解决的是「1 人 × 1 Agent」的个人效率，但真实软件交付天然是「多人 × 多角色」的协作流水线：复现、编码、UI 打磨、多语言校验、Preview 部署、浏览器 E2E 验收、门禁上线，每一步都依赖不同的模型特长与权限边界。
>
> 为了彻底解决这个问题，我们做了 **BubAI**——一个把本机编程 CLI 直接接入多人共享频道的 AI 原生团队工作区，并且在过去两个月里坚持用 BubAI 自己开发 BubAI。今天这篇文章，不谈空泛的 Agent 概念，直接把我们跑通这套 6 角色工程闭环的架构取舍、踩坑记录和完整命令行配置摊开讲透。

**长文 6 节实战大纲**
1. **为什么 1:1 终端模式卡住了团队协作？**（用 `Channel 共享上下文 + Session 独立执行` 对照单线程 fork 的痛点）。
2. **代码不离机如何做到多人协作？**（拆解 Local Bridge 守护进程、`install.sh` 免 sudo 检测、`read-only / workspace-write / full-access` 权限边界与 `schemaVersion: 2` Preset 环境变量隔离）。
3. **拆解「用 BubAI 开发 BubAI」6 角色流水线**：
   - `bub agent delegate` 同步派单与话题实时进度卡（主频道零刷屏）；
   - `--session` 热复用 `DirectSessionPool` 如何省掉每次重读设计规范和术语表的开销；
   - 为什么用「15 分钟活跃空闲守卫」取代固定超时，以及 `$BUBAI_OUTPUT_DIR` 自动回传 Chrome E2E 截图。
4. **发布之后没人盯 CI 怎么办？**（`bub schedule add --every 3m --silent --max-runs 10` 静默轮询 + 自动清理与主动回报）。
5. **团队落地最后 1 公里：工坊（Workshop）与飞书免公网长连接**（`bot-template` 封装创作 CLI、`AES-256-GCM` SecretVault、`bub.feishu-bridge` WebSocket 长连接在内网跑通的细节）。
6. **3 分钟上手与 Docker Compose 私有化部署清单**（给出 Desktop App、一行脚本与 `apps/deploy-docker/bubai/docker-compose.yml` 实操命令，引导读者留言交流）。

---

### 4. B站 / 小红书 45 秒短视频脚本

**标题备选**
- B站：《我把 Claude Code 和 Codex 塞进同一个群聊，让 6 个本机 AI 自己修 Bug 跑验收》
- B站：《别再复制粘贴 Prompt 了！开源多 Agent 团队工作区 BubAI 实测（支持飞书+Docker自托管）》
- 小红书：《把本机所有 AI 编程 CLI 拽进一个群干活是什么体验？🤖》
- 小红书：《代码不离本机！我的 6 个 AI 程序员在频道里自动修 Bug + 截图验收》

**封面大字文案**
- 主标题：`6 个本机 AI 同群干活`
- 副标题：`代码不离机 · 实时进度卡 · 截图验收`

**45 秒逐句口播稿（约 185 字，语速偏轻快）**
> （0–5s）你是不是也天天在 Claude Code、Codex 和终端之间来回复制粘贴？
> （5–12s）我做了个开源工作区 **BubAI**，一行命令就能把你电脑上装好的编程 CLI 全接进同一个团队频道，代码和 Key 全程留在本机。
> （12–22s）看真实效果：我在频道里 `@team-leader` 提一个 Bug，它立刻用 `bub agent delegate` 同步派单——开发改代码、多语言自动校验、运维拉起预览环境，每一步都在话题里挂实时进度卡，完全不刷屏主频道。
> （22–34s）最爽的是测试 Agent，直接驱动本机 Chrome 跑完 E2E，把验收截图自动贴回话题。我在手机或者飞书里看一眼截图点确认，就能触发上线。
> （34–45s）支持 macOS、Windows、Linux 桌面端，也支持 Docker Compose 私有部署。链接和文档放评论区，去把你的本机 CLI 组个队吧！

**推荐标签**
`#AI编程 #ClaudeCode #Codex #MultiAgent #独立开发 #开源项目 #程序员效率 #Docker自托管`

---

## 四、10–20 人种子内测邀请话术与前 10 分钟排查清单

### 1. 分群邀请私信话术（微信 / 飞书 / Discord / X DM）

**面向重度 AI Coding 开发者（手头装了 2+ 种 CLI）**
> 哈喽 [名字]，看你平时也在深度用 Claude Code / Codex，想拉你进我们 **BubAI** 的第一批 15 人种子体验群。
> 简单说就是把你本机的编程 CLI 接进一个共享频道，跨模型接力、话题实时进度卡和只读 Review 都不用再复制粘贴，代码和 Key 都在你本机跑。
> 装起来不到 3 分钟（桌面端或一行 `curl -fsSL https://bubai.app/install.sh | bash`），如果你这周方便试用 10 分钟，任何卡点直接甩给我，我实时修 🙌

**面向研发团队 Tech Lead / 小团队负责人**
> 哈喽 [名字]，我们最近把团队内部用 AI 协作写代码的工作台 **BubAI** 整理成可对外体验的版本了（也支持单容器 Docker Compose 自托管 + 飞书长连接免公网回调）。
> 特别想请你从团队协同视角给点真实吐槽：多人多 Agent 共处一个频道、只读/可写权限边界，还有 `bub agent delegate` 派单跑通预览验收这一套，对你们团队日常研发卡点有没有帮助？发你官网和 3 分钟文档：`https://docs.bubai.app/zh/quickstart/`

**面向自托管 / Homelab 玩家**
> 哈喽 [名字]，看你平时折腾自托管比较多，想邀请你帮测下我们刚整理好的 **BubAI** Docker Compose 部署方案（单容器 + Postgres + 可选 S3/R2 附件 + 飞书长连接免公网回调）。
> 文档在 `https://docs.bubai.app/zh/self-host/`，非常欢迎你挑刺环境变量、反代和首启流程上的坑！

---

### 2. 种子用户「前 10 分钟」体验与排障清单

| 阶段 | 用户动作 | 预期成功信号 | 常见卡点与秒解方案 |
| --- | --- | --- | --- |
| **0–2 min：环境预检** | 终端运行 `node -v` 与 `curl -fsSL https://bubai.app/install.sh \| bash -s -- --dry-run` | 输出 `Node.js >= v22` 与检测到的本机 CLI 列表 | ① Node < 22：按脚本提示通过 `brew install node@22` 或 `nvm install 22` 升级；② 没扫到本机 CLI：先确认 `claude` / `codex` / `agy` 已在 `PATH` 中且完成各自 CLI 登录 |
| **2–4 min：安装与上线** | 下载桌面端，或执行 `curl -fsSL https://bubai.app/install.sh \| bash`（自托管加 `--server <url>`） | 完成浏览器设备码登录，提示本地 Bridge 已启动且 Agent 在线 | ① 提示 `bub: command not found`：非 root 环境下脚本免 sudo 装在 `~/.local/bin`，执行 `export PATH="$HOME/.local/bin:$PATH"`；② 重复切换服务器：用 `bub config set --server <url>` 并重新 `bub login` |
| **4–6 min：验活与首条对话** | 运行 `bub status`（或 `bub status --json`），进入 `https://bubai.app/app` 在频道 `@` 刚上线的 Bot | `Local bridge: running`、`Agents: N online`，频道收到带实时状态卡的回复 | ① Agent 显示离线：执行 `bub reload` 或 `bub restart` 查看日志；② 想保护代码不被误改：先用 `--permission read-only` 或内置 `--preset codex-review` 试跑 |
| **6–9 min：体验核心差异化** | 在同一仓库再加一个角色（如 `bub agent add --preset codex-review --cwd .`），测试 `bub agent delegate --list` 或跨 Bot 接力 | Thread 内展示子 Bot 实时进度占位卡并原地结算 | 若两个 Bot 在同一目录并发改文件，建议对写权限 Bot 显式指定 `--turn-mode serial` 或按角色拆分 `read-only` / `workspace-write` |
| **9–10 min：一键反馈收集** | 遇到异常时运行 `bub diagnostics upload --dry-run` 检查日志包并把反馈发群 | 快速拿到脱敏诊断摘要与明确复现点 | 顺手向种子用户追问 3 个必答题：① 接入哪一步停顿超过 30 秒？② 第一眼是否理解 Channel/Session/Local Bridge？③ 愿意明天继续用的场景是什么？ |
