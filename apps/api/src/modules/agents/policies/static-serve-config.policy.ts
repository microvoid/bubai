import { Injectable } from '@nestjs/common';
import type {
  BotGatewayStaticServeDescriptor,
  StaticServeAccessScope,
  StaticServeMode,
  StaticServeMountSpec,
  StaticServeSyncedConfig,
} from '@bubx/bot-adapters/runtimes/cli/schema';

export interface NormalizedStaticServeConfig extends StaticServeSyncedConfig {
  accessPolicy: {
    scope: StaticServeAccessScope;
    signedLinkMaxTtlSec: number;
  };
  limits: {
    maxFileSizeBytes: number;
    maxConcurrentStreams: number;
  };
  security: {
    directoryListing: boolean;
    denyGlobs: string[];
  };
  upstream?: {
    baseUrl: string;
    authType: 'none' | 'bearer' | 'hmac';
  };
  autoPreviewAttachments: boolean;
}

const VALID_MODES = new Set<StaticServeMode>(['gateway_tunnel', 'upstream_http', 'hosted_snapshot']);
const VALID_SCOPES = new Set<StaticServeAccessScope>(['workspace', 'channel', 'signed_link']);
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_STREAMS = 8;
const DEFAULT_SIGNED_LINK_TTL_SEC = 86_400;

