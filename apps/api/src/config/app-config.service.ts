import path from 'node:path';
import { Injectable } from '@nestjs/common';
import {
  DEFAULT_MAX_AGENT_MENTION_HOPS,
  REPLY_MODES,
  type ReplyMode,
} from '../common/constants/patterns.js';
import {
  DEFAULT_TELEMETRY_SERVER_LOG_EVENTS,
  EnvSchema,
  type AppEnvConfig,
  type TelemetryServerLogsConfig,
} from './env.schema.js';
import {
  OfficialLlmConfigResolver,
  type OfficialLlmConfig,
  type OfficialLlmQuotaMode,
} from './official-llm.config.js';
import { SiteConfigResolver, type SiteDbWorkerConfig } from './site.config.js';
export type { OfficialLlmConfig, OfficialLlmQuotaMode, TelemetryServerLogsConfig };

export interface S3Config {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpoint?: string;
  region: string;
  publicUrl: string;
  cdnSignKey?: string;
  cdnSignTtlSec?: number;
  prefix: string;
}

export interface EmailConfig {
  accountId: string;
  apiToken: string;
  from: string;
}

export interface ChannelAutoTitleConfig {
  endpoint?: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
}

@Injectable()
export class AppConfigService {
  private readonly env: AppEnvConfig;

  constructor() {
    this.env = EnvSchema.parse(process.env);
  }

  get nodeEnv(): string { return this.env.NODE_ENV; }
  get isProduction(): boolean { return this.env.NODE_ENV === 'production'; }
  get port(): number { return this.env.PORT; }
  get bindHost(): string | undefined { return this.env.BUBAI_BIND_HOST?.trim() || undefined; }
  get instanceName(): string { return this.env.BUBAI_INSTANCE_NAME?.trim() || 'BubAI'; }
  get publicUrl(): string | undefined { return this.env.PUBLIC_URL?.trim() || undefined; }
  get authRequired(): boolean { return this.env.BUBAI_AUTH_REQUIRED !== 'false'; }

  get emailPasswordEnabled(): boolean {
    if (this.env.BUBAI_EMAIL_PASSWORD_ENABLED === undefined) {
      return !this.isProduction;
    }
    return this.env.BUBAI_EMAIL_PASSWORD_ENABLED === 'true';
  }

  get homeEnabled(): boolean {
    return this.env.BUBAI_HOME_ENABLED?.trim().toLowerCase() !== 'false';
  }

  get waitlistEnabled(): boolean {
    const raw = this.env.BUBAI_WAITLIST_ENABLED?.trim().toLowerCase();
    return raw === 'true' || raw === '1';
  }

  get waitlistRateLimitMax(): number {
    return this.env.BUBAI_WAITLIST_RATE_LIMIT_MAX ?? 5;
  }

  get explicitBetterAuthBaseUrl(): string | undefined {
    const explicit = this.env.BETTER_AUTH_URL?.trim() || this.env.PUBLIC_URL?.trim() || '';
    return explicit ? explicit.replace(/\/+$/, '') : undefined;
  }

  get betterAuthBaseUrl(): string {
    return this.explicitBetterAuthBaseUrl || `http://127.0.0.1:${this.port}`;
  }

  get betterAuthSecret(): string {
    const explicit = this.env.BETTER_AUTH_SECRET?.trim() || '';
    if (!explicit && this.isProduction) {
      throw new Error('BETTER_AUTH_SECRET must be set in production');
    }
    return explicit || 'bubai-dev-better-auth-secret-change-in-production-0123456789';
  }

