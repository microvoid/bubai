import {
  auditSanitizedFixtureText,
  type SanitizationLeakFinding,
} from './sanitized-7d-channel-replay';

/**
 * Sanitized real-incident replay fixtures derived from two devbox/production
 * incidents reported on 2026-12-29 & 2026-12-30:
 *
 * 1. Busy-Thread Follow-Up Query Incident (2026-12-30 devbox & Feishu doc comment):
 *    Inside a busy long-running thread (host Antigravity ACP turn still executing),
 *    the operator sent read-like follow-up questions ("看看这 3 项修复有没有初步结论？",
 *    "啥时候引入的？", external URL + "你先查一下", or even "/ro ..."). Previously,
 *    the removed Phase 3 Read-Only Sidecar misrouted these follow-ups into a downgraded
 *    `read-only` (`--sandbox` + `plan`) ACP sidecar where `git log` / `SKILL.md` /
 *    `bub chat history` were blanket-denied and `agy acp` exited with empty prose
 *    ("Antigravity ACP returned no final reply").
 *    Invariant locked in here: busy-thread follow-ups MUST stay on the host session
 *    via Live Steer / Single-Inbox Coalesce with full host permissions and context,
 *    NEVER spawning a read-only sidecar or downgrading a writable bot to `plan`.
 *
 * 2. Progress Card Premature Truncation Incident (2026-12-29 production):
 *    The running `AgentProgressCard` rendered >96-char thought headlines and
 *    >64-char shell commands prematurely chopped at 96 / 64 characters.
 *
 * All real company/product names, person names, internal domains, usernames,
 * UIDs, project/app IDs, local paths, LAN IPs, and UUIDs have been replaced
 * with synthetic `example.test` / `demo` placeholders.
 */

export const SANITIZED_THREAD_ROOT_MESSAGE =
  '@Lead Ops Bot 帮我看一下近 24 小时核心大客在工作台的活跃情况和告警明细';

export const SANITIZED_THREAD_PRIOR_ALERT_MD = [
  '🚨 **工作台大客体验排障台 突破告警**（`2026-12-30 18:51` · 主线版本 `1.0.1.2500`）',
  '- **主线画布 INP 超阈值**：近 1h INP P75 达 **1624ms**（阈值 `> 1000ms`）；24h 画布 P75 为 **864ms**。',
  '- **受影响大客（近 1h 样本 1 位）**：账号 `acct_demo_101`（峰值 `/studio/edit` **1624ms**）。',
  '- **其他指标**：主线近 1h JS 异常 3 次、白屏 0 次。',
].join('\n');

export const SANITIZED_HOST_BUSY_QUERY =
  '@Lead Ops Bot 把文档里的架构图替换成飞书画板，同时核查一下近两日核心大客生成量波动';

export const SANITIZED_HOST_BUSY_REPLY_MD = [
  '**结论：文档画板已替换完成，且核查确认近两日生成量下降约 44%~48% 源于头部主力账号减产**，并非漏统计或埋点故障。',
  '',
  '- **新项目盘点（14 日全量核查）**：原 5 项目仅剩 `proj_demo_01` 在产；新发现 3 个主力项目 `proj_demo_11`、`proj_demo_12`、`proj_demo_13`。',
].join('\n');

export const SANITIZED_DOC_COMMENT_READONLY_LIKE_FOLLOWUP =
  '@Lead Ops Bot 看看这 3 项修复有没有初步结论？顺便 `git log` 核对一下最近提交';

export const SANITIZED_EXTERNAL_URL_FOLLOWUP = [
  'https://apps.example.test/app/app_demo01',
  '',
  '@Lead Ops Bot 参考这里面的对标大客代表 Alpha 这种大客的客户，都可以加进来；',
  '',
  '你先查一下，要加哪些，以及怎么加',
].join('\n');

export const SANITIZED_STEERED_FOLLOWUP_REPLY_MD = [
  '已直接在主会话完整权限下核对完 3 项修复进展与外部应用名单（`git log` 正常放行，无只读降级）：',
  '',
  '1. **3 项修复初步结论**：全部已在主分支合入，回归指标 `fix_alpha_01` / `fix_beta_02` / `fix_gamma_03` 均趋稳。',
  '2. **待加入对标大客**：建议新增 **3 个对标大客团队**（`team_alpha_01`、`team_beta_02`、`team_gamma_03`）。',
].join('\n');

export const SANITIZED_WHEN_INTRODUCED_FOLLOWUP =
  '@Lead Ops Bot 啥时候引入的？';

export const SANITIZED_EXPLICIT_RO_PREFIX_FOLLOWUP =
  '@Lead Ops Bot /ro 顺便查一下当前分支引用和配置状态';

export const SANITIZED_PHASE2_COMBINED_REPLY_MD =
  '主会话已直接完成核对（未触发任何只读旁路降级）：引入时间与当前分支状态 `branch_demo_ok` 均已核实无误。';

export const SANITIZED_LONG_THOUGHT_HEADLINE =
  'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the progress adapter truncation boundary and ACP tool metadata is required before releasing the fix.';

export const SANITIZED_LONG_SHELL_STEPS: ReadonlyArray<{
  id: string;
  command: string;
  expectedSummary?: string;
}> = [
  {
    id: 'acp-step-git-fetch',
    command: 'git fetch origin --quiet && git status --short && git log -n 8 --oneline origin/main',
    expectedSummary: '拉取代码',
  },
  {
    id: 'acp-step-git-log',
    command: 'git log -n 10 --oneline -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts',
    expectedSummary: '查看提交历史',
  },
  {
    id: 'acp-step-node-eval',
    command:
      'node -e \'const fs = require("fs"); const lines = fs.readFileSync("packages/bot-adapters/src/core/progress/narrative.ts", "utf8").split("\\n"); console.log(lines.length);\'',
  },
  {
    id: 'acp-step-rg-ledger',
    command:
      'rg -l \'"content": "-"\' /tmp/demo-state/turn-send-ledger /tmp/demo-state-alt/turn-send-ledger',
    expectedSummary: '搜索代码',
  },
];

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
  {
    rule: 'internal_feishuapp_domain',
    regex: /\bfeishuapp\.com\b|\bbytedance\.net\b|\bjianying\.com\b/gi,
  },
];

/**
 * Verifies zero leakage of real internal URLs, LAN IPs, local paths, UUIDv4s,
 * numeric UIDs/project IDs, or local state directories in the sanitized fixture.
 */
export function auditSanitizedBusyThreadFixture(text: string): SanitizationLeakFinding[] {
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
