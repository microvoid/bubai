import {
  auditSanitizedFixtureText,
  type SanitizationLeakFinding,
} from './sanitized-7d-channel-replay';

/**
 * Sanitized real-incident replay fixture derived from the 2026-12-31 production
 * incident where a long-running Antigravity ACP (`agy acp --stdio`) lead bot
 * executed 14 model/tool turns (~5 minutes) under shared consumer OAuth concurrency
 * (3 active ACP workers) before upstream returned HTTP 403 `PERMISSION_DENIED`
 * ("Verify your account to continue."), which `agy acp` collapsed into a single
 * `\n⚠ Verification Required\n` banner followed by `stopReason: "end_turn"`.
 *
 * Paired with the broader failure taxonomy audited on the same day:
 * - Mid-turn `Verification Required` after tool side effects (must preserve phase/tool
 *   diagnostics, must NEVER silently re-run from scratch on a fallback CLI, and must
 *   record short auth-pool cooldown + structured error telemetry)
 * - Shared OAuth auth-pool cooldown routing for sibling fallback-capable bots (avoids
 *   concurrent auth-challenge avalanches while surfacing an explicit visible banner)
 * - Manual retry escape hatch for no-fallback primary bots during active cooldown
 * - Cold-start geo-restricted (`User location is not supported`) & transient (`HTTP 503`)
 *   recovery boundaries vs `scope_or_config` (`You are not logged into Antigravity`) and
 *   mid-turn transient (`stream idle timeout`) no-retry / no-fallback guards
 * - Browser-capable `codex-app` fallback capability-gap disclosure (`原生 Chrome 浏览器插件`)
 *
 * All real emails, channel/workspace/project names, UUIDv4s, direct agent UUIDs,
 * upstream cloud URLs/trace IDs, local home/state paths, timestamped ACP log filenames,
 * LAN IPs, and credentials have been replaced with synthetic placeholders.
 */

export const SANITIZED_MIDTURN_INCIDENT_PROFILE = {
  /** Successful model generation cycles completed before the mid-turn HTTP 403 hit. */
  observedSuccessfulModelStepsBefore403: 14,
  /** Approximate elapsed turn duration (seconds) before upstream verification tripped. */
  observedElapsedSecBefore403: 298,
  /** Concurrent ACP workers sharing the same consumer OAuth account at incident time. */
  observedConcurrentSharedOauthWorkers: 3,
  /** Observed counts across prod + dev bridge logs audited on the incident date. */
  observedVerificationChallenges: 4,
  observedGeoRestrictions: 18,
  observedAttachment403s: 6,
} as const;

export const SANITIZED_CHANNEL_NAME = 'demo-platform-triage';

export const SANITIZED_LEAD_BOT_NAME = 'Platform Lead Bot';
export const SANITIZED_LEAD_BOT_EXTERNAL_ID = 'direct-antigravity-platform-lead';

export const SANITIZED_SIBLING_BOT_NAME = 'Platform Worker Bot';
export const SANITIZED_SIBLING_BOT_EXTERNAL_ID = 'direct-antigravity-platform-worker';

export const SANITIZED_BROWSER_QA_BOT_NAME = 'Browser QA Bot';
export const SANITIZED_BROWSER_QA_BOT_EXTERNAL_ID = 'direct-codex-app-browser-qa';

export const SANITIZED_FALLBACK_MODEL = 'gpt-demo-fallback';

export interface SanitizedToolStep {
  readonly toolCallId: string;
  readonly kind: 'read' | 'shell' | 'edit';
  readonly title: string;
  readonly detail: string;
}

/** Exact ACP inline banner emitted by `agy acp --stdio` on upstream HTTP 403 verification. */
export const SANITIZED_ACP_VERIFICATION_BANNER = '\n⚠ Verification Required\n';
export const SANITIZED_ACP_UNAUTH_BANNER = '\n⚠ You are not logged into Antigravity\n';
export const SANITIZED_ACP_TRANSIENT_503_BANNER =
  '\n⚠ UNAVAILABLE: Service is currently unavailable\n';

/** Exact upstream JSON-RPC error strings observed for geo restriction & stream timeout. */
export const SANITIZED_GEO_RESTRICTED_ERROR =
  'FAILED_PRECONDITION (code 400): User location is not supported for the API use.';
export const SANITIZED_MIDTURN_STREAM_IDLE_ERROR =
  'stream idle timeout (5m0s): context deadline exceeded';
export const SANITIZED_CODEX_QUOTA_ERROR =
  "You've hit your weekly limit for gpt-demo-primary. Please try again later.";

/** Phase 1: Exact mid-turn verification incident on no-fallback Lead Bot (3 completed tool steps). */
export const SANITIZED_MIDTURN_TASK_PROMPT =
  'MIDTURN_VERIFY_INCIDENT: 排查示例发布链路延迟，更新诊断预算配置并汇报结论。';

