export type TurnErrorClass =
  | 'transient'
  | 'account_or_quota'
  | 'scope_or_config'
  | 'runtime_bug';

export type TurnFailurePhase = 'cold_start' | 'mid_turn';

export interface TurnErrorClassification {
  errorClass: TurnErrorClass;
  errorCode: string;
  failurePhase: TurnFailurePhase;
  retryable: boolean;
  allowsFallback: boolean;
  coolDownPrimary: boolean;
  userHint: string;
}

export interface ClassifyTurnErrorContext {
  toolCount?: number;
  failurePhase?: TurnFailurePhase;
}

export const DEFAULT_PRIMARY_COOLDOWN_MS = 2 * 60_000;

export const QUOTA_OR_RATE_LIMIT_RE =
  /(?:you(?:'ve| have)\s+hit\s+your\s+(?:usage|weekly|daily|monthly|rate)\s+limit|usage\s+limit\s+(?:reached|exceeded)|(?:weekly|daily|monthly|individual)\s+(?:quota|usage\s+limit)\s+(?:reached|exceeded|exhausted)|quota\s+(?:exceeded|exhausted|reached|limit)|insufficient_quota|rate[\s_-]*limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|\bhttp\s*429\b|\bstatus(?:\s*code)?\s*[:=]?\s*429\b|resource_exhausted|billing\s+hard\s+limit|credit\s+balance\s+is\s+too\s+low)/i;

export const ACCOUNT_VERIFICATION_RE =
  /(?:verification\s+required|verify\s+your\s+account\s+to\s+continue)/i;

const RATE_LIMIT_SPECIFIC_RE =
  /(?:rate[\s_-]*limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|\bhttp\s*429\b|\bstatus(?:\s*code)?\s*[:=]?\s*429\b)/i;

const GEO_RESTRICTED_RE =
  /(?:user\s+location\s+is\s+not\s+supported|unsupported\s+(?:user\s+)?location|region\s+is\s+not\s+supported)/i;

const AUTH_REQUIRED_RE =
  /(?:not\s+logged\s+into|unauthenticated|sign\s+in\s+first|\bhttp\s*401\b|\bstatus(?:\s*code)?\s*[:=]?\s*401\b|\bunauthorized\b)/i;

const ATTACHMENT_FORBIDDEN_RE =
  /attachment\s+download\s+failed[^\n]{0,80}(?:\b401\b|\b403\b|forbidden|unauthorized)/i;

const ATTACHMENT_LIMIT_RE =
  /(?:input\s+attachments\s+exceed|too\s+many\s+output\s+artifacts)/i;

const BAD_REQUEST_RE =
  /(?:do\s+not\s+belong\s+to\s+this\s+(?:channel|thread)|\bbad_request\b|\bhttp\s*400\b|invalid\s+direct\s+runtime)/i;

const PERMISSION_DENIED_RE =
  /(?:permission_denied|permission\s+denied|\bhttp\s*403\b|\bstatus(?:\s*code)?\s*[:=]?\s*403\b)/i;

const STREAM_IDLE_RE =
  /(?:stream\s+idle\s+timeout|context\s+deadline\s+exceeded)/i;

const UPSTREAM_UNAVAILABLE_RE =
  /(?:\bunavailable\b|\bhttp\s*(?:502|503|504)\b|\bstatus(?:\s*code)?\s*[:=]?\s*(?:502|503|504)\b|bad\s+gateway|gateway\s+timeout|service\s+(?:is\s+)?currently\s+unavailable|overloaded)/i;

const TRANSPORT_CLOSED_RE =
  /(?:json-rpc\s+transport\s+closed|econnreset|epipe|etimedout|socket\s+hang\s+up|broken\s+pipe|fetch\s+failed|network\s+error)/i;

const EMPTY_REPLY_RE = /returned\s+no\s+final\s+reply/i;

const PROCESS_CRASH_RE =
  /(?:exited\s+with\s+code\s+(?:null|137|139|143)|\bsigkill\b|\bsigsegv\b|\bsyntaxerror\b)/i;

const MID_TURN_TOOL_MARKER_RE = /\bmid-turn\s+after\s+(\d+)\s+tool\s+step|\btools=([1-9]\d*)\b/i;

function errorMessageOf(error: unknown): string {
  if (!error) return '';
  if (error instanceof Error) return error.message || '';
  return typeof error === 'string' ? error : '';
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function isQuotaOrRateLimitError(error: unknown): boolean {
  if (!error || isAbortError(error)) return false;
  const message = errorMessageOf(error);
  return Boolean(message && QUOTA_OR_RATE_LIMIT_RE.test(message));
}

export function isAccountVerificationError(error: unknown): boolean {
  if (!error || isAbortError(error)) return false;
  const message = errorMessageOf(error);
  return Boolean(message && ACCOUNT_VERIFICATION_RE.test(message));
}

export function resolveFailurePhase(
  error: unknown,
  ctx?: ClassifyTurnErrorContext,
): TurnFailurePhase {
  if (ctx?.failurePhase) return ctx.failurePhase;
  if ((ctx?.toolCount ?? 0) > 0) return 'mid_turn';
  const message = errorMessageOf(error);
  if (message && MID_TURN_TOOL_MARKER_RE.test(message)) return 'mid_turn';
  return 'cold_start';
}

/**
 * Unified 4-class error taxonomy shared across CLI runtime recovery, gateway logging,
 * and structured telemetry. Returns `null` for user-initiated `AbortError` cancellations.
 */
export function classifyTurnError(
  error: unknown,
  ctx?: ClassifyTurnErrorContext,
): TurnErrorClassification | null {
  if (!error || isAbortError(error)) return null;
  const message = errorMessageOf(error);
  if (!message) return null;
  const failurePhase = resolveFailurePhase(error, ctx);
  const coldStart = failurePhase === 'cold_start';

  if (ACCOUNT_VERIFICATION_RE.test(message)) {
    return {
      errorClass: 'account_or_quota',
      errorCode: 'verification_required',
      failurePhase,
      retryable: false,
      allowsFallback: coldStart,
      coolDownPrimary: true,
      userHint: '上游账号触发安全验证，请在本地 CLI 完成验证或重试。',
    };
  }
  if (GEO_RESTRICTED_RE.test(message)) {
    return {
      errorClass: 'account_or_quota',
      errorCode: 'geo_restricted',
      failurePhase,
      retryable: false,
      allowsFallback: coldStart,
      coolDownPrimary: true,
      userHint: '当前网络出口地区不被上游 API 支持，请检查代理节点。',
    };
  }
  if (QUOTA_OR_RATE_LIMIT_RE.test(message)) {
    const isRateLimit = RATE_LIMIT_SPECIFIC_RE.test(message);
    return {
      errorClass: 'account_or_quota',
      errorCode: isRateLimit ? 'rate_limited' : 'quota_exhausted',
      failurePhase,
      retryable: isRateLimit && coldStart,
      allowsFallback: coldStart,
      coolDownPrimary: true,
      userHint: isRateLimit ? '上游请求触发限流，请稍后重试。' : '上游配额已耗尽，请切换模型或等待额度重置。',
    };
  }

  if (ATTACHMENT_FORBIDDEN_RE.test(message)) {
    return {
      errorClass: 'scope_or_config',
      errorCode: 'attachment_forbidden',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '附件下载被拒绝（401/403），请确认链接未过期且 Bot 拥有频道权限。',
    };
  }
  if (ATTACHMENT_LIMIT_RE.test(message)) {
    return {
      errorClass: 'scope_or_config',
      errorCode: 'attachment_limit',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '附件大小或输出数量超出限制，请精简附件后重试。',
    };
  }
  if (AUTH_REQUIRED_RE.test(message)) {
    return {
      errorClass: 'scope_or_config',
      errorCode: 'auth_required',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '本地 CLI 未登录或凭证已失效，请重新登录后重试。',
    };
  }
  if (BAD_REQUEST_RE.test(message)) {
    return {
      errorClass: 'scope_or_config',
      errorCode: 'bad_request',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '请求参数或作用域不合法，请检查触发消息或运行配置。',
    };
  }
  if (PERMISSION_DENIED_RE.test(message)) {
    return {
      errorClass: 'scope_or_config',
      errorCode: 'permission_denied',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '当前运行权限或上游权限策略拒绝了该操作。',
    };
  }

  if (STREAM_IDLE_RE.test(message)) {
    return {
      errorClass: 'transient',
      errorCode: 'stream_idle_timeout',
      failurePhase,
      retryable: coldStart,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '上游流响应超时中断，可稍后重试。',
    };
  }
  if (UPSTREAM_UNAVAILABLE_RE.test(message)) {
    return {
      errorClass: 'transient',
      errorCode: 'upstream_unavailable',
      failurePhase,
      retryable: coldStart,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '上游服务暂时不可用（502/503/504），可稍后重试。',
    };
  }
  if (TRANSPORT_CLOSED_RE.test(message)) {
    return {
      errorClass: 'transient',
      errorCode: 'transport_closed',
      failurePhase,
      retryable: coldStart,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '本地 CLI 连接中断，可重试恢复。',
    };
  }

  if (EMPTY_REPLY_RE.test(message)) {
    return {
      errorClass: 'runtime_bug',
      errorCode: 'empty_reply',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: 'CLI 未返回最终回复，请保留诊断上下文以便排查。',
    };
  }
  if (PROCESS_CRASH_RE.test(message)) {
    return {
      errorClass: 'runtime_bug',
      errorCode: 'process_crash',
      failurePhase,
      retryable: false,
      allowsFallback: false,
      coolDownPrimary: false,
      userHint: '本地 CLI 进程异常退出，请查看桥接日志。',
    };
  }
  return {
    errorClass: 'runtime_bug',
    errorCode: 'unknown_failure',
    failurePhase,
    retryable: false,
    allowsFallback: false,
    coolDownPrimary: false,
    userHint: '执行失败，请查看错误详情或桥接日志。',
  };
}

export interface CooldownStatus {
  active: boolean;
  errorCode?: string;
  remainingMs: number;
}

/**
 * In-memory short-TTL circuit breaker per auth pool / CLI runtime.
 * Only consulted when a compatible `fallbackRuntime` is configured so manual retries
 * without a fallback are never blocked after the user fixes auth or VPN.
 */
export class AuthPoolCooldown {
  private readonly entries = new Map<string, { untilMs: number; errorCode: string }>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  recordFailure(
    key: string,
    classification: Pick<TurnErrorClassification, 'coolDownPrimary' | 'errorCode'>,
    ttlMs = DEFAULT_PRIMARY_COOLDOWN_MS,
  ): void {
    if (!key || !classification.coolDownPrimary || ttlMs <= 0) return;
    this.entries.set(key, {
      untilMs: this.nowFn() + ttlMs,
      errorCode: classification.errorCode,
    });
  }

  isCoolingDown(key: string): CooldownStatus {
    const entry = this.entries.get(key);
    if (!entry) return { active: false, remainingMs: 0 };
    const remainingMs = entry.untilMs - this.nowFn();
    if (remainingMs <= 0) {
      this.entries.delete(key);
      return { active: false, remainingMs: 0 };
    }
    return { active: true, errorCode: entry.errorCode, remainingMs };
  }

  clear(key: string): void {
    this.entries.delete(key);
  }
}

export function describeFallbackCapabilityGap(
  primary: { cliId: string; runtime?: { capabilities?: { browser?: string } } },
  fallback: { cliId: string },
): string | null {
  if (
    primary.cliId === 'codex-app' &&
    primary.runtime?.capabilities?.browser !== 'off' &&
    fallback.cliId !== 'codex-app'
  ) {
    return '原生 Chrome 浏览器插件';
  }
  return null;
}

export function formatFallbackNotice(opts: {
  primaryCli: string;
  fallbackLabel: string;
  reasonCode: string;
  capabilityGap?: string | null;
}): string {
  const reasonMap: Record<string, string> = {
    verification_required: '上游账号触发验证挑战',
    geo_restricted: '上游地区受限',
    quota_exhausted: '上游配额耗尽',
    rate_limited: '上游触发限流',
  };
  const reasonText = reasonMap[opts.reasonCode] ?? opts.reasonCode;
  const gapText = opts.capabilityGap
    ? `；注意备用运行时不含${opts.capabilityGap}`
    : '';
  return `> 已从 \`${opts.primaryCli}\` 自动切换至备用 \`${opts.fallbackLabel}\`（原因：${reasonText}${gapText}）。`;
}
