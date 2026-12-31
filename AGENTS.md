# BubAI Engineering & Product Guardrails

> 仓库唯一顶层规则入口（供所有人类开发者、本地 CLI Agent 与团队协作 Bot 共享）。详细项目画像与分工见 `docs/team/PROJECT_CONTEXT.md` 与 `docs/team/{leader,dev,test}.md`。

## 六条铁律（反 AI 官僚主义 / 反自嗨）

### 一、研发与团队（3 条）
1. **反「99.4% 严谨度自嗨」**：单测全绿 / 全 Mock ≠ 用户可用。涉及服务端、桥接、CLI 或 UI 的改动必须锚定**真实外部路径**（真 PGlite 集成 / 真 Chrome / 真飞书 / 真 CLI 子进程）+ 至少 **1~3 条反例**（权限拒绝、跨租户/跨频道隔离、空态/超时、失败降级）。
2. **反「元工厂膨胀」与反过度设计**：S 级小改（1~2 文件）直接落地自验，绝不为流程完整强拉多 Bot 串行审批、写长篇 RFC 或**新增常驻监控 Bot 来监督过度设计**；跨模块改动最多写 **10 行边界清单**（范围与不动区 / 契约 / ≥3 条反例）。严禁在 `docs/` 根目录新建 `docs/rfc-*.md`（历史 RFC 归档于 `docs/archive/`）。三条防过度设计硬闸门：① **禁止顺手开 Phase N**：前期方案解决主痛点后，须有真实线上卡点案例才允许扩新机制；② **二撞止损律（Strike-2 Kill）**：新特性上线连撞故障且需要堆数百行分类/白名单/兜底胶水时，默认优先砍掉下线，绝不护沉没成本；③ **大扩张三问**：单次净增 > 800 行非测试业务代码或跨 ≥ 10 文件新建机制前，须答清「现有主线真解不了的 1 个线上案例 / 不做会怎样 / 能否 1 个 commit 干净删掉」。
3. **真实故障永远高于架构升级，且修故障须先横向展开、不单点打补丁**：主链路断掉（消息不回、上下文错乱、桥接/权限失效）无条件暂停基建重构先修故障；排查缺陷时严禁只针对表面单点症状贴一条特判/兜底补丁了事，须先适度横向展开（拉全量日志、扫同链路/同类适配器与上下游调用方、辨清共性根因与相邻盲区），用极简收敛方案横向治本（同时严守铁律 2，不借机造重型框架），并沉淀脱敏回归/E2E 用例；架构升级仅由真实痛点拉动、小步交付。

### 二、BubAI 产品方向（3 条）
4. **默认「去仪式感」**：单 Bot 能解决的绝不诱导拆群演；多 Agent 委派默认静默（`progress-only` / `bub agent delegate --silent` 且严禁硬编码 `--timeout-ms`），让对话流聚焦「需求 → 结果」。
5. **「真实交付物」一等公民 + 全量 UX 必过 Impeccable**：卡片、UI 与结单汇报突出可体验结果（Preview 链接、真机截图、PR/CI、代码改动、线上健康），隐藏或折叠过程表演（工具计数、步数等 vanity metrics）；**所有面向用户的 UX / UI 改动（无论大小，含首页、弹窗、表单、设置、卡片与文案布局）在进入验收与交付前必过 `impeccable` skill（读取 `.impeccable.md` + `distill` / `craft-floor` 并以真实视口截图肉眼审视去重去噪）**。
6. **紧贴真实业务入口**：优先打磨飞书桥接、CLI、外部告警与 PR/Issue 等真实触发与回写闭环，不做脱离一线场景的孤岛特性。

---

## 每次迭代 / 修复必过双门禁

### 1. 机检门禁（零 LLM 成本，合入前必跑）
```bash
pnpm check:ship
```
自动核验：团队规则与本地配置防漂移（`ops-sync-team.mjs --offline`，禁止未归档 `docs/rfc-*.md` 与 `--timeout-ms` 硬编码）、Tier-1 多语言（`pnpm i18n:check`）、零钥匙串红线、headless Chrome 隔离红线（`tests/unit/headless-chrome-isolation.test.ts`）、静态无障碍红线、产品去仪式感回归（进度卡/交付物条）、API 400 行与架构边界 lint，以及分支 Diff 膨胀与测试配对预警。

### 2. 人检 3 行「防自嗨验真」（每次结单 / 申请合入 `origin/main` 或发布前必附）
- **真痛点 / 反膨胀**：解决哪个具体问题；确认未增加多余流程税 / 新常驻 Bot / 长篇 RFC。
- **真外部路径 + 反例**：列出非纯 Mock 的真实运行证据与至少 1~3 条反例结果（纯文档/配置改动注明实跑校验命令）。
- **产品去仪式感 & Impeccable**：若涉任何 UX / UI / 交互 / 工作流，确认已过 `impeccable` skill（无盒中盒/重复文案/竞争主按钮/过程表演噪音且突出交付物）；否则写 `N/A`。

---

## 永久安全红线与人类硬门禁
- **严禁访问操作系统钥匙串 + Headless Chrome 隔离**：任何端、CLI、测试或脚本严禁调用 macOS/iOS Keychain、`keyring`、`keytar`、`security` 钥匙串命令；自启 Chrome 自动化必带 `--use-mock-keychain --password-store=basic`（`tests/unit/no-keychain-access.test.ts`）与 `--disable-extensions --disable-background-networking`（`CHROME_HEADLESS_ISOLATION_ARGS`，`tests/unit/headless-chrome-isolation.test.ts`）；交互式真实 Chrome / 已登录浏览器操作统一归口 `bubai-team-test`（`codex-app`）。
- **严禁泄露凭证**：禁止提交或打印 `.env`、`~/.bubai/config.json`、Token 或密钥。
- **自动推进 vs 硬门禁**：本地排查、隔离 worktree 修复、测试与 Preview 自动推进；**S/M 级低风险小改动与常规缺陷修复**（无破坏性 DB Schema 迁移、无核心安全/认证/计费大改，且已过 `pnpm check:ship`、相关真实集成测试与严格全语种 `i18n:check --strict-all-locales`）**可直接合入 `origin/main` 并触发 Web/Server 生产更新（`deploy-v*`）及按需 CLI 补丁发版（`cli-v*`），无需二次确认**；**L 级大改/破坏性迁移、移动端/桌面端发版（`ios-v*` / `desktop-v*`）、遥测/CDN 基础设施变更（`telemetry-v*` / `cf-cdn-*`）、修改或删除线上生产 Bot 仍必经人类明确确认**。
