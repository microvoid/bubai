---
name: bubai-team-bootstrap
description: 学习目标项目（如 bubai、dreamina 等），落盘项目画像与精简 3 核心角色团队手册（leader / dev / test，加按需可选的 ui / i18n / 运维及确定性运维脚本），并在本地 BubAI 中装载协作 Bot，形成低官僚、高密度的「10 行契约/反例清单 → 开发与真实集成测试 → 确定性脚本预览 → 独立对抗性 E2E 验收 → 门禁确认后发布」闭环。
---

# BubAI Project Team Bootstrap Skill（精简 3 角色版）

当用户要求基于某个项目（例如 `bubai`、`dreamina` 或任意本地仓库）学习项目上下文、沉淀团队文档并装载协作 Bot 时，遵循**“最小角色数 + 确定性脚本 + 独立对抗性验收”**原则，按以下 4 步执行。

---

## Step 1：调研目标项目并落盘顶层规则与项目画像

只读调研 `<repo>` 的技术栈、包管理、构建/测试/E2E 命令、本地预览与生产发布流程、支持分级与安全红线，落盘：
- `<repo>/AGENTS.md`（≤60 行顶层规则入口：反 99.4% 自嗨、反元工厂膨胀、真实故障优先、产品去仪式感、3 行「防自嗨验真」门禁与一键机检命令）及 `<repo>/CLAUDE.md`（指向 `AGENTS.md`）；
- `<repo>/docs/team/PROJECT_CONTEXT.md`（项目事实基准）。

---

## Step 2：落盘精简 3 核心角色手册（按需可扩展）

默认只创建 **3 个核心常驻角色**，避免多角色串行审批内耗：

1. **`<repo>/docs/team/leader.md`**（`<prefix>-team-leader`）
   - 深思考、短回复：仅在主频道（无话题）且确有较长详细方案/排查明细时，才先 `bub chat post --kind final` 发 3~6 行精简结论、再用 `bub chat post --kind auxiliary --thread self` 在自己回复下开话题补发详情；凡 `[会话上下文]` 已含 `话题:`（含自动转话题）时严禁拆发两条消息，直接返回单条精简回复。
   - S/M/L 分级路由：S 级直接自验；M/L 级用 **10 行边界/契约/反例清单**替代长篇 RFC；真实故障无条件高于架构升级，且遇故障须先适度横向展开排查同链路/同类盲区、横向收敛治本并沉淀脱敏回归用例，严禁只贴单点补丁。
   - 每次结单或请求合入/发布前必跑仓库机检命令（如 `pnpm check:ship`）并附 **3 行「防自嗨验真」**（真痛点/反膨胀、真外部路径+反例、产品去仪式感）。
   - 高频确定性运维动作（开发机部署、本机 CLI 升级、Bot 漂移审计）优先调用 `scripts/ops-*.{sh,mjs}`，不浪费 LLM 轮次。
   - 委派默认 `bub agent delegate --silent` 且严禁传 `--timeout-ms`（本地默认关闭空闲强杀，由服务端心跳超时兜底僵尸回合）；**凡需操作真实 Chrome / 复用用户已登录浏览器（含网页后台配置、页面复现与截图验收），`antigravity` 角色一律委派给团队 `codex-app` 角色（`<prefix>-team-test`），严禁手搓 `DevToolsActivePort` / `node -e` CDP 脚本**。
   - 硬门禁：合并推送 `origin/main`、生产发布、发 npm、改删线上 Bot 必经人类确认；异步发布自动用 `bub schedule add --every 3m --silent --max-runs 10` 跟踪至终态并主动汇报。

2. **`<repo>/docs/team/dev.md`**（`<prefix>-team-dev`）
   - 负责后端/CLI/前端常规开发与 UI 调整；若仓库存在 `impeccable` skill / `.impeccable.md`，所有面向用户的 UX/UI 改动交付前必过 `impeccable` 审视去重去噪。
   - 新增用户可见文案时直接同步项目 Tier-1 主语言（如 `en` + `zh-CN`）并跑通 i18n 校验。
   - 关键服务端链路优先编写**真实数据库/事件总线集成测试**，不依赖纯 Mock 自证。

3. **`<repo>/docs/team/test.md`**（`<prefix>-team-test`）
   - 独立对抗性 QA 与唯一 Chrome 执行入口（运行在 `codex-app`，具原生 Chrome 插件能力）：统一承接真 Chrome 复现、E2E 验收及所有需操作用户已登录浏览器的网页任务（自启 headless Chrome 强制携带 `--use-mock-keychain --password-store=basic` 与 `--disable-extensions --disable-background-networking`，严禁触碰钥匙串或回传明文凭证），覆盖至少 2~3 条反例，截图写入 `$BUBAI_OUTPUT_DIR`，验收任务明确返回 `VERDICT: PASS/FAIL`。
   - 静态无障碍门禁每次 UI 改动秒跑，全量 WCAG 2.1 AA 多视口/多语种扫描放在 L 级改版或发版前回归。

> **按需扩展（仅超大型项目在确有必要时增配）**：`ui.md`（重大视觉改版绑定 `impeccable`）、`i18n.md`（发版前批量补齐 8+ Tier-2 语种）、`ops.md`（复杂多服务发布）。优先将重复部署/同步固化为 `scripts/ops-*.{sh,mjs}`。

---

## Step 3：装载核心 3 Bot（建议配好 `reasoningEffort` 与配额 `fallbackRuntime`）

| Bot 名称 | 推荐 CLI | 权限模式 | 说明 |
|---|---|---|---|
| `<prefix>-team-leader` | `antigravity`（建议 `runtime.reasoningEffort: "xhigh"`） | `full-access` | 边界决策、契约编排、S 级直修与运维脚本执行 |
| `<prefix>-team-dev` | `antigravity`（建议 `runtime.reasoningEffort: "xhigh"`） | `full-access` | 全栈开发 + 常规 UI（过 `impeccable`）+ Tier-1 i18n + 真实集成测试 |
| `<prefix>-team-test` | `codex-app`（建议配置 `runtime.fallbackRuntime: { cliId: "antigravity" }`） | `full-access` | 独立对抗性 Chrome E2E、反例验证及团队统一 Chrome/已登录浏览器操作入口（配额耗尽自动回退） |

装载步骤：
1. 在 `~/.bubai/config.json`（或目标 `BUBAI_CONFIG_DIR`）写入/更新 3 个 Bot，设置 `workingDir`、`permissionMode: "full-access"`、`runtime` 与 `agent.systemPrompt`（指向 `<repo>/AGENTS.md`、`<repo>/docs/team/PROJECT_CONTEXT.md` 与各自角色手册）；
2. 在 `desktopBindings` 中设 `{ "autoReply": false }`；
3. 运行 `bub reload` 或 `bub restart` 激活上线。

---

## Step 4：验证与交付

1. 运行 `bub agent delegate --list`（及 `node scripts/ops-sync-team.mjs --dry-run` 如仓库已提供）确认核心 Bot 在线且无漂移；
2. 精简回报文档落盘路径、Bot 列表与触发方式。
