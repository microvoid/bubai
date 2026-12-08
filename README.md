# Buzz x Botmux Monorepo

这是一个将 **Buzz（团队人机混合对话工作空间）** 与 **Botmux（基于 tmux 的真实 AI 编程 CLI 终端托管引擎）** 深度整合的项目。

## 目录结构

```text
├── apps/
│   ├── web/          # Buzz 风格的现代化团队前端（React 19 + Tailwind + Vite）
│   └── gateway/      # 桥接网关（连接前端与本地已运行的 Botmux）
├── packages/
│   └── types/        # 前后端与 Botmux 协议契约共享包
├── docs/
│   └── buzz-botmux-architecture.md  # 详细技术方案与架构文档
├── package.json
├── pnpm-workspace.yaml
└── turbo.json
```

## 快速开始

### 1. 安装依赖
```bash
pnpm install
```

### 2. 启动开发模式
```bash
pnpm dev
```
* **Web 前端** 默认运行于：`http://localhost:5173`
* **Gateway 网关** 默认运行于：`http://localhost:4000`（对接本地 Botmux）

## CLI

使用 Node.js 22 或更新版本安装 CLI。

```bash
npm install -g @bubx/cli
bub login
bub agent add --cli grok --name "Local Grok" --cwd "$PWD"
```

先安装并登录要使用的本地 CLI。
`bub agent add` 会保存配置并等待 BubAI 确认 Agent 上线。已有桥接时，新 Agent 会加入运行中的桥接；首次使用时，CLI 会自动启动桥接。单独启动桥接可用 `bub start`，默认使用 `auto`，可同时连接 Botmux 机器人和已配置的本地 CLI。

`bub` 默认连接 `https://bubai.app/`。使用 `--server` 或 `BUBAI_URL` 可指定其他服务地址。
`bub status` 显示服务地址和 Agent 在线数量，`bub status --json` 输出完整详情。
`bub bridge botmux` 会在连接中断后自动重连。进程退出后，用相同的配置目录、BubAI 地址和 Botmux 地址启动即可接续已收到的任务，并将结果填回原消息。恢复未确认的派单需要 Botmux 支持触发请求去重。

### Direct Agent 预设

`codex-review` 创建只读评审 Agent，`codex-dev` 创建可写工作区的开发 Agent。两者各有自己的名称和角色，可以在同一个仓库并存。相同名称、CLI 和工作目录再次执行时会更新原 Agent，保留它的 ID。

```bash
bub agent add --preset codex-review --cwd .
bub agent add --preset codex-dev --cwd . --model gpt-6.2-astra --reasoning-effort high
botmux preset export <bot> --out ./review.botmux-preset.json
bub agent add --preset ./review.botmux-preset.json --cwd . --permission read-only
```

也可以用本地 JSON 文件组合配置。例如：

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

- 命令行参数优先，其次使用文件里的值。工作目录来自 `--cwd`，默认当前目录；预设未指定权限时默认为只读。模型或推理强度留空时沿用本机 CLI 的默认值。
- 兼容 Botmux v1 的 `cliId`、`sourceName`、`model`、`teamRole` 和 `capability`。`claude-code` 映射为 Claude，`codex-app` 映射为本地 `codex exec`。AGY 可用 `bub agent add --cli antigravity` 添加。`--profile` 继续用于 Pi。
- 可用 `--model`、`--reasoning-effort`、`--service-tier` 覆盖运行参数。服务档位仅 Codex 支持，各模型可用的档位和推理强度取决于本机 CLI 及其服务端。导入预设中其他 CLI 的已知设置时会列出未生效项；显式指定不支持的参数会报错。
- 分享文件只接收语言环境和时区。可信的本机 `~/.bubai/config.json` 可在该 Agent 的 `runtime.env` 设置普通应用变量、服务商地址及凭证（例如 `ANTHROPIC_BASE_URL`、`OPENAI_API_KEY`），只传给这个 Agent 的 CLI 进程。桥接令牌、进程加载器和启动控制变量保留给宿主。有效配置摘要只显示变量名。
- 技能名称会作为提示交给 CLI，技能需已安装。未支持的字段（含自动 worktree）会显示在警告中。独立工作目录可用 `--cwd` 选择。

## Docker Compose 部署

1. 按 `.env.example` 配置 `PUBLIC_URL`、`DATABASE_URL` 和 `BETTER_AUTH_SECRET`。生产环境默认要求登录，验证码通过 [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/get-started/send-emails/) 发出。在 Cloudflare 启用发件域名后，配置 `CLOUDFLARE_ACCOUNT_ID`、有 `Email Sending: Edit` 权限的 `CLOUDFLARE_EMAIL_API_TOKEN`，以及该域名下的 `EMAIL_FROM`。向任意收件人发信需要 Workers Paid。
2. 升级已有实例前，备份 PostgreSQL 并在副本上演练升级。首次启动会将旧 `users` 表迁入 Better Auth 的 `user` 表并删除旧表。回滚到旧版本时需恢复升级前的数据库。没有组织归属的旧频道在生产登录模式下不可见，需先确定频道对应的 Community。
3. 运行 `docker compose -f apps/deploy-docker/bubai/docker-compose.yml build bubai` 构建镜像。发布时运行 `docker compose -f apps/deploy-docker/bubai/docker-compose.yml up -d --wait bubai`，然后检查 `/healthz`、邮件验证码登录和 Community 内的历史消息（完整部署配置说明见 [apps/deploy-docker/README.md](apps/deploy-docker/README.md)）。

## 详细架构方案
请参阅完整文档：[docs/buzz-botmux-architecture.md](file:///Users/bytedance/Projects/github/bubai/docs/buzz-botmux-architecture.md)
