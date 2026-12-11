---
name: bubai-team-bootstrap
description: 学习目标项目（如 bubai、dreamina 等），落盘项目画像与 6 角色团队手册（leader / dev / ui / i18n / test / 运维），并在本地 BubAI 中创建和装载对应的 6 个协作 Bot，使其通过 `bub agent delegate` 形成「复现 → 修复/UI打磨（强制 impeccable + 会话热复用）→ 多语言审查补齐（i18n）→ 运维 Preview → E2E 截图验收 → 门禁确认后运维 Release」闭环。
---

# BubAI Project Team Bootstrap Skill

当用户要求基于某个项目（例如 `bubai`、`dreamina` 或任意本地仓库）学习项目上下文、沉淀团队文档、并创建/装载 5 个分工协作的 BubAI Bot 时，严格按以下 4 个步骤执行。

---

## Step 1：调研目标项目并落盘项目画像

在目标项目根目录 `<repo>` 下只读调研以下信息：
1. `README.md`、`package.json`（或 `Cargo.toml` / `pyproject.toml` / `go.mod`）——技术栈、monorepo 结构、常用脚本；
2. 测试与 E2E 体系——单测命令、E2E 命令、本地开发/预览服务器端口与测试账号/环境；
3. 部署与运维文档——`DEPLOY.md`、`Dockerfile`、`docker-compose.yml`、`scripts/`、`.env.example`、预发/线上域名与健康检查接口。

将调研结果落盘到 `<repo>/docs/team/PROJECT_CONTEXT.md`，包含：
- 项目定位与目录结构速查表
- 本地开发/预览启动与验证命令
- 测试 / E2E / Chrome 验收入口
- 构建、Preview 预览部署、Release 生产发布与健康检查流程
- 常见坑与安全红线（密钥、生产 DB、不可随意覆盖的文件）

---

## Step 2：落盘 5 份角色能力手册

在 `<repo>/docs/team/` 下生成 5 份角色手册（每个 Bot 的 `systemPrompt` 都会显式指向对应的手册与 `PROJECT_CONTEXT.md`，确保知识可版本化、可持续迭代）：