  get betterAuthTrustedOriginsEnv(): string[] {
    return (this.env.BETTER_AUTH_TRUSTED_ORIGINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  get email(): EmailConfig {
    return {
      accountId: this.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '',
      apiToken:
        this.env.CLOUDFLARE_EMAIL_API_TOKEN !== undefined
          ? this.env.CLOUDFLARE_EMAIL_API_TOKEN.trim()
          : this.env.CLOUDFLARE_API_TOKEN?.trim() || '',
      from: this.env.EMAIL_FROM?.trim() || '',
    };
  }

  get databaseUrl(): string | undefined {
    return this.env.DATABASE_URL?.trim() || undefined;
  }

  get dataDir(): string | undefined {
    return this.env.DATA_DIR?.trim() || undefined;
  }

  get dbMetricsEnabled(): boolean {
    return this.env.BUBAI_DB_METRICS === '1';
  }

  get botmuxDisabled(): boolean {
    return this.env.BOTMUX_DISABLED === 'true';
  }

  get botmuxEndpoint(): string {
    return this.env.BOTMUX_ENDPOINT || 'http://127.0.0.1:7891';
  }

  get botmuxToken(): string | undefined {
    return this.env.BOTMUX_TOKEN?.trim() || undefined;
  }

  get bubaiBotToken(): string | undefined {
    return this.env.BUBAI_BOT_TOKEN?.trim() || undefined;
  }

  get buzzSendCliPath(): string {
    return path.resolve(import.meta.dirname, '../../../../scripts/buzz-send.mjs');
  }

  get contextHistoryLimit(): number {
    const raw = this.env.BUBAI_CONTEXT_LIMIT ?? 20;
    return Math.min(Math.max(raw, 1), 50);
  }

  get threadAncestorHistoryLimit(): number {
    const raw = this.env.BUBAI_THREAD_ANCESTOR_LIMIT ?? 5;
    return Math.min(Math.max(raw, 0), 20);
  }

  get defaultReplyMode(): ReplyMode {
    const raw = this.env.BUBAI_REPLY_MODE?.trim();
    if (raw && (REPLY_MODES as readonly string[]).includes(raw)) {
      return raw as ReplyMode;
    }
    return 'follow_source';
  }

  /** Idle timeout (ms) without progress/heartbeat before settling a running turn as timed out. */
  get botTurnTimeoutMs(): number {
    const configured = this.env.BUBAI_BOT_TURN_TIMEOUT_MS;
    if (configured && Number.isSafeInteger(configured) && configured > 0) {
      return configured;
    }
    return 15 * 60_000;
  }

  /** Hard total duration cap (ms) for a single bot turn. 0 disables the total duration cap. */
  get botTurnMaxDurationMs(): number {
    const configured = this.env.BUBAI_BOT_TURN_MAX_DURATION_MS;
    if (configured !== undefined && Number.isSafeInteger(configured) && configured >= 0) {
      return configured;
    }
    return 12 * 60 * 60_000;
  }

  /** Grace period (ms) before marking a suddenly disconnected /ws/bot agent offline (0 disables grace). */
  get botDisconnectGraceMs(): number {
    const configured = this.env.BUBAI_BOT_DISCONNECT_GRACE_MS;
    if (configured !== undefined && Number.isSafeInteger(configured) && configured >= 0) {
      return Math.min(configured, 60_000);
    }
    return 5_000;
  }

  get maxAgentMentionHopsRaw(): string | undefined {
    return this.env.BUBAI_MAX_AGENT_MENTION_HOPS;
  }

  get turnReactionEnv(): {
    BUBAI_TURN_REACTIONS?: string;
    BUBAI_TURN_REACTION_WORKING_EMOJI?: string;
    BUBAI_TURN_REACTION_DONE_EMOJI?: string;
    BUBAI_TURN_REACTION_FAILED_EMOJI?: string;
  } {
    return {
      BUBAI_TURN_REACTIONS: this.env.BUBAI_TURN_REACTIONS,
      BUBAI_TURN_REACTION_WORKING_EMOJI: this.env.BUBAI_TURN_REACTION_WORKING_EMOJI,
      BUBAI_TURN_REACTION_DONE_EMOJI: this.env.BUBAI_TURN_REACTION_DONE_EMOJI,
      BUBAI_TURN_REACTION_FAILED_EMOJI: this.env.BUBAI_TURN_REACTION_FAILED_EMOJI,
    };
  }

  get allowLocalWebhooks(): boolean { return this.env.BUBAI_ALLOW_LOCAL_WEBHOOKS === 'true'; }
  get staticDir(): string | null { const raw = this.env.STATIC_DIR?.trim(); return raw ? path.resolve(raw) : null; }
  get staticPort(): number | undefined {
    const port = this.env.BUBAI_STATIC_PORT;
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
  }

  get staticOrigin(): string | undefined {
    const raw = this.env.BUBAI_STATIC_ORIGIN?.trim();
    if (raw) {
      try {
        const p = new URL(raw);
        if ((p.protocol === 'https:' || p.protocol === 'http:') && p.origin !== 'null') return p.origin;
      } catch { return undefined; }
    }
    if (!this.staticPort) return undefined;
    try {
      const parsed = this.explicitBetterAuthBaseUrl ? new URL(this.explicitBetterAuthBaseUrl) : null;
      if (parsed?.protocol === 'http:' && parsed.hostname) {
        return `http://${parsed.hostname}:${this.staticPort}`;
      }
    } catch { /* fall back to loopback */ }
    return `http://127.0.0.1:${this.staticPort}`;
  }

  get sitePort(): number | undefined { return SiteConfigResolver.resolveSitePort(this.env); }
  get siteOrigin(): string | undefined { return SiteConfigResolver.resolveSiteOrigin(this.env, this.explicitBetterAuthBaseUrl); }
  get siteDataDir(): string { return SiteConfigResolver.resolveSiteDataDir(this.env); }
  get siteDbWorker(): SiteDbWorkerConfig | null { return SiteConfigResolver.resolveSiteDbWorker(this.env); }
  get siteAnonWriteLimitPerMin(): number { return SiteConfigResolver.resolveSiteAnonWriteLimitPerMin(this.env); }

  get webCdnBaseUrls(): string[] {
    return [this.s3?.publicUrl, this.env.S3_PUBLIC_URL?.trim(), this.env.WEB_CDN_BASE?.trim(), this.env.VITE_CDN_BASE?.trim()].filter(
      (v): v is string => Boolean(v),
    );
  }

  get trustedAttachmentOrigins(): string[] {
    const origins = new Set<string>();
    const addOrigin = (raw: string | undefined, httpsOnly: boolean) => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'https:' && parsed.origin && parsed.origin !== 'null') {
          origins.add(parsed.origin);
        } else if (!httpsOnly && !this.isProduction && parsed.protocol === 'http:' && parsed.origin) {
          origins.add(parsed.origin);
        }
      } catch {
        // Ignore malformed URLs in env
      }
    };

