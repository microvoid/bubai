import { Injectable, Logger } from '@nestjs/common';
import type { FeishuApiClient, FeishuCredentials } from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { ImBridgePermissionWarning } from './im-bridge-adapter.interface.js';

export interface TrackedWorkingReaction {
  installationId: string;
  externalMessageId: string;
  reactionId: string;
  createdAt: number;
}

const REACTION_TIMEOUT_MS = 5_000;
const REACTION_DENIED_TTL_MS = 15 * 60 * 1000;
const PERMISSION_WARNING_TTL_MS = 30 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const TRACKED_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TRACKED_REACTIONS = 2_000;

@Injectable()
export class FeishuReactionsService {
  private readonly logger = new Logger(FeishuReactionsService.name);
  private readonly tracked = new Map<string, TrackedWorkingReaction>();
  private readonly pendingAdds = new Map<string, Promise<void>>();
  private readonly deniedUntilByApp = new Map<string, number>();
  private readonly permissionWarnings = new Map<string, Map<string, ImBridgePermissionWarning>>();
  private readonly lastWarnAt = new Map<string, number>();

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  private pruneTracked(now: number): void {
    if (this.tracked.size <= MAX_TRACKED_REACTIONS / 2) return;
    for (const [key, entry] of this.tracked.entries()) {
      if (now - entry.createdAt > TRACKED_TTL_MS || this.tracked.size > MAX_TRACKED_REACTIONS) {
        this.tracked.delete(key);
      }
    }
  }

  recordPermissionWarning(
    installationId: string,
    warning: Omit<ImBridgePermissionWarning, 'at'>,
  ): void {
    let bucket = this.permissionWarnings.get(installationId);
    if (!bucket) {
      bucket = new Map();
      this.permissionWarnings.set(installationId, bucket);
    }
    bucket.set(warning.scope, { ...warning, at: new Date().toISOString() });
  }

  getPermissionWarnings(installationId: string): ImBridgePermissionWarning[] {
    const bucket = this.permissionWarnings.get(installationId);
    if (!bucket) return [];
    const now = Date.now();
    const active: ImBridgePermissionWarning[] = [];
    for (const [scope, entry] of bucket.entries()) {
      if (now - Date.parse(entry.at) > PERMISSION_WARNING_TTL_MS) {
        bucket.delete(scope);
      } else {
        active.push(entry);
      }
    }
    return active;
  }

  trackPendingAdd(triggerMessageId: string, work: Promise<void>): void {
    this.pendingAdds.set(triggerMessageId, work);
    void work.finally(() => {
      if (this.pendingAdds.get(triggerMessageId) === work) {
        this.pendingAdds.delete(triggerMessageId);
      }
    });
  }

  async awaitPendingAdd(triggerMessageId: string): Promise<void> {
    const inflight = this.pendingAdds.get(triggerMessageId);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
  }

  setWorkingReaction(
    triggerMessageId: string,
    entry: Omit<TrackedWorkingReaction, 'createdAt'>,
  ): void {
    const now = Date.now();
    this.pruneTracked(now);
    this.tracked.set(triggerMessageId, { ...entry, createdAt: now });
  }

  consumeWorkingReaction(triggerMessageId: string): TrackedWorkingReaction | null {
    const existing = this.tracked.get(triggerMessageId);
    if (!existing) return null;
    this.tracked.delete(triggerMessageId);
    return existing;
  }

  async addReaction(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    messageId: string,
    emojiType: string,
  ): Promise<{ reactionId: string | null; permissionDenied?: boolean }> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    if ((this.deniedUntilByApp.get(appKey) ?? 0) > Date.now()) {
      return { reactionId: null, permissionDenied: true };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REACTION_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`;
      const res = await client.getFetch()(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        this.deniedUntilByApp.set(appKey, Date.now() + REACTION_DENIED_TTL_MS);
        const detail = `Missing Feishu scope im:message.reactions:write_only (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'})`;
        this.recordPermissionWarning(installationId, {
          scope: 'im:message.reactions:write_only',
          code: parsed.code,
          status: parsed.status,
          message: detail,
        });
        this.warnThrottled(`reaction-perm:${appKey}`, detail);
        return { reactionId: null, permissionDenied: true };
      }
      if (!parsed.ok) {
        this.warnThrottled(
          `reaction-add:${appKey}`,
          `Feishu addReaction(${emojiType}) degraded (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'failed'}`,
        );
        return { reactionId: null };
      }
      const reactionId =
        typeof parsed.data?.reaction_id === 'string' && parsed.data.reaction_id.trim()
          ? parsed.data.reaction_id.trim()
          : null;
      return { reactionId };
    } catch (err) {
      this.warnThrottled(
        `reaction-add:${appKey}`,
        `Feishu addReaction(${emojiType}) error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { reactionId: null };
    } finally {
      clearTimeout(timer);
    }
  }

  async removeReaction(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    messageId: string,
    reactionId: string,
  ): Promise<boolean> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REACTION_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(reactionId)}`;
      const res = await client.getFetch()(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        this.deniedUntilByApp.set(appKey, Date.now() + REACTION_DENIED_TTL_MS);
        this.recordPermissionWarning(installationId, {
          scope: 'im:message.reactions:write_only',
          code: parsed.code,
          status: parsed.status,
          message: `Missing Feishu scope im:message.reactions:write_only (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'})`,
        });
        return false;
      }
      return parsed.ok;
    } catch (err) {
      this.warnThrottled(
        `reaction-del:${appKey}`,
        `Feishu removeReaction error: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
