# RFC: Bot Adapter × Hydration Spec（通用 CLI 工具与 Skill 预加载 Bot 方案）

- **状态**: Implemented (v1 CLI Hydration) / Proposed (v1.1 Optional `bin` for Skill-only Bots)
- **范围**: `packages/bot-adapters`、`apps/cli`
- **关联文档**: [bubai-cli-and-sdk-architecture.md](./bubai-cli-and-sdk-architecture.md)

---

## 1. 背景与问题

此前 `bub` 支持两类本地 Bot：
1. **Direct CLI Bot**（`bub agent add --cli codex|claude|grok|antigravity|...`）：直接把本机编码 CLI 接入 Buzz。
2. **Wrapped / Media CLI Bot**（`bub agent add --profile dreamina|libtv`、`bub agent wrap`）：将纯工具型 CLI（如 `dreamina-canvas`、`libtv`）封装成 Bot，但**硬编码绑定在 Pi runtime**（`piAgents`）上，必须单独配置 Pi 的 LLM API Key 与模型。

这带来三个痛点：
- 用户本机已有登录好的 `codex` / `claude` / `antigravity` / `opencode`，却无法指定它们来驱动纯工具 CLI。
- 每新增一个媒体/工具 CLI（即梦、LibTV、ffmpeg 等）容易演变成一套独立 profile 代码。
- 用户想基于 `codex` 创建一个**默认预加载若干 Skill 的专职 Bot**（例如前端评审 Bot、即梦创作 Bot、文档整理 Bot），本质上是同一套能力，不应该拆成两套机制。

---

## 2. 核心设计：Driver × Hydration Spec 正交解耦

将一个专职本地 Bot 拆为两个正交维度：

```text
Hydrated Bot = Driver (Bot Adapter)  ×  Hydration Spec (工具 / Skill / 角色规则)
```

- **Driver（驱动大脑）**：任意 `@bubx/bot-adapters` 已支持的 adapter（`codex`、`codex-app`、`claude`、`antigravity`、`opencode`、`grok`、`pi` 等），通过 `--adapter <cliId>` 指定。直接复用该 adapter 的登录态、会话续聊、进度回传、取消与超时管理。
- **Hydration Spec（通用规则）**：`bub` 不内置具体业务工具逻辑，只维护一套通用的声明式规则，覆盖两种场景：
  1. **纯 CLI 工具 Hydrate 成 Bot**：提供 `bin` + 可选 `skills` + 可选 `instructions`（如 Codex + `dreamina-canvas` = 即梦 Bot）。
  2. **通用 Adapter + 默认预加载 Skill Bot**：省略 `bin`，仅提供 `skills` + 可选 `instructions`（如 Codex + 一组团队 Skill = 专职领域 Bot）。

> 原有的 `dreamina` / `libtv` 不再需要专门执行路径，退化为两份内置预设模板（预填 `bin`、`name`、默认 `skill` 路径与 `timeoutMs`），走同一套 Hydration 引擎。

---

## 3. 通用 Hydration 规则（`ToolHydrationSpec`）

### 3.1 数据结构

在 `packages/bot-adapters/src/direct/types.ts` 中扩展 `CliAgent`：

```ts
export interface ToolHydrationSpec {
  /** 可选：专职 CLI 工具命令名或绝对路径（纯 Skill Bot 可省略）。 */
  bin?: string;
  /** 首轮注入的 SKILL.md 文件路径列表（自动读取内容并保留绝对路径以解析 references/）。 */
  skills?: string[];
  /** 可选：角色定位与边界说明。 */
  instructions?: string;
}

export interface CliAgent {
  cliId: CliId;
  executable?: string;
  workingDir: string;
  permissionMode: PermissionMode;
  runtime?: DirectRuntimeOptions;
  agent?: { description?: string; systemPrompt?: string; skills?: string[] };
  timeoutMs?: number;
  hydration?: ToolHydrationSpec;
}
```

### 3.2 通用 I/O 与运行契约

`buildHydrationPrompt(hydration)` 在首轮生成统一的系统指令块，并与 `directInstructions()` 合并：

