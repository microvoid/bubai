import {
  auditSanitizedFixtureText,
  type SanitizationLeakFinding,
} from './sanitized-7d-channel-replay';

/**
 * Sanitized real-incident replay fixtures derived from two production/devbox
 * CLI `--text - <<'EOF'` silent-truncation incidents:
 *
 * 1. Incident A (2026-12-29 devbox channel):
 *    A Direct CLI agent published a ~1,150-char main-channel summary via
 *    `bub chat post --kind final --text - <<'EOF'`, attempted a post-final
 *    `--file` upload on `--kind auxiliary --thread self` (which must fail cleanly),
 *    then retried a text-only ~4,650-char Markdown report (with pipe tables,
 *    inline code, HTML tag literals `<li>`, encoded query URLs, and nested lists)
 *    via `bub chat post --kind auxiliary --thread self --text - <<'EOF'`.
 *    Before the fix, both messages silently posted literal `"-"`, which rendered
 *    in the web client as a blank bullet dot.
 *
 * 2. Incident B (2026-12-26 production turn-send-ledger):
 *    A Direct CLI agent sent mid-turn auxiliary updates, then published
 *    `bub chat post --kind final --file <img1> --file <img2> --text - <<'EOF'`
 *    followed by a post-final follow-up note. Before the fix, both images
 *    attached while the message caption silently became literal `"-"`.
 *
 * All real company/product names, internal domains, usernames, repositories,
 * commit SHAs, MR numbers, alert/dashboard/project IDs, local paths, LAN IPs,
 * UUIDs, and tokens have been replaced with synthetic `example.test` / `demo`
 * placeholders while preserving the exact Markdown grammar, scale, and shell
 * heredoc invocation sequences.
 */

// 1x1 transparent PNG bytes so uploaded image attachments exercise real binary MIME handling.
export const SANITIZED_TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

export const INCIDENT_A_MAIN_FINAL_MD = [
  '文档编辑器稳定性与首屏性能优化（方案文档 + MetricsHub 核验 + Wave 1~3 全量修复 + Staging 体验环境真 Chrome 验收）已闭环，待你拍板合入：',
  '- **文档与告警**：协作方案文档已按全部 6 项评审修正与实测数据更新至 rev 44；MetricsHub 上游稳定性 6 条告警与看板 01-14 已全量在位，未重复建。',
  '- **4 个 MR 全绿待合入**：Wave 1 `!101`（15/15 绿，可合入）、Wave 2 `!102`（13/13 绿，已审批，仅待 `owner_alpha`/`owner_beta` 补 1 个 `/scripts/ci` owner 审批）、Wave 3 `!103` & `!104`（均 15/15 绿，可合入）；详见本回复下话题。',
  '- **Staging 真 Chrome 冷启动实测（commit `1111aaaa22` / Build `1.0.1.2400`）**：`doc/list` & `search_nodes` 前移至 1.17~1.91s（最多提前 4.48s、0 重复），`asset/query` 47→24（-48.9%），3D 目录/任务激励/水印均移出 0~1.5s 关键窗口，Opening Marks 0→13 且 LCP 准确归因 `editor-agent`，全程 0 报错；同时如实暴露 3 项残留（`studio_doc_canvas` 提前拉取、权益 6 次重复请求、右侧 Agent 历史消息导致的 LCP 波动）。',
  '- **待拍板**：1）是否确认合入 `!101`、`!103`、`!104` 至 `main`（并联系 `/scripts/ci` owner 补批 `!102`）？2）是否继续单开小单收口上述 3 项实测残留？',
  '',
  '**防自嗨验真**',
  '- 真痛点反膨胀：以 Step 0 真 Chrome 数据推翻 4 个纸面假设（取消 i18n 异步拆层、补齐 `<li>` LCP 归因，并根治组合构建 `draft` 包体超 23 MB 预算 ~35 KB 的重复 schema 打包）。',
  '- 真外部路径+反例：Staging 体验环境实测核验目标构建身份，覆盖正文双轮 + 空文档反例 + 3D 浮窗 + 输入框 0 Long Task + 路由切换，全程 0 console/pageerror，未粉饰 3 项残留差距。',
  '- 产品去仪式感与规范：主仓 `feat/editor-row` 零污染、单提交均 ≤1000 行、无公共样式/SDK 边界/中文 fallback 越界、严格止步于合入与发版红线前。',
].join('\n');

