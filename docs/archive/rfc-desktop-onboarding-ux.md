# RFC: BubAI Desktop 首次安装引导（Onboarding UX & 技术方案）

- **状态**：Draft / Ready for Review
- **关联文档**：[rfc-bubai-desktop.md](./rfc-bubai-desktop.md)
- **目标范围**：`apps/desktop`（Rust 探测与导入命令）、`apps/web`（首次引导向导 UI）、`apps/cli`（私有 `_desktop` 协议扩展）
- **更新日期**：2026-12-03

---

## 1. 背景与目标

BubAI Desktop 已经具备内置 `@bubx/cli` Sidecar、私有凭据文件 `credentials.json`（0600 权限，禁止访问操作系统钥匙串）凭证管理、本地 Agent / Botmux 托管面板等底座能力，但新用户或老 BubCLI 用户**首次安装并登录 Desktop** 时仍面临冷启动断层：

1. **老 BubCLI 用户**：终端里已经通过 `bub agent add` 创建过 Bot，安装 Desktop 后不知道该如何衔接，容易重复创建或与终端 `bub` 进程冲突；
2. **新用户**：不知道本机已安装了哪些 BubAI 支持的 Adapter（Codex / Claude Code / Antigravity (AGY) / Grok / Pi / Cursor / OpenCode / Botmux 等），需要手动进设置逐个摸索配置；
3. **项目组织冷启动**：用户已在 Codex / Claude / AGY 中长期维护若干核心项目，但进入空工作台后仍需手工建频道/分组并逐一拉 Bot。

本 RFC 定义一套 **60 秒可闭环、随时可跳过、可从设置重新触发** 的首次启动引导（Onboarding Wizard），解决上述 3 个冷启动问题。

---

## 2. 参考对比：Codex App 与 Codex CLI 的处理方式

在设计 BubAI Desktop 与 BubCLI 的衔接机制之前，我们先对照 OpenAI **Codex Desktop App 与 Codex CLI** 在 macOS 上的工程与交互实践（结合本机 `~/.codex/` 实际结构与官方行为）：

### 2.1 Codex App & Codex CLI 怎么做

| 维度 | Codex App + Codex CLI 做法 | 本机实证与细节 |
| :--- | :--- | :--- |
| **配置与认证共享** | **单一事实源（Shared `~/.codex/`）**：App 与 CLI 共用 `auth.json`（带 `auth.json.lock` 锁）、`config.toml`（默认模型、MCP、沙箱策略、信任项目）、`sessions/` 与 `.codex-global-state.sqlite`（带 `.sqlite-maintenance.lock`）。 | 从 CLI 切到 App 无需重新登录、无需手动迁配置，历史线程与项目天然互通。 |
| **首次引导心智** | **极简 3 步**：登录 → 选择/确认本地工作目录（Git 仓库）→ 明确权限/审批级别（`Suggest` / `Auto-Edit` / `Full-Auto`）。 | 首次打开即可直接派活，不被繁杂表单劝退。 |
| **项目与会话结构** | **1 个项目文件夹 → 多个并行 Thread（可选 Git Worktree）**；项目根目录的 `AGENTS.md` 作为跨 CLI / App 的共享记忆。 | 项目记录写入 `~/.codex/config.toml` 的 `[projects."<path>"]`；但长期使用后会沉淀大量一次性目录（如 `~/Documents/Codex/YYYY-MM-DD/<slug>`）。 |
| **CLI 与 App 分工** | 终端 CLI 负责轻量单次命令与脚本；桌面 App 作为多 Agent 并发编排的 Command Center。 | 两者通过锁文件协调状态，不互相破坏配置。 |

### 2.2 对 BubAI Desktop 的设计启发与关键取舍

BubAI 与 Codex 有两个**本质差异**：
1. **多服务器 & 多账号**：Codex 只连官方单一后端，可以直接共享全局 `~/.codex/`；BubAI 支持切换私有/本地 `SERVER_URL` 和多账号，因此 Desktop 将运行时 profile 隔离在 `<AppData>/bridge/<server-and-account-hash>/` 下，**不能粗暴覆盖 `~/.bubai/config.json`**。
2. **多 Adapter 聚合**：BubAI 同时驱动 Claude Code、Codex、Antigravity (AGY)、Grok、Pi、Botmux 等多个客户端，且拥有**多人/多端同步的 Workspace 侧边栏（Channel + Channel Group）**。