1. **输入附件**：由 `bridge/attachments.ts` 下载到本地路径，通过消息体与 `$BUBAI_INPUT_FILES` 传给 Driver。
2. **输出成品**：规则明确约定——**所有需要回传到对话中的成品（图片/视频/音频/文档）必须保存到 `$BUBAI_OUTPUT_DIR` 顶层目录**，由 `direct/provider.ts` 在本轮结束后自动扫描并上传为 Buzz 附件。
3. **Skill 注入**：读取每个 `SKILL.md` 内容，附带 `[Tool Skill: <absolute-path>]` 头部注入首轮提示词，使 Driver 能同时定位同目录下的 `references/*.md`。
4. **会话一致性（Revision）**：`agent.hydration` 参与会话 `revision` 哈希计算；一旦修改 `bin`、`skills` 或 `instructions`，自动开启新会话，避免旧会话缓存过期的角色/技能。
5. **隔离工作目录与权限**：
   - 未指定 `--cwd` 时，自动分配隔离目录 `~/.bubai/workspaces/<slug>`，不污染用户当前代码仓库。
   - Hydrated 工具 Bot 默认 `permissionMode: 'full-access'`（确保外部 CLI 可访问网络、读取本地登录态并写入 `$BUBAI_OUTPUT_DIR`），支持 `--permission` 显式覆盖。
   - 当 `--adapter pi` 时，沿用 Pi 内置工具执行器的强白名单拦截。
6. **Agent 级超时**：`direct/provider.ts` 的 `prepareTurn` 优先读取 `agent.timeoutMs`（如媒体生成预设 25 分钟），再回退全局 `turnTimeoutMs`。

---

## 4. CLI 用法与配置示例

### 4.1 场景 A：Codex CLI + 即梦 CLI 创建「即梦 Bot」

```bash
# 通用写法（任意纯 CLI 工具通用）
bub agent wrap \
  --name "即梦" \
  --adapter codex \
  --bin dreamina-canvas \
  --skill ~/.agents/skills/dreamina-canvas-cli/SKILL.md \
  --timeout-ms 1500000

# 或使用内置预设一步上线
bub agent add --profile dreamina --adapter codex
```

落盘在 `~/.bubai/config.json` 的 `localAgents` 中：

```json
{
  "externalId": "direct-codex-...",
  "cliId": "codex",
  "executable": "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "workingDir": "/Users/bytedance/.bubai/workspaces/dreamina-canvas",
  "name": "即梦",
  "permissionMode": "full-access",
  "timeoutMs": 1500000,
  "hydration": {
    "bin": "/Users/bytedance/.local/bin/dreamina-canvas",
    "skills": ["/Users/bytedance/.agents/skills/dreamina-canvas-cli/SKILL.md"]
  }
}
```

### 4.2 场景 B：基于 Codex 创建默认加载一组 Skill 的 Bot（无专职 CLI）

同一套方案完全适用，只需让 `--bin` 可选（v1.1 补齐）：

```bash
bub agent add \
  --cli codex \
  --name "视频制作助手" \
  --skill ~/.gemini/antigravity-cli/skills/hyperframes/SKILL.md,~/.agents/skills/dreamina-canvas-cli/SKILL.md \
  --cwd ~/Projects/video-workspace
```

首轮自动加载指定 Skill 内容与路径，后续每轮续聊保持上下文，无需每次手动提示「请读取 xxx skill」。

---

## 5. 落地状态与验证

### 已落地（v1）
- `packages/bot-adapters/src/direct/types.ts`：新增 `ToolHydrationSpec`、`CliAgent.hydration`、`CliAgent.timeoutMs`。
- `packages/bot-adapters/src/direct/hydration.ts`：实现 `buildHydrationPrompt`。
- `packages/bot-adapters/src/direct/provider.ts`：接入 `hydration` 提示词拼装、session `revision` 计算、`descriptorFor` 描述及 Agent 级 `timeoutMs`。
- `apps/cli/src/direct-config.ts`、`apps/cli/src/index.ts`、`apps/cli/src/format.ts`：`bub agent wrap` 与 `bub agent add --profile dreamina|libtv` 均支持 `--adapter <cliId>`。
- 单元测试覆盖：`packages/bot-adapters` 31/31 通过，`apps/cli` 新增 `configureHydratedAgent` 与 `formatAgentWrap` 用例全部通过。

### 真实对话流 E2E 验证
- 命令：`bub agent wrap --adapter codex --name "即梦" --bin dreamina-canvas --skill ~/.agents/skills/dreamina-canvas-cli/SKILL.md`
- 链路：`bub bridge direct` 连接 `https://bubai.app` → 真实 DM 频道发送生图消息 → Codex 按 `SKILL.md` 调用本机 `dreamina-canvas` 生成 1536×1536 PNG → 保存至 `$BUBAI_OUTPUT_DIR` → Bridge 自动上传附件回对话（`orange-cat-avatar.png`，520 KB，总耗时 112s）。

### 下一步（v1.1）
1. 将 `ToolHydrationSpec.bin` 改为可选，在 `bub agent add --cli <cliId>` 上直接开放 `--skill` 与 `--instructions` 参数，统一支持「纯 Skill 预加载 Bot」。
2. `bub agent wrap` 支持可选 `--activate`（或直接由 `bub agent add --bin ... --adapter ...` 一步热上线）。
3. 合并/精简旧 `piAgents` 路径，使 `pi` 作为标准 `--adapter pi` 选项收敛到统一配置模型。
