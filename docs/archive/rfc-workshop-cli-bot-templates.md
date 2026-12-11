# RFC: Workshop 创意工坊 — CLI 工具型 Bot 模板（即梦 CLI / LibTV CLI）

- **状态**: Draft
- **父 RFC**: [rfc-workshop-plugin-platform.md](./rfc-workshop-plugin-platform.md)（扩展点：`kind: "bot-template"`）
- **关联 RFC**: [rfc-bot-adapter-hydration.md](./rfc-bot-adapter-hydration.md)（`Driver × Hydration Spec` 引擎）
- **范围**: `apps/web`、`apps/desktop`、`apps/cli`、`apps/api`、`packages/bot-adapters/src/runtimes/cli`

---

## 1. 背景与痛点

BubAI 已经在 `packages/bot-adapters/src/runtimes/cli/` 和 `docs/rfc-bot-adapter-hydration.md` 实现了 **Driver × Hydration Spec** 机制：任意编码/对话 CLI（`codex`、`claude`、`antigravity`、`opencode`、`pi` 等）都可以作为 Driver，通过注入 `bin` + `skills` + `instructions` 把纯工具 CLI（如即梦 `dreamina-canvas`、LibTV `libtv`）驱动成协作 Bot。

但目前落地体验存在三个缺口：
1. **配置门槛高**：用户必须记命令行参数（`bub agent add --profile dreamina --adapter codex ...`），Web 端无法浏览和配置。
2. **模板硬编码在 CLI 中**：每新增一个创作/垂直工具 CLI（即梦、LibTV、ffmpeg、Whisper、Blender CLI 等），都需要改 `apps/cli` 源码发新版，社区无法自行贡献。
3. **缺少前置环境检查（Preflight）**：工具 CLI 往往依赖本机是否安装了二进制、是否已登录、是否有对应 Skill 文件；出错时往往要等到第一次发消息失败才能发现。

本 RFC 将所有 CLI 工具型 Bot 统一收编为 Workshop 的 **`bot-template` 声明式插件**，以 **即梦 CLI (`dreamina-canvas`)** 和 **LibTV CLI (`libtv`)** 作为首批标杆模板落地。

---

## 2. `bot-template` 插件规范

### 2.1 Manifest `spec` 结构

```ts
export interface BotTemplateSpec {
  /** 建议的默认驱动大脑优先级（用户安装时可自由覆盖为本机已登录的任意 Driver） */
  recommendedDrivers: Array<'codex' | 'claude' | 'antigravity' | 'opencode' | 'grok' | 'pi'>;
  /** 对应 Hydration Spec */
  hydration: {
    /** 可选：专职 CLI 二进制名（纯 Skill Bot 可省略） */
    bin?: string;
    /** 模板自带或引用的 SKILL.md 路径/URL */
    skills?: string[];
    /** 支持 {{config.xxx}} 模板变量的默认系统指令 */
    instructionsTemplate: string;
  };
  /** 推荐默认运行参数 */
  defaults: {
    displayName: string;
    description: string;
    timeoutMs: number;
    permissionMode?: 'default' | 'auto-edit' | 'full-auto';
    capabilities: Array<'progress_steps' | 'async_push' | 'media_output'>;
  };
  /** 前置健康检查（由本机 bub daemon / Desktop 执行） */
  preflight?: Array<{
    id: string;
    label: string;
    check:
      | { type: 'binary'; bin: string; installHint: string }
      | { type: 'command'; cmd: string; expectExitCode?: number; fixHint: string }
      | { type: 'env'; name: string; required?: boolean; hint: string };
  }>;
  /** 产出媒体的默认收集规则（写入 $BUBAI_OUTPUT_DIR 自动回传附件） */
  outputContract?: {
    acceptedMimePrefixes: string[]; // 如 ['image/', 'video/', 'audio/']
    maxFileSizeMb?: number;
  };
}
```

### 2.2 标杆模板示例

#### 示例 A：即梦 CLI 创作 Bot（`bub.dreamina-cli`）

```json
{
  "id": "bub.dreamina-cli",
  "version": "1.0.0",
  "kind": "bot-template",
  "name": "即梦创作助手 (Dreamina CLI)",
  "tagline": "在频道中直接用自然语言调用 dreamina-canvas 生成图片、视频与配音",
  "icon": { "type": "emoji", "value": "🎨", "background": "#8E4EC6" },
  "author": { "name": "BubAI Official" },
  "source": { "type": "builtin" },
  "permissions": ["bot:provision", "media:upload", "local:exec"],
  "configSchema": {
    "type": "object",
    "required": ["displayName", "driver", "workingDir"],
    "properties": {
      "displayName": { "type": "string", "title": "Bot 名称", "default": "即梦创作助手" },
      "driver": {
        "type": "string",
        "title": "驱动大脑 (Driver)",
        "enum": ["codex", "claude", "antigravity", "opencode", "pi"],
        "default": "codex"
      },
      "workingDir": { "type": "string", "title": "工作目录", "default": "~/dreamina-workspace" },
      "defaultAspectRatio": {
        "type": "string",
        "title": "默认画幅比例",
        "enum": ["16:9", "9:16", "1:1", "4:3"],
        "default": "16:9"
      },
      "confirmCredits": {
        "type": "boolean",
        "title": "消耗积分前先询问确认",
        "default": true
      }
    }
  },
  "spec": {
    "recommendedDrivers": ["codex", "claude", "antigravity"],
    "hydration": {
      "bin": "dreamina-canvas",
      "skills": ["builtin:dreamina-canvas-cli"],
      "instructionsTemplate": "你是即梦多媒体创作助手，优先使用 dreamina-canvas CLI 完成文生图、图生图、视频与音频创作。默认画幅：{{config.defaultAspectRatio}}。{{#if config.confirmCredits}}涉及高额积分消耗前请先简短确认。{{/if}}生成完成后将最终产物下载到 $BUBAI_OUTPUT_DIR 以便直接回传频道。"
    },
    "defaults": {
      "displayName": "即梦创作助手",
      "description": "基于 dreamina-canvas CLI 的图文/视频/音频创作 Bot",
      "timeoutMs": 600000,
      "capabilities": ["progress_steps", "async_push", "media_output"]
    },
    "preflight": [
      {
        "id": "bin-dreamina",
        "label": "检查 dreamina-canvas CLI",
        "check": {
          "type": "binary",
          "bin": "dreamina-canvas",
          "installHint": "请先安装 dreamina-canvas CLI 并确保在 PATH 中可用"
        }
      },
      {
        "id": "auth-dreamina",
        "label": "检查即梦登录状态",
        "check": {
          "type": "command",
          "cmd": "dreamina-canvas whoami",
          "expectExitCode": 0,
          "fixHint": "请在终端运行 dreamina-canvas login 完成登录"
        }
      }
    ],
    "outputContract": {
      "acceptedMimePrefixes": ["image/", "video/", "audio/"],
      "maxFileSizeMb": 100
    }
  }
}
```