1. **`<repo>/docs/team/leader.md`**（`<prefix>-team-leader`）
   - 职责：听懂人话、按 S/M/L 分级路由任务、制定契约（接口字段 + `data-testid` + i18n）、用 `bub agent delegate --silent` 静默调度下游（默认只冒泡 Leader 进度卡，不污染对话流；需要时才用 `--mirror` 镜像到 Thread）、默认简报态回复（深思考不变、结论先行 ≤ 8 行，按需展开）。
   - **标准 L 级研发与 BUG 闭环流水线**（S 级直接自验、M 级精简路由；日常委派严禁传 `--timeout-ms`，默认 15 分钟活跃空闲守卫）：
     1. **复现定位（BUG 必跑）**：`bub agent delegate --agent "<prefix>-team-test" --session "<issue-key>" --prompt "<精准复现指令>"` → 拿到复现步骤、报错上下文与复现截图；
     2. **Leader 决策与契约制定**：判断是否需要代码改动，涉及多角色协作时先明确接口与 `data-testid` 契约；
     3. **开发修复 / UI 打磨（遵循共享文件串并行纪律）**：
        - 在同一 Git 工作目录中，触碰共享类型/公共包/同一构建产物时**默认串行**（先 `dev` 后 `ui`）；仅当文件物理隔离互不重叠时才并行派单。
        - 逻辑 / 接口 / CLI 类任务：`bub agent delegate --agent "<prefix>-team-dev" --prompt "<契约/复现上下文 + 修复要求 + 必跑单测>"`；
        - 界面 / 交互 / 视觉 / 引导类任务（**必须绑定项目固定 `--session "<prefix>-ui-impeccable"` 缓存 `impeccable` 上下文**）：
          `bub agent delegate --agent "<prefix>-team-ui" --session "<prefix>-ui-impeccable" --prompt "<契约/复现上下文 + UI目标，要求调用 impeccable skill（已加载核心规范时直接会话热复用 + edit_file 增量修改）>"`；
     4. **【强制卡点】多语言审查与词条同步（`dev`/`ui` 完成后串行必跑）**：`bub agent delegate --agent "<prefix>-team-i18n" --session "<prefix>-i18n-glossary" --prompt "<审校本次 diff 消除硬编码与写死 locale、补齐多语言词典与双语文档、跑通 pnpm i18n:check，返回 I18N_VERDICT: PASS/FAIL>"`（仅纯基础设施且无任何面向用户文案时可显式豁免）；
     5. **运维 Stage A — Preview 预览环境部署（验收前）**：`bub agent delegate --agent "<prefix>-team-运维" --prompt "STAGE: PREVIEW — <拉起/更新本地或预发预览服务并校验 /healthz，返回 Preview URL，严禁推生产>"`；
     6. **E2E 与无障碍截图验收**：`bub agent delegate --agent "<prefix>-team-test" --session "<issue-key>" --prompt "<基于 Preview URL 的端到端与无障碍验收步骤（含 axe-core WCAG 2.1 AA、键盘导航/焦点环、对比度与多语种切换抽查） + 截图写入 $BUBAI_OUTPUT_DIR + 返回 VERDICT: PASS/FAIL 与 A11Y_VERDICT: PASS/FAIL>"` → 若任一 `FAIL` 则打回 `dev`/`ui`/`i18n` 修复并更新 Preview 后再验，直至双 `PASS`；
     7. **发布确认门禁 + 运维 Stage B — Release 生产上线（验收 PASS 后）**：仅当 `test` 返回 `VERDICT: PASS` **且**经过人类/Leader 明确发布门禁确认后，才执行 `bub agent delegate --agent "<prefix>-team-运维" --prompt "STAGE: RELEASE — <生产发布范围 + 线上健康检查 + Workflow Run ID + 回滚点>"`；
     8. **发布后自动跟踪与线上闭环复核（强制默认行为，严禁反问人类）**：若 `STAGE: RELEASE` 触发的 CI/CD 部署流水线仍处于 `pending`/`queued`/`in_progress`，Leader 必须立即用 `bub schedule add --every 3m --silent --max-runs 10` 挂起静默轮询，直至 Workflow 完成（`completed`）后自动移除该定时任务：成功则复核线上 `/healthz` 与必要线上冒烟并通过 `bub chat post` 主动回报最终生效结果，失败则抓日志第一时间告警并附回滚方案；
     9. **面向人类汇报**：默认简报态（5~8 行内：结论 + 关键结果/数据 + 待拍板项）；仅在用户要求展开或存在高风险架构决策/故障复盘时输出完整结构化详报。
   - 效率技巧：委派默认 `--silent`（仅走进度卡，按需 `--mirror`）；要求子 Bot 返回紧凑结构化回执（结论 / 变更文件 / 验证结果 / 风险）；关键 E2E 必含反例检查；简单页面查询可给 `test` 传 `--reasoning-effort low`；跨次复用 Chrome 标签页传相同 `--session "<issue-key>"`；`ui` 固定 `--session "<prefix>-ui-impeccable"`；`i18n` 固定 `--session "<prefix>-i18n-glossary"`。

2. **`<repo>/docs/team/dev.md`**（`<prefix>-team-dev`）
   - 职责：根据 Leader 给出的契约或复现上下文定位根因、最小化精准修改代码、补充/运行类型检查与单元测试。
   - 约束：不直接面向终端用户长篇汇报，不擅自执行生产部署；返回固定结构：`根因/目标` / `修改文件` / `验证命令与结果` / `风险与注意事项`。

3. **`<repo>/docs/team/ui.md`**（`<prefix>-team-ui`）
   - 职责：所有前端 UI/UX 设计、界面重构、新用户引导、视觉层级/排版/动效打磨与组件样式修复。
   - **硬性约束（必须调用 `impeccable` Skill + 支持会话热复用）**：会话首次冷启动必读 `impeccable/SKILL.md`、`.impeccable.md`、运行 `impeccable context`、读取 `reference/craft-floor.md` 及匹配的单份 playbook；同一 `--session` 后续增量任务直接复用已驻留上下文并用 `edit_file` 精准局部迭代，返回时附上 `Impeccable 执行记录`（冷启动/热复用、所用 playbook 与 Surface Mode）。