export const SANITIZED_MIDTURN_TOOL_STEPS: readonly SanitizedToolStep[] = [
  {
    toolCallId: 'call_demo_step_1',
    kind: 'read',
    title: 'Read config/release-budget.json',
    detail: 'config/release-budget.json',
  },
  {
    toolCallId: 'call_demo_step_2',
    kind: 'shell',
    title: 'pnpm --filter @demo/release test -- budget.spec.ts',
    detail: 'pnpm --filter @demo/release test -- budget.spec.ts',
  },
  {
    toolCallId: 'call_demo_step_3',
    kind: 'edit',
    title: 'Edit src/release/retry-budget.ts',
    detail: 'src/release/retry-budget.ts',
  },
] as const;

/** Phase 2: Sibling fallback-capable bot arrives during active shared auth-pool cooldown. */
export const SANITIZED_COOLDOWN_SIBLING_PROMPT =
  'COOLDOWN_SIBLING_CHECK: 核对示例网关健康状态并输出简报。';
export const SANITIZED_FALLBACK_REPLY_COOLDOWN =
  '备用运行时已完成示例网关健康核对：所有核心接口均处于正常状态。';

/** Phase 3 (Counterexample 1): Manual retry on no-fallback Lead Bot during active cooldown. */
export const SANITIZED_MANUAL_RETRY_PROMPT =
  'MANUAL_RETRY_AFTER_VERIFY: 已在本地完成账号验证，请重新核对示例发布链路状态。';
export const SANITIZED_MANUAL_RETRY_RECOVERY_REPLY =
  '验证恢复后已重新核对完成：示例发布链路预算与回归校验均正常通过。';

/** Phase 4 (Counterexample 2): Mid-turn verification on fallback-configured bot (zero duplicate writes). */
export const SANITIZED_MIDTURN_FALLBACK_GUARD_PROMPT =
  'MIDTURN_VERIFY_WITH_FALLBACK: 修改示例工单状态并跑完构建后回传结果。';

export const SANITIZED_MIDTURN_WRITE_STEPS: readonly SanitizedToolStep[] = [
  {
    toolCallId: 'call_demo_write_1',
    kind: 'edit',
    title: 'Edit src/release/rollout-flag.ts',
    detail: 'src/release/rollout-flag.ts',
  },
  {
    toolCallId: 'call_demo_write_2',
    kind: 'shell',
    title: 'pnpm --filter @demo/release build',
    detail: 'pnpm --filter @demo/release build',
  },
] as const;

/** Phase 5a: Cold-start transient 503 retries once on primary and recovers without fallback. */
export const SANITIZED_COLD_TRANSIENT_PROMPT =
  'COLD_TRANSIENT_503_ONCE: 核查示例任务队列吞吐指标。';
export const SANITIZED_COLD_TRANSIENT_RECOVERED_REPLY =
  '冷启瞬态 503 自动重试一次后已恢复，示例任务队列吞吐正常。';

/** Phase 5b (Counterexample 3a): scope_or_config error must never retry and never fallback. */
export const SANITIZED_SCOPE_UNAUTH_PROMPT =
  'SCOPE_NOT_LOGGED_IN: 检查示例凭证作用域并输出当前登录态。';

/** Phase 5c (Counterexample 3b): mid-turn transient error after tools must never retry or fallback. */
export const SANITIZED_MIDTURN_TRANSIENT_PROMPT =
  'MIDTURN_STREAM_IDLE_TIMEOUT: 执行示例构建并汇总耗时。';

/** Phase 6a: Cold-start geo-restricted (User location) fails over cleanly with explicit notice. */
export const SANITIZED_GEO_RESTRICTED_PROMPT =
  'COLD_GEO_RESTRICTED: 检查示例区域出口配置并给出建议。';
export const SANITIZED_FALLBACK_REPLY_GEO =
  '备用运行时已完成出口配置核查，建议将上游代理切换至受支持区域节点。';

/** Phase 6b (Counterexample 4): Browser-capable codex-app cold-start failover discloses Chrome capability gap. */
export const SANITIZED_BROWSER_QA_PROMPT =
  'BROWSER_QA_QUOTA_FALLBACK: 验收示例工作台交互路径并回报风险。';
export const SANITIZED_BROWSER_QA_FALLBACK_REPLY =
  '已通过备用运行时完成静态契约复核；涉及真机浏览器交互的部分待主运行时额度恢复后补验。';

const EXTRA_SANITIZATION_RULES: ReadonlyArray<{ rule: string; regex: RegExp }> = [
  {
    rule: 'non_example_http_url',
    regex: /https?:\/\/(?!(?:[a-z0-9-]+\.)?example\.(?:test|com|org)\b|127\.0\.0\.1\b|localhost\b)[^\s)'"`<>]+/gi,
  },
  {
    rule: 'google_cloudcode_host',
    regex: /\b[a-z0-9.-]*googleapis\.com\b/gi,
  },
  {
    rule: 'long_opaque_numeric_id',
    regex: /\b\d{10,}\b/g,
  },
  {
    rule: 'real_local_state_dir',
    regex: /~\/\.(?:bubai(?:-dev)?|gemini)\b/g,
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
 * Verifies zero leakage of production domains, Google upstream endpoints, emails,
 * UUIDv4s, direct agent UUIDs, local state/home paths, timestamped ACP server logs,
 * LAN IPs, or credentials.
 */
export function auditSanitizedMidturnVerificationFixture(
  text: string,
): SanitizationLeakFinding[] {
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