@Injectable()
export class StaticServeConfigPolicy {
  static parseConfigJson(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
    if (!raw) return {};
    if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    }
    return {};
  }

  static normalizeConfig(
    rawInput: string | Record<string, unknown> | null | undefined,
  ): NormalizedStaticServeConfig {
    const raw = StaticServeConfigPolicy.parseConfigJson(rawInput);
    const modeCandidate = typeof raw.mode === 'string' ? raw.mode.trim() : '';
    const mode: StaticServeMode = VALID_MODES.has(modeCandidate as StaticServeMode)
      ? (modeCandidate as StaticServeMode)
      : 'gateway_tunnel';

    const mounts = StaticServeConfigPolicy.normalizeMounts(raw);

    const rawPolicy =
      raw.accessPolicy && typeof raw.accessPolicy === 'object' && !Array.isArray(raw.accessPolicy)
        ? (raw.accessPolicy as Record<string, unknown>)
        : {};
    const scopeCandidate =
      typeof rawPolicy.scope === 'string'
        ? rawPolicy.scope.trim()
        : typeof raw.accessScope === 'string'
          ? raw.accessScope.trim()
          : 'workspace';
    const scope: StaticServeAccessScope = VALID_SCOPES.has(scopeCandidate as StaticServeAccessScope)
      ? (scopeCandidate as StaticServeAccessScope)
      : 'workspace';
    const rawTtl = Number(rawPolicy.signedLinkMaxTtlSec);
    const signedLinkMaxTtlSec =
      Number.isFinite(rawTtl) && rawTtl >= 60 ? Math.min(Math.floor(rawTtl), 7 * 86_400) : DEFAULT_SIGNED_LINK_TTL_SEC;

    const rawLimits =
      raw.limits && typeof raw.limits === 'object' && !Array.isArray(raw.limits)
        ? (raw.limits as Record<string, unknown>)
        : {};
    const rawMaxBytes = Number(rawLimits.maxFileSizeBytes);
    const rawMaxMb = Number(raw.maxFileSizeMb);
    const maxFileSizeBytes =
      Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
        ? Math.min(Math.floor(rawMaxBytes), DEFAULT_MAX_FILE_BYTES)
        : Number.isFinite(rawMaxMb) && rawMaxMb > 0
          ? Math.min(Math.floor(rawMaxMb * 1024 * 1024), DEFAULT_MAX_FILE_BYTES)
          : DEFAULT_MAX_FILE_BYTES;
    const rawMaxStreams = Number(rawLimits.maxConcurrentStreams);
    const maxConcurrentStreams =
      Number.isFinite(rawMaxStreams) && rawMaxStreams >= 1
        ? Math.min(Math.floor(rawMaxStreams), 32)
        : DEFAULT_MAX_CONCURRENT_STREAMS;

    const rawSecurity =
      raw.security && typeof raw.security === 'object' && !Array.isArray(raw.security)
        ? (raw.security as Record<string, unknown>)
        : {};
    const directoryListing =
      typeof rawSecurity.directoryListing === 'boolean'
        ? rawSecurity.directoryListing
        : Boolean(raw.directoryListing);
    const denyGlobs = StaticServeConfigPolicy.normalizeDenyGlobs(rawSecurity.denyGlobs ?? raw.denyGlobs);

    const rawUpstream =
      raw.upstream && typeof raw.upstream === 'object' && !Array.isArray(raw.upstream)
        ? (raw.upstream as Record<string, unknown>)
        : {};
    const upstreamBaseUrl =
      (typeof rawUpstream.baseUrl === 'string' && rawUpstream.baseUrl.trim()) ||
      (typeof raw.upstreamBaseUrl === 'string' && raw.upstreamBaseUrl.trim()) ||
      '';
    const rawAuthType =
      (typeof rawUpstream.authType === 'string' && rawUpstream.authType.trim()) ||
      (typeof raw.upstreamAuthType === 'string' && raw.upstreamAuthType.trim()) ||
      'none';
    const authType =
      rawAuthType === 'bearer' || rawAuthType === 'hmac' ? rawAuthType : 'none';

    const autoPreviewAttachments = raw.autoPreviewAttachments !== false;

    return {
      mode,
      mounts,
      accessPolicy: { scope, signedLinkMaxTtlSec },
      limits: { maxFileSizeBytes, maxConcurrentStreams },
      security: { directoryListing, denyGlobs },
      ...(upstreamBaseUrl ? { upstream: { baseUrl: upstreamBaseUrl, authType } } : {}),
      autoPreviewAttachments,
    };
  }

  static sanitizeHelloDescriptor(raw: unknown): BotGatewayStaticServeDescriptor | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    if (rec.protocolVersion !== 1) return undefined;
    const rawModes = Array.isArray(rec.supportedModes) ? rec.supportedModes : ['gateway_tunnel'];
    const supportedModes = rawModes.filter(
      (m): m is StaticServeMode => typeof m === 'string' && VALID_MODES.has(m as StaticServeMode),
    );
    const rawRoots = Array.isArray(rec.allowedRoots) ? rec.allowedRoots : [];
    const allowedRoots = rawRoots
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)))
      .map((r) => ({
        id: typeof r.id === 'string' ? r.id.trim() : '',
        writable: Boolean(r.writable),
        exists: Boolean(r.exists),
      }))
      .filter((r) => r.id.length > 0 && r.id.length <= 64);

    return {
      protocolVersion: 1,
      supportedModes: supportedModes.length > 0 ? supportedModes : ['gateway_tunnel'],
      allowedRoots,
    };
  }

  private static normalizeMounts(raw: Record<string, unknown>): StaticServeMountSpec[] {
    if (Array.isArray(raw.mounts)) {
      const mounts: StaticServeMountSpec[] = [];
      for (const item of raw.mounts) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const m = item as Record<string, unknown>;
        const prefix = typeof m.prefix === 'string' ? m.prefix.trim() : '';
        const rootId = typeof m.rootId === 'string' ? m.rootId.trim() : '';
        if (!prefix || !rootId) continue;
        mounts.push({
          prefix,
          rootId,
          subpath: typeof m.subpath === 'string' ? m.subpath.trim() : '',
          readOnly: m.readOnly !== false,
          index: typeof m.index === 'string' && m.index.trim() ? m.index.trim() : 'index.html',
          spaFallback: Boolean(m.spaFallback),
          enabled: m.enabled !== false,
        });
      }
      return mounts;
    }

    const enableOut = raw.enableOutMount !== false;
    const enableWorkspace = raw.enableWorkspaceMount !== false;
    return [
      {
        prefix: 'out',
        rootId: 'bot_static_dir',
        subpath: '',
        readOnly: false,
        index: 'index.html',
        spaFallback: false,
        enabled: enableOut,
      },
      {
        prefix: 'workspace',
        rootId: 'workspace',
        subpath: '',
        readOnly: true,
        index: 'index.html',
        spaFallback: false,
        enabled: enableWorkspace,
      },
    ];
  }

  private static normalizeDenyGlobs(raw: unknown): string[] {
    if (Array.isArray(raw)) {
      return raw
        .filter((item): item is string => typeof item === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 64);
    }
    if (typeof raw === 'string') {
      const parsed = raw
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 64);
      return parsed.length > 0 ? parsed : ['**/node_modules/**'];
    }
    return ['**/node_modules/**'];
  }
}
