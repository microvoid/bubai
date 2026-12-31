import {
  auditSanitizedFixtureText,
  type SanitizationLeakFinding,
} from './sanitized-7d-channel-replay';

/**
 * Sanitized real-incident replay fixture derived from the 2026-12-30/31 production
 * incident where two 600s silent recurring schedules on the same thread repeatedly
 * collided on a persistent Antigravity ACP (`agy acp --stdio`) session:
 *
 * 1. Cold-Start Coalesce Drop (22× HTTP 400 `bridge.coalesced_followup_dropped`):
 *    On a cold ACP process (`session/resume` / `session/new` still initializing so
 *    `steeringOpen` is false), the second concurrent schedule fell back to
 *    Single-Inbox Coalesce. When the host schedule finished, `POST /api/bot/turns/followup`
 *    rejected the absorbed schedule's server-synthesized `triggerMessageId` (absent from
 *    `messages`) with HTTP 400 and permanently dropped the follow-up.
 *
 * 2. Warm-Pool Sub-Millisecond Baton-Inversion Crash (10× `Antigravity ACP returned
 *    no final reply` + `session/close` mis-kill out of 22 warm dual-prompt collisions):
 *    Because `DirectSessionPool` idle TTL (15m) exceeds the 10m schedule cadence,
 *    every post-cold-start cycle reused the warm `agy acp` process. Both schedules
 *    fell in the same 1s scheduler tick, delivering two `session/prompt` RPCs 0.5–2.9ms
 *    apart. When gen 2 entered the ACP server lock first and gen 1 superseded it,
 *    the server resolved gen 2 immediately with empty `end_turn` while gen 1 continued
 *    running. The old `generation < promptGeneration` check misread gen 2's empty
 *    handoff as turn completion, threw `Antigravity ACP returned no final reply`, and
 *    `DirectSessionPool` evicted + sent `session/close`, killing the live gen 1 turn.
 *
 * All real workspace/channel/game/bot/user names, UUIDv4s, local paths, log filenames,
 * LAN IPs, and production URLs have been replaced with synthetic demo placeholders.
 */

export const SANITIZED_INCIDENT_PROFILE = {
  /** Real incident cadence (10m) vs DirectSessionPool idle TTL (15m). */
  scheduleIntervalSec: 600,
  sessionPoolIdleTimeoutSec: 900,
  /** Observed counts across the 5-hour overnight loop before cli v0.1.59. */
  observedWarmCollisions: 22,
  observedBatonInversionMisKills: 10,
  observedCoalesced400Drops: 22,
  /** Sub-millisecond/low-ms dual-prompt gap that triggered ~45% baton inversion. */
  warmInversionGapMsRange: [0.5, 2.9] as const,
  /** Wider gap observed in the morning window where 6 consecutive dual runs had 0 crashes. */
  staggeredSafeGapMsRange: [73, 99] as const,
} as const;

export const SANITIZED_CHANNEL_NAME = 'demo-release-ops';
export const SANITIZED_OTHER_CHANNEL_NAME = 'demo-secondary-ops';
export const SANITIZED_BOT_NAME = 'Release Lead Bot';
export const SANITIZED_BOT_EXTERNAL_ID = 'direct-antigravity-release-lead';

export const SANITIZED_THREAD_ROOT_MESSAGE =
  '跟进发布前两个串行巡检队列：Milestone-A（构建产物核验）与 Milestone-B（回归门槛核验），均开启静默定时巡检。';

export const SANITIZED_THREAD_CONTEXT_NOTE = [
  '已为两条队列建立看板并接入串行巡检（静默模式，无异常不刷屏）：',
  '- **Milestone-A**：`artifacts/board-milestone-a.json`（构建产物与签名校验）',
  '- **Milestone-B**：`artifacts/board-milestone-b.json`（边界条件与端到端回归）',
].join('\n');

export const SANITIZED_SCHEDULE_A_TITLE = '巡检队列 Milestone-A（构建产物核验）';
export const SANITIZED_SCHEDULE_A_PROMPT =
  'SILENT_PATROL_TASK_A: 检查 artifacts/board-milestone-a.json 状态；若前置批次仍在运行则保持静默等待，完成后再流转。';

export const SANITIZED_SCHEDULE_B_TITLE = '巡检队列 Milestone-B（回归门槛核验）';
export const SANITIZED_SCHEDULE_B_PROMPT =
  'SILENT_PATROL_TASK_B: 检查 artifacts/board-milestone-b.json 状态；若前置批次仍在运行则保持静默等待，完成后再流转。';

export const SANITIZED_SILENT_PATROL_REPLY_A =
  'INTERNAL_PATROL_A_OK: Milestone-A 看板仍处于等待前序收口状态，本轮保持静默无对外推送。';

export const SANITIZED_SILENT_PATROL_REPLY_B =
  'INTERNAL_PATROL_B_OK: Milestone-B 看板仍处于等待 Milestone-A 收口状态，本轮保持静默无对外推送。';

export const SANITIZED_SILENT_BATON_COMBINED_REPLY =
  'INTERNAL_PATROL_BATON_OK: 已在同一热会话中顺序核对 Milestone-A 与 Milestone-B 状态，均正常待命，无异常需汇报。';

export const SANITIZED_HUMAN_CHECKIN_QUERY =
  '顺便汇报一下 Milestone-A 和 Milestone-B 目前的排队进度？';

export const SANITIZED_HUMAN_VISIBLE_REPLY_MD = [
  '**当前巡检进度（人类追问可见回执）**：',
  '- `Milestone-A`：构建核验待命，状态正常；',
  '- `Milestone-B`：排队紧跟 Milestone-A，无报错或进程中断。',
].join('\n');

export const SANITIZED_SECOND_THREAD_ROOT_MESSAGE =
  '验证混入人类追问时静默续跑必须自动转为可见回复，以及单路真实空回复必须继续报错。';

export const SANITIZED_GENUINE_EMPTY_REPLY_QUERY =
  'FORCE_GENUINE_EMPTY_REPLY: 验证无并发接力时真实空回复仍必须暴露失败卡片';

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
    rule: 'acp_server_timestamped_log',
    regex: /\bacp-server-\d{8}_\d{6}-\d+\.log\b/gi,
  },
  {
    rule: 'direct_prod_agent_uuid',
    regex: /\bdirect-(?:antigravity|codex-app|claude)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  },
  {
    rule: 'internal_corp_domain',
    regex: /\bfeishuapp\.com\b|\bbytedance\.net\b|\bjianying\.com\b/gi,
  },
];

/**
 * Verifies zero leakage of production domains, UUIDv4s, direct agent UUIDs,
 * local home/state paths, timestamped ACP server logs, LAN IPs, or credentials.
 */
export function auditSanitizedScheduleBatonFixture(text: string): SanitizationLeakFinding[] {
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