#### 示例 B：LibTV CLI 创作 Bot（`bub.libtv-cli`）
结构与即梦完全同构，仅替换：
- `id`: `"bub.libtv-cli"`
- `hydration.bin`: `"libtv"`
- `configSchema`: 增加 `defaultResolution` / `stylePreset`
- `preflight`: 检查 `libtv` 二进制与登录态
- **零新增业务代码**，完全由同一套 Workshop 表单引擎 + Hydration 引擎驱动。

---

## 3. 端到端配置与运行链路

```mermaid
sequenceDiagram
  actor User as 用户 (Web / Desktop)
  participant API as BubAI API (Workshop)
  participant Daemon as 本机 bub daemon / Desktop
  participant CLI as Driver + dreamina-canvas

  User->>API: 1. 在 Workshop 选择「即梦创作助手」并填写表单
  API->>API: 2. 校验 configSchema，保存 WorkshopInstallation + Provision Bot (bot_* key)
  alt Desktop 端（内置本地 bridge_supervisor）
    User->>Daemon: 3a. 点击「一键部署到本机」，直接写入本机 agents.json 并拉起
  else 纯 Web 端
    API-->>User: 3b. 生成一次性安装命令: bub workshop apply <installationId>
    User->>Daemon: 在本机终端执行命令，自动拉取配置与 Skill 并启动
  end
  Daemon->>Daemon: 4. 执行 preflight 检查并上报结果至 API
  Daemon->>API: 5. 通过 /ws/bot 上线 (bot.hello)
  User->>API: 6. 在频道 @即梦创作助手 生成一张赛博朋克海报
  API->>Daemon: 7. 下发 StandardTurnEvent
  Daemon->>CLI: 8. Driver 调用 dreamina-canvas，实时回传进度，产物写入 $BUBAI_OUTPUT_DIR
  Daemon->>API: 9. 自动上传附件并完成回复
```

### 关键体验设计
1. **双端安装体验**：
   - **Desktop 端**：检测到本机 Bridge 在线时，直接在配置页下拉列出本机已安装的 Driver（如 `codex`、`claude`），点击「安装并启动」一键完成 `preflight` + 注册 + 上线。
   - **纯 Web 端**：提交配置后先在工作区创建出 Bot 占位与配置快照，生成单行命令 `bub workshop apply <installId>`（短期绑定令牌），用户在本机复制执行即可拉取模板、Skill 与 `bot_*` 凭证并上线。
2. **实时运行态与大文件回传**：
   - 视频/音频生成耗时通常在 1–5 分钟，复用 `async_push` + `AgentProgressSnapshot` 持续刷新进度阶段（如「提交任务 → 渲染中 45% → 下载产物」）。
   - 生成的 mp4/png/mp3 写入 `$BUBAI_OUTPUT_DIR`，由现有 `packages/bot-adapters/src/transports/gateway/attachments.ts` 自动上传至 `/api/uploads` 并作为正式消息附件展示在频道中。

---

## 4. 对 Workshop Core 的反哺与完善

在落地本 RFC 过程中，向总 RFC（[rfc-workshop-plugin-platform.md](./rfc-workshop-plugin-platform.md)）反哺以下核心能力：

1. **本机能力上报扩展（`bot.hello` / `host.capabilities`）**：本机 `bub` daemon 建连时上报本机可用的 `drivers[]`（如已登录的 `codex` / `claude`），使 Workshop 配置表单的 Driver 下拉框能高亮「本机已就绪」。
2. **统一 `preflight` 诊断协议**：沉淀为 Workshop 通用诊断接口，不仅服务于 CLI 检查，也可复用于飞书权限检查与 Remote Bot 连通性检查。
3. **模板内置 `skills/` 分发机制**：当社区贡献的 `bot-template` 附带 `SKILL.md` 时，`bub workshop apply` 自动缓存至 `~/.bubai/workshop/skills/<pluginId>@<version>/`，并在环境变量剥离后以只读路径注入 Hydration Prompt。
4. **移除 `apps/cli` 中硬编码的 `dreamina` / `libtv` profile 分支**：统一收敛为内置 `bot-template` 清单，实现「官方内置模板与社区贡献模板走 100% 同一条代码路径」。