export const INCIDENT_A_THREAD_DETAIL_MD = [
  '### 一、方案文档与监控告警现状',
  '- **方案文档**：https://docs.example.test/docx/DemoPerfPlanRev44 已手术式更新（rev 17 → rev 44，保留原双图与内嵌文档引用，落盘 6 项评审修正、Step 0 真 Chrome 基线、`!103`/`!104` 与 01-14 MetricsHub 基线）。',
  '- **MetricsHub 上游稳定性**：线上已核验 6 条告警（`alert-101`、`alert-102`、`alert-103`、`alert-104`、`alert-105`、`alert-106`）及看板 `board-11`、`board-12` 已于 01-14 全量创建校准，未重复写入。',
  '',
  '### 二、4 个 MR 交付状态（target 均为 `main`，均未合入）',
  '| Wave | MR 链接 | 分支 & 最新 Commit | CI 检查 | 独立评审 & 审批 | 可合入状态 |',
  '|---|---|---|---|---|---|',
  '| Wave 1 | https://git.example.test/acme/editor-web/merge_requests/101 | `perf/editor-wave1-observability-i18n-chunk` (`101a0b0c0d`) | 15/15 全绿 | 1 轮 0 阻塞，已审批 (`appr-101`) | ✅ `mergeable=true` |',
  '| Wave 2 | https://git.example.test/acme/editor-web/merge_requests/102 | `perf/editor-wave2-cold-start-prefetch-defer` (`102e1f2a3b`) | 13/13 全绿 | 3 轮 0 阻塞，已审批 (`appr-102`) | ⏳ 待 `/scripts/ci` owner（`owner_alpha`/`owner_beta`）补 1 个审批 |',
  '| Wave 3 | https://git.example.test/acme/editor-web/merge_requests/103 | `fix/editor-perf-batch-query-dedup` (`103c4d5e6f`) | 15/15 全绿 | 合并评审 0 阻塞，已审批 (`appr-103`) | ✅ `mergeable=true` |',
  '| Wave 3 | https://git.example.test/acme/editor-web/merge_requests/104 | `fix/agent-composer-input-rerender` (`104a7b8c9d`) | 15/15 全绿 | 合并评审 0 阻塞，已审批 (`appr-104`) | ✅ `mergeable=true` |',
  '',
  '### 三、Staging 组合体验环境与真 Chrome 冷缓存前后对比',
  '- **体验分支**：`preview/editor-perf-w1-w2-w3-20260115` | Commit `1111aaaa2222bbbb3333cccc4444dddd5555eeee` | Build `acme/studio/editor_web` `1.0.1.2400` | Pipeline `pipe-501` / Deployment `deploy-901`（无后台泳道，144 条业务请求均未携带 `x-preview-lane`）',
  '- **编辑器直达体验链接**：https://app.example.test/envs/injectors/v3?branch=preview%2Feditor-perf-w1-w2-w3-20260115&ignore_env=1&redirect_url=https%3A%2F%2Fapp.example.test%2Fstudio%2Fdetail%2Feditor%3FprojectId%3D90001001&domains=',
  '',
  '**真 Chrome 禁用缓存冷启动对比（Step 0 基线 → 本次实测，单位 ms）**',
  '| 指标 | 正文 `90001001` 冷启动 1 | 正文 `90001001` 冷启动 2 | 空文档 `90001002`（反例） |',
  '|---|---:|---:|---:|',
  '| FCP | 1121.6 → **716.8** | 518.3 → 944.8 | — → 972.4 |',
  '| LCP | 6521.9 → **4417.0** (-32.3%) | 4185.2 → 5478.4 (+30.9%) | 4532.2 → **3905.9** (-13.8%) |',
  '| LCP 元素归因 | `LI` (`null`) → **`LI` (`editor-agent`)** | `LI` (`null`) → **`LI` (`editor-agent`)** | `IMG` (`editor-status`) |',
  '| Opening Marks | 0 → **13** | 0 → **13** | 0 → **13** |',
  '| `doc/list` 发起 | 5647 → **1166.7** (×1) | 2572 → **1907.7** (×1) | 3498 → **2201.1** (×1) |',
  '| `search_nodes` 发起 | 5647 → **1166.9** (×1) | 2572 → **1907.9** (×1) | 3499 → **2201.4** (×1) |',
  '| `asset/query` 次数 | 47 → **24** (-48.9%) | 44 → **24** (-45.5%) | 3 → 3 |',
  '| `get_available_model_list` | 7 → 6（0~1.5s **0 次**，`timeline` 0 次，3D 延后至 5.87s） | 7 → 6（0~1.5s **0 次**，3D 延后至 6.92s） | 7 → 6（3D 延后至 6.05s） |',
  '| `task_panel` / `get_settings` | **2860.7** / **3481.9** | **3597.3** / **4689.8** | **3612.0** / **4424.6** |',
  '| `console.error` / `pageerror` | **0 / 0** | **0 / 0** | **0 / 0** |',
  '',
  '- **只读交互与反例回归**：打开右侧模型/偏好浮窗，文本模型、3D 引擎模型（高级/旗舰/极速）与 Mesh Engine 3.0 选项正常显示；输入框键入「测试输入流畅度」期间 **0 Long Task** 并已清空未发送；切换至空文档渲染正常。首屏实测截图（`editor-perf-after.png`）与完整采集数据（`after-verification.json`）已留档备查。',
  '- **实测暴露的 3 项后续可优化残留**：',
  '  1. `studio_doc_canvas` 仍在编辑器页首屏 2.78~4.33s 发起（`studio_doc_timeline` 已清零）；',
  '  2. 商业化 3 个权益接口（`benefit_metadata`、`batch_get_user_benefit`、`user_credit`）仍各发 2 次共 6 次；',
  '  3. 正文最终 LCP 元素仍是右侧三合一 Agent 历史消息 `<li>`（已归因 `editor-agent`），两轮均值 LCP 改善 7.6% 但单次仍有波动，后续需专项优化右侧历史消息首屏渲染。',
  '',
  '### 四、各轮独立静态代码评审问题与修复摘要',
  '- **`!102` 第 1 轮评审（1 阻塞 + 4 项建议，全部修复并复审通过）**：',
  '  - **阻塞问题**：原实现在编辑器页把 3D 模型目录永久锁死在「打开偏好浮窗后才加载」，如果用户不打开浮窗直接触发 3D Skill，会导致 3D Skill 守卫直接拒绝或跳过商业化前置校验。**修复**：改为首屏 0~1.5s 不抢占、1.5s + 浏览器空闲窗口自动预热，且打开浮窗立即激活；补充双路径单测，并在真 Chrome 体验环境实测验证 5.87~6.92s 空闲预热及浮窗 3D 偏好正常。',
  '  - **其余修复**：抽出公共空闲调度工具消除重复代码；分享页跳过任务激励调度；详情页水印延迟去除路由字面量判断以通过 `canvas-boundary` 棘轮校验并统一 `storage`/`focus` 即时刷新；启动预取补齐 `docNodeId`/`canvasDraft=1`/`shareId`/`teamId`/`x-preview-lane` 边界保护；补齐 `startup-client` 双向契约单测。',
  '- **`!102` 第 2 轮评审（0 阻塞，2 条小建议已合入第 3 轮）**：对齐泳道参数名 `x-preview-lane` 与 trim-first 读取；为 `app-root` 任务激励就绪态补齐短路守卫。',
  '- **`!102` 第 3 轮增量评审（commit `102e1f2a3b`，0 阻塞通过）**：首次组合构建触发 `timeline-bundle` 超 23 MB `draft JavaScript` 预算 3,060 字节，根因是 `initialize-personal-workspace` 静态导入 `api-startup` 导致 runtime 重复打包全量 startup wire schema（~35 KB）；改为 type-only 导入并由 runtime 注入复用已加载的 `StudioApiService` 后，组合构建与 `!102` CI 全绿通过。留存 3 条低风险非阻塞备注（fallback 轮询复用实例、`_startWorkspaceRead` 复用 `readParam`、单测独立冷运行预热），暂未修改。',
  '- **`!101` 独立评审（0 阻塞通过）**：留存 2 条低风险非阻塞备注（全屏弹窗区脚本段标记与系统时钟回拨保护），暂未修改。',
  '- **`!103` & `!104` 合并冲突独立评审（0 阻塞通过）**：确认正向合并 `origin/main` 后的两处逻辑与单测冲突解决完整保留双方语义，无回归。',
  '',
  '### 五、工作区恢复与未验证边界',
  '- **工作区状态**：全程在独立隔离 worktree 执行，主工作区（`feat/editor-row`）与本地未提交改动零触碰。',
  '- **未验证边界**：海外区域与团队空间未做真机体验验收（团队空间跳过与路由中止已由单测覆盖）；线上大盘 P75/P95 收益待合入发布后按 MetricsHub `editor-agent` / `editor-body` 分区观察。',
].join('\n');