    addOrigin(this.betterAuthBaseUrl, false);
    addOrigin(this.publicUrl, false);
    addOrigin(this.staticOrigin, false);
    addOrigin(this.s3?.publicUrl, false);
    for (const cdnUrl of this.webCdnBaseUrls) {
      addOrigin(cdnUrl, false);
    }
    for (const extra of (this.env.BUBAI_TRUSTED_ATTACHMENT_ORIGINS || '').split(',')) {
      addOrigin(extra, true);
    }
    return [...origins];
  }

  get uploadDir(): string { return path.resolve(this.env.UPLOAD_DIR?.trim() || path.join(process.cwd(), '.data/uploads')); }

  get s3(): S3Config | null {
    const bucket = this.env.S3_BUCKET?.trim();
    const accessKeyId = this.env.S3_ACCESS_KEY_ID?.trim();
    const secretAccessKey = this.env.S3_SECRET_ACCESS_KEY?.trim();
    if (!bucket || !accessKeyId || !secretAccessKey) return null;
    return {
      bucket,
      accessKeyId,
      secretAccessKey,
      endpoint: this.env.S3_ENDPOINT?.trim() || undefined,
      region: this.env.S3_REGION?.trim() || 'auto',
      publicUrl: this.env.S3_PUBLIC_URL?.trim().replace(/\/+$/, '') || '',
      cdnSignKey: this.env.S3_CDN_SIGN_KEY?.trim() || undefined,
      cdnSignTtlSec: this.env.S3_CDN_SIGN_TTL_SEC ?? 1800,
      prefix: (this.env.S3_PREFIX ?? '').trim().replace(/^\/+|\/+$/g, ''),
    };
  }

  get openApiEnabled(): boolean {
    if (this.env.BUBAI_OPENAPI_ENABLED !== undefined) {
      return this.env.BUBAI_OPENAPI_ENABLED === 'true' || this.env.BUBAI_OPENAPI_ENABLED === '1';
    }
    return !this.isProduction;
  }

  get authRateLimitMax(): number { return this.env.BUBAI_AUTH_RATE_LIMIT_MAX ?? 20; }
  get apiRateLimitMax(): number { return this.env.BUBAI_API_RATE_LIMIT_MAX ?? 600; }
  get expoPushEndpoint(): string { return this.env.EXPO_PUSH_ENDPOINT?.trim() || 'https://exp.host/--/api/v2/push/send'; }
  get expoAccessToken(): string | undefined { return this.env.EXPO_ACCESS_TOKEN?.trim() || undefined; }
  get asyncPushEnabled(): boolean { return this.env.BUBAI_ASYNC_PUSH === '1'; }

  get scheduleMinIntervalSec(): number {
    const raw = Number(this.env.BUBAI_SCHEDULE_MIN_INTERVAL_SEC);
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 60;
  }

  get defaultScheduleTimeZone(): string {
    const raw = this.env.BUBAI_SCHEDULE_TIMEZONE?.trim();
    if (raw) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: raw });
        if (raw !== 'Etc/Unknown') return raw;
      } catch {
        // fallback below
      }
    }
    const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return hostTz && hostTz !== 'Etc/Unknown' ? hostTz : 'Asia/Shanghai';
  }

  get botmuxProxyTerminal(): boolean {
    return this.env.BOTMUX_PROXY_TERMINAL !== 'false';
  }

  get isLocalBotmux(): boolean {
    try {
      const host = new URL(this.botmuxEndpoint).hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {
      return false;
    }
  }

  get maxAgentMentionHops(): number {
    const raw = this.env.BUBAI_MAX_AGENT_MENTION_HOPS;
    if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_AGENT_MENTION_HOPS;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_AGENT_MENTION_HOPS;
  }

  get smartGateCooldownMs(): number {
    const raw = this.env.BUBAI_SMART_GATE_COOLDOWN_MS;
    if (raw === undefined || raw.trim() === '') return 3000;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 3000;
  }

  get smartMaxResponders(): number {
    const raw = this.env.BUBAI_SMART_MAX_RESPONDERS;
    if (raw === undefined || raw.trim() === '') return 1;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  }

  get smartGateConfig(): {
    endpoint?: string;
    apiKey?: string;
    model: string;
    minConfidence: number;
    elevatedMinConfidence: number;
    timeoutMs: number;
  } {
    const apiKey = this.env.BUBAI_SMART_GATE_API_KEY?.trim();
    const endpoint =
      this.env.BUBAI_SMART_GATE_URL?.trim() ||
      (apiKey ? 'https://api.openai.com/v1/chat/completions' : undefined);
    const model = this.env.BUBAI_SMART_GATE_MODEL?.trim() || 'gpt-4o-mini';
    const minConfidence = Number(this.env.BUBAI_SMART_GATE_MIN_CONFIDENCE ?? 0.7);
    const elevatedMinConfidence = Number(this.env.BUBAI_SMART_GATE_ELEVATED_MIN_CONFIDENCE ?? 0.8);
    const timeoutMs = Number(this.env.BUBAI_SMART_GATE_TIMEOUT_MS ?? 4000);
    return {
      endpoint,
      apiKey,
      model,
      minConfidence: Number.isFinite(minConfidence) ? minConfidence : 0.7,
      elevatedMinConfidence: Number.isFinite(elevatedMinConfidence) ? elevatedMinConfidence : 0.8,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4000,
    };
  }

  get channelAutoTitleConfig(): ChannelAutoTitleConfig {
    const titleApiKey = this.env.BUBAI_TITLE_LLM_API_KEY?.trim() || undefined;
    const useSmartFallback = !titleApiKey;
    const apiKey = titleApiKey ?? (this.env.BUBAI_SMART_GATE_API_KEY?.trim() || undefined);
    const explicitUrl =
      this.env.BUBAI_TITLE_LLM_URL?.trim() ||
      (useSmartFallback ? this.env.BUBAI_SMART_GATE_URL?.trim() : undefined) ||
      undefined;
    const endpoint =
      explicitUrl || (apiKey ? 'https://api.openai.com/v1/chat/completions' : undefined);
    const model =
      this.env.BUBAI_TITLE_LLM_MODEL?.trim() ||
      (useSmartFallback ? this.env.BUBAI_SMART_GATE_MODEL?.trim() : undefined) ||
      'gpt-4o-mini';
    const rawTimeout = this.env.BUBAI_TITLE_LLM_TIMEOUT_MS?.trim();
    const parsedTimeout = rawTimeout ? Number(rawTimeout) : Number.NaN;
    const timeoutMs =
      Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.floor(parsedTimeout) : 5000;
    return {
      endpoint,
      apiKey,
      model,
      timeoutMs,
    };
  }

  get workshopVaultMasterKey(): string {
    return (
      this.env.BUBAI_VAULT_MASTER_KEY?.trim() ||
      this.env.BETTER_AUTH_SECRET?.trim() ||
      'bubai-dev-vault-key-do-not-use-in-prod'
    );
  }

  get workshopVaultKeyVersion(): number {
    const parsed = Number.parseInt(this.env.BUBAI_VAULT_KEY_VERSION ?? '1', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  }

  get workshopAllowPrivateWebhooks(): boolean {
    return this.env.BUBAI_ALLOW_PRIVATE_WEBHOOKS === 'true' || this.env.BUBAI_ALLOW_LOCAL_WEBHOOKS === 'true';
  }

  get feishuWsDisabled(): boolean { return this.env.BUBAI_DISABLE_FEISHU_WS === 'true'; }
  get feishuForwardFollowupEnv(): { BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS?: string } {
    return { BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS: this.env.BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS };
  }

  get quotaMode(): 'off' | 'shadow' | 'enforce' { return this.env.BUBAI_QUOTA_MODE; }
  get officialLlm(): OfficialLlmConfig { return OfficialLlmConfigResolver.resolve(this.env); }
  get logLevel(): string { return this.env.LOG_LEVEL.trim().toLowerCase() || 'info'; }
  get slowQueryMs(): number { return this.env.SLOW_QUERY_MS; }
  get gcpProjectId(): string | undefined { return this.env.GCP_PROJECT_ID?.trim() || undefined; }
  get appVersion(): string { return this.env.BUBAI_APP_VERSION.trim() || '0.1.0'; }
  get apiGcpLogSink(): 'stdout' | 'gcp-api' { return this.env.API_GCP_LOG_SINK; }
  get gcpLogName(): string { return this.env.GCP_LOG_NAME.trim() || 'bubai-telemetry'; }
  get gcpAuthMode(): 'adc' | 'gcloud' { return this.env.GCP_AUTH_MODE; }

  get telemetryServerLogs(): TelemetryServerLogsConfig {
    const endpoint = this.env.TELEMETRY_ENDPOINT?.trim().replace(/\/+$/, '') || undefined;
    const token = this.env.TELEMETRY_SERVER_TOKEN?.trim() || undefined;
    const flag = this.env.TELEMETRY_SERVER_LOGS_ENABLED;
    const enabled = Boolean(endpoint && token) && flag !== 'false' && flag !== '0';
    const rawEvents = this.env.TELEMETRY_SERVER_LOG_EVENTS;
    const allowedInfoEvents = rawEvents
      ? rawEvents.split(',').map((s) => s.trim()).filter(Boolean)
      : [...DEFAULT_TELEMETRY_SERVER_LOG_EVENTS];
    return { endpoint, token, enabled, allowedInfoEvents };
  }
}