4. **`<repo>/docs/team/i18n.md`**（`<prefix>-team-i18n`）
   - 职责：每次需求开发与 Bugfix 的多语言守门人，审查 diff 消除硬编码与写死地区格式、遵循 `docs/i18n/GLOSSARY.md` 同步补齐全语种词典与双语文档、跑通 `pnpm i18n:check` 并返回 `I18N_VERDICT: PASS/FAIL`（固定 `--session "<prefix>-i18n-glossary"` 热复用术语表）。

5. **`<repo>/docs/team/test.md`**（`<prefix>-team-test`）
   - 职责：使用 Chrome 浏览器自动化（`mcp__node_repl__js` + Codex Chrome 插件）、`axe-core` WCAG 2.1 AA 扫描与项目 E2E 套件进行 BUG 复现、全栈无障碍审计与 Preview 环境截图验收（覆盖键盘导航、焦点管理、读屏语义、Light/Dark 对比度与多语种防溢出）。
   - 约束：把复现/验收截图直接写入 `$BUBAI_OUTPUT_DIR`（`delegate` 会自动挂载到子 Bot 的 Thread 卡片；若手动调 `bub chat post --file` 也会通过父 Turn 凭证安全代传），并明确返回 `VERDICT: PASS/FAIL` 与 `A11Y_VERDICT: PASS/FAIL`。

5. **`<repo>/docs/team/ops.md`**（`<prefix>-team-运维`）
   - 职责：严格拆分为 **`STAGE: PREVIEW`（验收前拉起本地/预发预览服务并验活，严禁推生产）** 与 **`STAGE: RELEASE`（验收 PASS 且门禁确认后执行正式生产发布、线上健康检查与回滚记录）** 两阶段。

---

## Step 3：按角色能力矩阵装载 5 个本地 Bot

推荐的 CLI 与能力映射（可根据本机已安装 CLI 调整）：

| Bot 名称 | 推荐 CLI | 权限模式 | 模型 / Effort | 核心能力 |
|---|---|---|---|---|
| `<prefix>-team-leader` | `antigravity` | `full-access` | 默认 | 强沟通与契约编排，通过 `bub agent delegate` 调度下游 |
| `<prefix>-team-dev` | `antigravity` | `full-access` | 默认 | 强代码理解、重构与单测 |
| `<prefix>-team-ui` | `antigravity` | `full-access` | 默认 | **强制调用 `impeccable` Skill**，固定 `--session` 热复用上下文 |
| `<prefix>-team-i18n` | `antigravity` | `full-access` | 默认 | **每次需求/Bugfix 必过**，固定 `--session` 热复用术语表，输出 `I18N_VERDICT` |
| `<prefix>-team-test` | `codex-app` | `full-access` | `gpt-6.2-sol` / `ultra` | 原生 Chrome 浏览器控制 + Computer Use + 截图验收 |
| `<prefix>-team-运维` | `antigravity` | `full-access` | 默认 | `STAGE: PREVIEW` 预览环境与 `STAGE: RELEASE` 生产发布双阶段运维 |

### 装载方式
1. 在 `~/.bubai/config.json` 的 `localAgents` 中写入（或更新）这 5 个 Bot，每个 Bot 设置：
   - `workingDir`: `<repo>` 绝对路径
   - `permissionMode`: `"full-access"`
   - `agent.description`: 简短一句话角色说明
   - `agent.systemPrompt`: 绑定 `<repo>/docs/team/PROJECT_CONTEXT.md` 与各自角色手册 `<repo>/docs/team/<role>.md`，要求执行任务前先读取手册并严格遵守协作规范。
2. 在 `desktopBindings` 中为每个新 Bot 写入 `{ "autoReply": false }`（默认 `@` 或委托触发，避免群聊乱抢话）。
3. 执行 `bub reload`（或平滑重启 `bub restart`）将 5 个 Bot 激活上线。

---

## Step 4：验证与交付

1. 运行 `bub agent delegate --list`，确认 5 个 Bot 均已注册并在线；
2. 告诉用户文档落盘路径（`<repo>/docs/team/`）、5 个 Bot 的名称/ID/能力配置，以及如何直接 `@<prefix>-team-leader` 发起一条完整的 BUG/需求流水线。