export const INCIDENT_A_TRAILING_AGENT_TEXT =
  '已完成全量交付并通过主频道精简结论与话题详情汇报完毕（`--kind final` 已发布，无需重复推送）。';

export const INCIDENT_A_AFTER_VERIFICATION_JSON = JSON.stringify(
  {
    scenario: 'sanitized-cold-start-replay',
    branch: 'preview/editor-perf-w1-w2-w3-20260115',
    commit: '1111aaaa2222bbbb3333cccc4444dddd5555eeee',
    runs: [
      { projectId: '90001001', fcpMs: 716.8, lcpMs: 4417.0, openingMarks: 13, consoleErrors: 0 },
      { projectId: '90001002', fcpMs: 972.4, lcpMs: 3905.9, openingMarks: 13, consoleErrors: 0 },
    ],
  },
  null,
  2,
);

export const INCIDENT_B_MID_AUX_1_MD =
  '阶段 1 完成：场景 A/B 渲染队列已启动，待出图后随 `--kind final` 一并交付。';

export const INCIDENT_B_MID_AUX_2_MD = [
  '阶段 2 完成：两张冷色调对比图已写入 `$BUBAI_OUTPUT_DIR`，准备附带 Markdown 说明结单：',
  '- `render-shot-alpha.png`（1920×1080）',
  '- `render-shot-beta.png`（1920×1080）',
].join('\n');