因此，BubAI 采用「**借鉴 Codex 的零摩擦发现体验 + 保留多端/多服隔离安全边界**」的折中方案：

1. **借鉴 Codex「零感知发现」**：首次登录时只读扫描 `~/.bubai/config.json` 与本机运行中的 `bub` daemon，直接呈现已有 CLI Bot；匹配当前 `SERVER_URL` 的 Bot 支持一键「**导入并由 Desktop 接管**（平滑停止原 CLI daemon，保留原配置不丢失）」或「**保持终端 BubCLI 独立运行**」，绝不静默抢占。
2. **借鉴 Codex「默认权限显性化」**：在初始化本机 Adapter Bot 时，默认采用安全的 `workspace-write` 权限（与现有 `apps/cli/src/desktop.ts` 一致）并清晰告知用户，后续可在设置调整。
3. **规避历史目录噪音（实证驱动）**：实测本机 `~/.codex/config.toml` 中混有大量按日期生成的临时会话目录，`~/.claude/projects/` 中混有大量 `-cache-botmux-session-tmp-*` 临时工作目录。因此**绝不能全自动为所有历史目录建 Channel Group**，必须经过严格过滤并由用户勾选确认。

---

## 3. 核心评估：是否根据 Codex / Claude / AGY 项目创建 Channel Group？

**评估结论：不建议全自动静默创建；建议作为引导最后一步的「智能推荐 + 可选创建」，默认采用「1 个统一分组（`本地项目`）+ 每项目 1 个频道」，并提供开关切换为「每项目 1 个独立 Channel Group」。**

| 评估维度 | 详细分析 | 落地方案 |
| :--- | :--- | :--- |
| **数据源可行性** | • Codex：`~/.codex/config.toml` 的 `[projects."<path>"]`<br>• Claude Code：`~/.claude/projects/`（目录名反解或读 session cwd）<br>• AGY：`~/.gemini/antigravity/` 最近 workspace 记录 | Rust 层提供只读命令 `bridge_discover_local_projects()`，多源聚合去重并标注来源标签（如 `Claude, Codex, AGY`）。 |
| **噪音过滤规则** | 原始记录常包含 20~50+ 个一次性目录、缓存目录、已删除路径。 | 强制过滤条件：<br>1. 目录仍存在且可读；<br>2. 排除 `/tmp`、`/var`、`~/.cache`、`*botmux-session-tmp*`、`~/Downloads`、`~/Documents/Codex/YYYY-MM-DD/*` 等临时路径；<br>3. 仅保留包含 `.git` 的真实代码仓库；<br>4. 按目录/会话最近修改时间倒序，仅推荐最近 30 天内活跃的 **Top 3~5 个**。 |
| **Channel vs Channel Group 粒度** | BubAI 侧边栏（`ConversationSection` / `ch.groupId`）中，**Channel Group** 代表大项目/业务域（下挂 `#bubai-desktop`、`#bubai-api` 等多个子频道）。若 1 个项目初始只有 1 个频道，直接建多个独立 Group 会导致侧边栏层级偏深、空旷。 | 提供显式二选一，配实时侧边栏预览：<br>• **默认推荐**：创建 1 个 `📁 本地项目` 分组，每个勾选项目建 `#<repo-name>` 频道；<br>• **可选模式**：每个勾选项目建 1 个独立 `📁 <repo-name>` Channel Group（内含 `#general` 默认频道）。 |
| **多端/团队防重复与防污染** | 同一用户多台 Mac 登录，或新成员加入团队共享 Workspace 时，自动建分组易产生重复或污染公共侧边栏。 | 1. 按名称与当前 Workspace 已有 `channels` / `sidebarGroups` 做去重检测（已存在则标灰提示「已存在」并跳过创建）；<br>2. 若当前 Workspace 已有较多成员（非个人空间），该步骤默认**全部不预勾选**，仅按需手动勾选。 |

---

## 4. 首次安装引导 · 完整流程与 UX 线框图

### 4.1 触发与退出规则

