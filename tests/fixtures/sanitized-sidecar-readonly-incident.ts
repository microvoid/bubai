import {
  auditSanitizedFixtureText,
  type SanitizationLeakFinding,
} from './sanitized-7d-channel-replay';

/**
 * Sanitized real-incident replay fixtures derived from two devbox/production
 * incidents reported on 2026-12-29 & 2026-12-30:
 *
 * 1. Read-Only Sidecar Permission Block Incident (2026-12-30 devbox thread):
 *    Inside a busy long-running operations thread (with prior metrics alerts),
 *    the primary agent turn was investigating a key-account generation drop
 *    when the operator sent a follow-up 1 minute later containing an external
 *    app URL plus semi-write intent ("参考这里面对标大客的客户，都可以加进来；
 *    你先查一下，要加哪些，以及怎么加"). Previously, the read-only sidecar
 *    classifier misrouted this message into a downgraded `read-only` ACP
 *    sandbox, where `read_file` on `~/.agents/skills/lark-apps/SKILL.md` was
 *    blanket-denied and `agy acp` exited with empty prose
 *    ("Antigravity ACP returned no final reply"). The same crash also hit
 *    `.git/packed-refs` and `bub chat history` across 4 turns in 2 days.
 *
 * 2. Progress Card Premature Truncation Incident (2026-12-29 production):
 *    The running `AgentProgressCard` rendered >96-char thought headlines and
 *    >64-char shell commands prematurely chopped at 96 / 64 characters with a
 *    large blank gap on the right, and `antigravity-acp` dropped the raw
 *    command `detail` so steps had no expand chevron.
 *
 * All real company/product names, person names, internal domains, usernames,
 * UIDs, project/app IDs, local paths, LAN IPs, and UUIDs have been replaced
 * with synthetic `example.test` / `demo` placeholders while preserving the
 * exact conversational structure, timing, wire format, and character lengths.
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
  '@Lead Ops Bot 大客的视频生成量好像变少了，这里可以查一下账号看看是不是有新项目之类的';

export const SANITIZED_HOST_BUSY_REPLY_MD = [
  '**结论：确有主力新项目（原监控 5 项目中 4 个已停产），但即使算上全部新项目，近两日生成量仍下降约 44%~48%**——主因是头部主力账号减产/离线，并非漏统计或埋点故障。',
  '',
  '- **新项目盘点（14 日全量核查）**：原 5 项目仅剩 `proj_demo_01` 在产；新发现 3 个主力项目 `proj_demo_11`、`proj_demo_12`、`proj_demo_13`。',
].join('\n');

export const SANITIZED_EXTERNAL_URL_SEMI_WRITE_FOLLOWUP = [
  'https://apps.example.test/app/app_demo01',
  '',
  '@Lead Ops Bot 参考这里面的对标大客代表 Alpha 这种大客的客户，都可以加进来；',
  '',
  '你先查一下，要加哪些，以及怎么加',
].join('\n');

export const SANITIZED_EXTERNAL_URL_FOLLOWUP_REPLY_MD = [
  '已结合外部应用名单与当前监控配置完成核查，建议新增 **3 个对标大客团队**（`team_alpha_01`、`team_beta_02`、`team_gamma_03`）：',
  '',
  '1. **待加入清单**：按近 14 日活跃度排序，优先纳入上述 3 组大客账号。',
  '2. **接入方式**：更新监控配置文件中的 `watchAccounts` 列表并重启定时巡检即可生效，确认后我立即写入。',
].join('\n');

export const SANITIZED_EXPLICIT_RO_SKILL_QUERY =
  '/ro 查一下平台应用技能文档和当前分支引用状态';

export const SANITIZED_EXPLICIT_RO_SKILL_REPLY_MD =
  '只读检查完成：已读取 `demo-apps/SKILL.md` 与 `.git/packed-refs`，当前主分支基线正常。';

export const SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_QUERY =
  '/ro 顺便查一下频道历史并核对最新配置状态';

export const SANITIZED_EXPLICIT_RO_SHELL_FALLBACK_REPLY_MD =
  '已自动切换至主会话完成历史记录与配置核对：近 10 条频道记录完整，无遗漏告警。';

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

const EXTRA_SIDECAR_SANITIZATION_RULES: ReadonlyArray<{ rule: string; regex: RegExp }> = [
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
export function auditSanitizedSidecarIncidentFixture(text: string): SanitizationLeakFinding[] {
  const findings = [...auditSanitizedFixtureText(text)];
  for (const { rule, regex } of EXTRA_SIDECAR_SANITIZATION_RULES) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      findings.push({ rule, match: m[0] });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}