export const INCIDENT_B_FINAL_WITH_FILES_MD = [
  '两版雪景场景成图已生成完毕，已随本条 `--kind final` 一并附原图：',
  '- **场景 Alpha（`render-shot-alpha.png`）**：林间晨雾冷光，镜头焦段 `35mm`，对比度校准通过。',
  '- **场景 Beta（`render-shot-beta.png`）**：山谷黄昏逆光，镜头焦段 `50mm`，暗部噪点抑制通过。',
  '- 后续微调参数见本回复下话题说明。',
].join('\n');

export const INCIDENT_B_POST_FINAL_THREAD_MD = [
  '### 渲染参数留档（post-final 话题补充）',
  '- 采样步数：`28` | CFG：`6.5` | 种子：`42001` / `42002`',
  '- 两条 `--file` 附件已随主回复落盘，本话题仅补发纯文本参数，不触发 post-final 上传冲突。',
].join('\n');

export const SANITIZED_INLINE_BULLET_LIST_MD = [
  '- 保留普通列表首行（不应被误判为 `--text -` stdin 别名）',
  '- 第二行包含 `inline-code` 与连字符 - 原文透传',
].join('\n');

export const SANITIZED_HANDOFF_SUMMARY_MD = [
  '已收口 Wave 1~3 验收与冷启动基线：',
  '- 下回合优先跟踪 `!102` 的 `/scripts/ci` owner 审批状态',
  '- 保留 `editor-perf-after.png` 与 `after-verification.json` 验收对照口径',
].join('\n');

export const SANITIZED_SCHEDULE_PROMPT_MD = [
  '静默巡检 `!102` 审批与 CI 流水线状态：',
  '- 若全部通过，直接汇报可合入结论',
  '- 若有失败节点，附根因摘要与恢复建议',
].join('\n');

export const SANITIZED_CHAT_SEND_MD = [
  '### `bub chat send --text -` 多行 heredoc 回归验证',
  '- 支持反引号 `` `code` ``、引号 `"quoted"` 与表格 `| A | B |` 原文直发。',
].join('\n');

export const SANITIZED_THREAD_DIRECT_REPLY_MD =
  '已在话题内直接单条回复（拒绝 `--thread self` 拆发两条消息）。';

const EXTRA_SANITIZATION_RULES: ReadonlyArray<{ rule: string; regex: RegExp }> = [
  {
    rule: 'non_example_http_url',
    regex: /https?:\/\/(?!(?:[a-z0-9-]+\.)?example\.(?:test|com|org)\b|127\.0\.0\.1\b|localhost\b)[^\s)'"`<>]+/gi,
  },
  {
    rule: 'long_opaque_numeric_id',
    regex: /\b\d{10,}\b/g,
  },
  {
    rule: 'real_local_state_dir',
    regex: /~\/\.bubai(?:-dev)?\b/g,
  },
];

/**
 * Runs both the shared 7-day replay sanitization rules (RFC1918 IPs, OS user
 * home paths, credentials, production origins, UUIDv4s, non-example emails)
 * and stricter structural rules ensuring only `example.test/com/org` URLs and
 * short synthetic IDs appear in the incident fixture.
 */
export function auditSanitizedStdinIncidentFixture(text: string): SanitizationLeakFinding[] {
  const findings = [...auditSanitizedFixtureText(text)];
  for (const { rule, regex } of EXTRA_SANITIZATION_RULES) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      findings.push({ rule, match: m[0] });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}