- **触发时机**：仅在 `isTauriDesktop() === true`、用户完成登录进入 Workspace、且本地配置未标记当前 `(serverUrl, userId)` 已完成引导（`desktop_onboarding_done`）时展示。
- **视觉容器**：复用现有 [OnboardingScreen.tsx](file:///Users/bytedance/Projects/github/bubai/apps/web/src/features/auth/OnboardingScreen.tsx) 的全屏居中卡片布局 + macOS `Overlay` 融合标题栏。
- **零阻塞原则**：每一步右上角均有「跳过引导」按钮；无论完成还是跳过，均可在 `设置 → 本地 Agent` 中随时点击「重新运行初始化引导」。

### 4.2 状态流转

```text
登录成功 ──▶ [Step 0 自动探测 1~2s]
                 │
                 ├── 探测到 ~/.bubai 已有 Bot ──▶ [Step 1 导入已有 BubCLI Bot]
                 │                                         │
                 └──────────── 未探测到 ────────────────────┤
                                                           ▼
                                            [Step 2 初始化本机 Adapter Bot]
                                                           │
                                                           ▼
                                            [Step 3 按本地项目创建频道/分组 (可选)]
                                                           │
                                                           ▼
                                            [Step 4 完成 · 进入工作台]
```

---

### 4.3 Step 0：环境探测（自动过渡，1~2 秒）

```text
+----------------------------------------------------------------------+
|  [● ● ●]   [Logo] BubAI                                              |
+----------------------------------------------------------------------+
|                                                                      |
|           +----------------------------------------------+           |
|           |                  [BubAI Logo]                |           |
|           |                                              |           |
|           |           正在准备你的本地 Agent 环境          |           |
|           |                                              |           |
|           |   [✓] 读取本机 BubCLI 配置 (~/.bubai)         |           |
|           |   [◌] 检测已安装的 CLI (Codex / Claude / AGY) |           |
|           |   [ ] 扫描最近活跃的本地 Git 项目              |           |
|           |                                              |           |
|           +----------------------------------------------+           |
|                                                                      |
+----------------------------------------------------------------------+
```

---

### 4.4 Step 1：探测到已有 BubCLI Bot（条件步骤）

> 仅当 `~/.bubai/config.json` 中存在已配置的本地 Agent 时展示。

```text
+----------------------------------------------------------------------+
|  [● ● ●]   [Logo] BubAI                     步骤 1 / 3 · [跳过引导]   |
+----------------------------------------------------------------------+
|                                                                      |
|      +--------------------------------------------------------+      |
|      |  发现本机已有 3 个 BubCLI Bot                           |      |
|      |  检测到 ~/.bubai/config.json 中已配置以下本地 Agent。    |      |
|      |                                                        |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] Local Codex Dev   · codex   · ● 终端运行中    |  |      |
|      |  |     ~/Projects/github/bubai                      |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] AGY Gemini 4 Neon · agy     · ○ 未运行        |  |      |
|      |  |     ~/Projects/github/bubai                      |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [ ] Old Bot (其他服务器: https://dev.bubai.app)   |  |      |
|      |  |     服务器不匹配，已自动排除                       |  |      |
|      |  +--------------------------------------------------+  |      |
|      |                                                        |      |
|      |  接管方式：                                             |      |
|      |  (●) 导入到 BubAI Desktop 托管（推荐，关闭窗口保持在线） |      |
|      |      提示：将平滑停止原终端 bub 进程，配置保留不丢失      |      |
|      |  ( ) 仅查看，保持终端 BubCLI 独立运行                    |      |
|      |                                                        |      |
|      |                              [ 跳过 ]  [ 导入并继续 → ] |      |
|      +--------------------------------------------------------+      |
|                                                                      |
+----------------------------------------------------------------------+
```

**交互细节**：
- 自动按当前 `SERVER_URL` 匹配：同服 Bot 默认勾选；不同服 Bot 置灰并标注原服务器地址，防止误导入。
- 若检测到原终端 `bub` daemon 正在运行，标出 `● 终端运行中`；选择「导入到 Desktop 托管」时，先复制 Agent 配置到当前 Desktop profile，再优雅停止原 CLI daemon 并拉起 Desktop Sidecar，确保不产生双连冲突。

---

### 4.5 Step 2：探测本机已安装的 Adapter，一键初始化 Bot

```text
+----------------------------------------------------------------------+
|  [● ● ●]   [Logo] BubAI                     步骤 2 / 3 · [跳过引导]   |
+----------------------------------------------------------------------+
|                                                                      |
|      +--------------------------------------------------------+      |
|      |  初始化本机 Agent                                       |      |
|      |  已检测到本机安装以下 AI CLI，勾选即可一键接入工作台。    |      |
|      |                                                        |      |
|      |  默认工作目录： ~/Projects/github         [ 更改目录 ]  |      |
|      |  默认权限模式： workspace-write（推荐）                 |      |
|      |                                                        |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] Claude Code   v1.0.32   /opt/homebrew/bin/...|  |      |
|      |  |     Bot 名称: [ Local Claude          ]  [目录 ▾] |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] Codex CLI     v0.42.0   ~/.local/bin/codex   |  |      |
|      |  |     Bot 名称: [ Local Codex           ]  [目录 ▾] |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] Antigravity   v0.9.1    ~/.local/bin/agy     |  |      |
|      |  |     Bot 名称: [ Local AGY             ]  [目录 ▾] |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] 已有: AGY Gemini 4 Neon (已在步骤 1 导入)     |  |      |
|      |  +--------------------------------------------------+  |      |
|      |                                                        |      |
|      |  ℹ 检测到本机运行着 Botmux (127.0.0.1:7891)  [稍后关联] |      |
|      |  ▸ 未安装的 Adapter (Grok / Pi / Cursor / Kimi...)     |      |
|      |                                                        |      |
|      |              [ ← 上一步 ]  [ 暂不创建 ]  [ 初始化 3 个 →]|      |
|      +--------------------------------------------------------+      |
|                                                                      |
+----------------------------------------------------------------------+
```

**交互细节**：
- 探测范围覆盖 `packages/bot-adapters/src/runtimes/cli/types.ts` 中所有支持的 Adapter，优先排序展示高频 CLI：`claude`、`codex-app`（检测到本机 `codex` 时优先初始化 `codex-app` / Codex App JSON-RPC app-server，而非 `codex` exec）、`antigravity`（`agy`）、`grok`、`cursor`、`pi`、`opencode`、`kimi`、`copilot` 等。
- 已在 Step 1 导入（或当前 profile 已存在同 CLI）的项标为「已有」且默认不重复勾选，避免重复建 Bot。
- 支持全局默认工作目录 + 单条 Bot 独立覆盖目录（调用系统原生 `NSOpenPanel`）。
- **渐进式高级配置（默认折叠、跟随 CLI 默认）**：每张支持参数覆盖的 Adapter 卡片右侧提供 `[▾ 高级]` 展开入口（默认折叠，摘要显示 `跟随 CLI 默认 · workspace-write`），展开后按 CLI 能力动态展示：
  - `codex`：`model`、`reasoningEffort`（`low / medium / high / xhigh / max / ultra`）、`serviceTier`（`default / priority / ultrafast`）、`permission`（`workspace-write / read-only`）
  - `claude`：`model`、`reasoningEffort`（`low / medium / high / xhigh / max`）、`permission`
  - `grok`：`model`、`reasoningEffort`（`low / medium / high / xhigh`）、`permission`
  - `antigravity (agy)` 及其他 CLI：使用 CLI 默认配置，不展示无效覆盖控件。
- 检测到本机 `127.0.0.1:7891` 运行着 Botmux 时，给出轻量提示入口（不打断主流程）。

---

### 4.6 Step 3：根据本地项目快速搭建频道 / Channel Group（可选）

```text
+----------------------------------------------------------------------+
|  [● ● ●]   [Logo] BubAI                     步骤 3 / 3 · [跳过引导]   |
+----------------------------------------------------------------------+
|                                                                      |
|      +--------------------------------------------------------+      |
|      |  为常用项目创建频道（可选）                              |      |
|      |  从 Codex / Claude / AGY 最近记录中发现以下活跃项目：    |      |
|      |                                                        |      |
|      |  组织方式：                                             |      |
|      |  (●) 归入「本地项目」分组，每项目 1 个频道（推荐）        |      |
|      |  ( ) 每个项目建独立 Channel Group（内含 #general）       |      |
|      |                                                        |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] bubai        · Claude, Codex, AGY · 2小时前   |  |      |
|      |  |     ~/Projects/github/bubai                      |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [✓] convax       · Codex, AGY         · 昨天      |  |      |
|      |  |     ~/Projects/github/convax                     |  |      |
|      |  +--------------------------------------------------+  |      |
|      |  | [ ] note         · Claude             · 6天前     |  |      |
|      |  |     ~/Projects/github/note                       |  |      |
|      |  +--------------------------------------------------+  |      |
|      |                                                        |      |
|      |  [✓] 自动邀请刚初始化的本地 Bot 加入所选频道             |      |
|      |                                                        |      |
|      |  侧边栏预览： 📁 本地项目  →  #bubai  #convax           |      |
|      |                                                        |      |
|      |              [ ← 上一步 ]  [ 跳过 ]  [ 创建并完成 → ]   |      |
|      +--------------------------------------------------------+      |
|                                                                      |
+----------------------------------------------------------------------+
```

**交互细节**：
- 底部提供**实时侧边栏预览**，切换单选框时立刻展示将要创建的分组与频道名：
  - 统一分组模式：`📁 本地项目 → #bubai #convax`
  - 独立分组模式：`📁 bubai → #general`、`📁 convax → #general`
- 若检测到工作台里已有同名频道/分组，在项目右侧标出 `工作台已存在`，默认取消勾选避免重复创建。

---

### 4.7 Step 4：初始化完成（确认态）

```text
+----------------------------------------------------------------------+
|  [● ● ●]   [Logo] BubAI                                              |
+----------------------------------------------------------------------+
|                                                                      |
|           +----------------------------------------------+           |
|           |                     [✓]                      |           |
|           |               一切准备就绪！                  |           |
|           |                                              |           |
|           |   • 已托管本地 Agent：4 个（全部在线）         |           |
|           |   • 已创建频道：#bubai、#convax               |           |
|           |                                              |           |
|           |   小贴士：关闭主窗口后 BubAI 会留在顶部菜单栏， |           |
|           |   本地 Agent 保持在线，随时可 @ 派活。         |           |
|           |                                              |           |
|           |              [ 进入 #bubai 开始对话 ]         |           |
|           +----------------------------------------------+           |
|                                                                      |
+----------------------------------------------------------------------+
```

---

## 5. 技术落地拆分（待确认后实施）

### 5.1 Rust / Tauri 层（`apps/desktop/src-tauri/`）
1. **扩展 `bridge_detect_clis`**（`src/commands/bridge.rs`）：
   - 补全 `antigravity`（`agy`）、`cursor`、`opencode`、`kimi`、`copilot` 等 Adapter 的可执行文件探测与版本获取（与 `packages/bot-adapters` 对齐）。
2. **新增 `bridge_discover_cli_bots`**（只读扫描 `~/.bubai/config.json` 与全局 daemon 状态）：
   - 返回已有 `localAgents` 列表（`id`, `name`, `cli`, `cwd`, `serverUrl`, `matchesCurrentServer`, `cliDaemonRunning`）。
3. **新增 `bridge_import_cli_bots(req)`**：
   - 将用户选中的全局 CLI Agent 复制到当前 Desktop profile；若用户选择「接管」且原全局 daemon 在运行，先优雅停止原 daemon，再启动/重启 Desktop Sidecar。
4. **新增 `bridge_discover_local_projects()`**：
   - 只读聚合 `~/.codex/config.toml`、`~/.claude/projects/`、`~/.gemini/antigravity/` 中的项目路径；
   - 执行目录存在性检查、临时目录黑名单过滤、`.git` 校验与按活跃度排序，返回 Top 5 候选项目（`name`, `path`, `sources[]`, `lastActiveAt`）。

### 5.2 前端层（`apps/web/src/features/desktop/`）
1. 在 `apps/web/src/shared/desktop-bridge.ts` 封装上述 3 个新 Tauri Command；
2. 新增 `DesktopOnboardingWizard.tsx`（含 Step 0–4 状态机、进度条、错误重试与单步跳过）；
3. 复用现有频道与分组 API（`sidebarGroups` 创建 + `channels` 创建 + 邀请本地 Bot 加入频道）；
4. 在 `NotificationSettingsDialog.tsx` 的 Desktop 设置区增加「重新运行初始化引导」按钮。

### 5.3 验证清单
- **单元测试**：项目路径过滤规则（临时目录排除、非 Git 目录排除、同名去重）、BubCLI 配置同服/异服识别；
- **Rust 单元测试**：`bridge_discover_cli_bots` / `bridge_discover_local_projects` 只读安全性（不修改 `~/.bubai`、`~/.codex`、`~/.claude`）；
- **E2E 测试**：模拟有/无 BubCLI Bot、多种已安装 Adapter、统一分组/独立分组切换与跳过流程。
