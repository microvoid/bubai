import type { WorkshopPluginManifest, WorkshopRuntimeConnectionStatus } from './types.js';

export type WorkshopConnectionState = 'active' | 'pending' | 'offline' | 'degraded';

export interface WorkshopStatusAgent {
  id: string;
  name: string;
  status?: string;
}

export interface WorkshopStatusInstallation {
  id: string;
  name: string;
  kind: string;
  botId: string | null;
  endpointUrl: string | null;
  transportMode: string | null;
  status: string;
  enabled?: boolean;
  lastError: string | null;
  lastTestedAt: string | null;
  deliveryCount?: number;
  config?: Record<string, unknown>;
  secrets?: ReadonlyArray<{ key: string }>;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
}

export interface WorkshopResolvedStatusResult<TAgent extends WorkshopStatusAgent = WorkshopStatusAgent> {
  state: WorkshopConnectionState;
  label: string;
  detail?: string;
  matchedAgent?: TAgent | null;
}

export function pluginRequiresEndpointUrl(spec?: Record<string, unknown>): boolean {
  if (!spec) return true;
  if (spec.requiresEndpointUrl === false) return false;
  if (spec.transport === 'gateway_ws') return false;
  return true;
}

export function resolveBotTemplateStatus<TAgent extends WorkshopStatusAgent>(
  installation: WorkshopStatusInstallation,
  agents: readonly TAgent[],
): WorkshopResolvedStatusResult<TAgent> {
  const normalizedName = installation.name.trim().toLowerCase();
  const matched =
    agents.find(
      (a) =>
        (installation.botId && a.id === installation.botId) ||
        a.name.trim().toLowerCase() === normalizedName,
    ) ?? null;

  if (matched) {
    if (matched.status === 'online') {
      return {
        state: 'active',
        label: 'Connected',
        detail: `Running locally (${matched.name})`,
        matchedAgent: matched,
      };
    }
    return {
      state: 'offline',
      label: 'Offline',
      detail: 'Open BubAI Desktop to reconnect',
      matchedAgent: matched,
    };
  }

  return {
    state: 'pending',
    label: 'Needs Desktop',
    detail: 'Open in BubAI Desktop to activate',
    matchedAgent: null,
  };
}

export function resolveRemoteBotStatus(
  installation: WorkshopStatusInstallation,
  plugin?: Pick<WorkshopPluginManifest, 'spec'> | null,
  options?: { deliveryCount?: number },
): WorkshopResolvedStatusResult<never> {
  if (installation.transportMode === 'feishu_ws') {
    if (installation.enabled === false) {
      return {
        state: 'offline',
        label: 'Disabled',
        detail: 'Long connection paused',
      };
    }

    const runtimeConnection = installation.runtimeConnection;
    if (runtimeConnection?.state === 'connected') {
      return {
        state: 'active',
        label: 'Connected',
        detail: 'Feishu WebSocket long connection active',
      };
    }

    if (
      runtimeConnection?.state === 'connecting' ||
      runtimeConnection?.state === 'reconnecting'
    ) {
      return {
        state: 'pending',
        label: 'Connecting',
        detail: runtimeConnection.lastError || 'Connecting to Feishu WebSocket…',
      };
    }

    const hasConfig = Boolean(installation.config);
    const hasAppId =
      !hasConfig ||
      (typeof installation.config?.appId === 'string' &&
        installation.config.appId.trim().length > 0);
    const hasAppSecret =
      !Array.isArray(installation.secrets) ||
      installation.secrets.some((secret) => secret.key === 'appSecret');
    const missingFeishuCreds = hasConfig && (!hasAppId || !hasAppSecret);

    if (missingFeishuCreds) {
      return {
        state: 'pending',
        label: 'Needs setup',
        detail: 'Add Feishu App ID & App Secret to connect',
      };
    }

    if (runtimeConnection?.state === 'error' || installation.status === 'degraded') {
      return {
        state: 'degraded',
        label: 'Degraded',
        detail:
          runtimeConnection?.lastError ||
          installation.lastError ||
          'Feishu WebSocket connection failed',
      };
    }

    if (runtimeConnection?.state === 'disconnected') {
      return {
        state: 'offline',
        label: 'Disconnected',
        detail:
          runtimeConnection.lastError ||
          'Feishu WebSocket long connection is disconnected',
      };
    }

    return {
      state: 'pending',
      label: 'Connecting',
      detail: 'Starting Feishu WebSocket long connection…',
    };
  }

  if (installation.status === 'degraded') {
    return {
      state: 'degraded',
      label: 'Degraded',
      detail: installation.lastError || 'Recent webhook delivery failed',
    };
  }

  const needsEndpoint = pluginRequiresEndpointUrl(plugin?.spec);
  if (needsEndpoint && !installation.endpointUrl && installation.transportMode !== 'gateway_ws') {
    return {
      state: 'pending',
      label: 'Needs endpoint',
      detail: 'Add an outbound Webhook URL to activate',
    };
  }

  const hasDeliveries = (options?.deliveryCount ?? installation.deliveryCount ?? 0) > 0;
  if (!needsEndpoint && !installation.lastTestedAt && !hasDeliveries) {
    return {
      state: 'pending',
      label: 'Awaiting webhook',
      detail: 'Configure Inbound Webhook URL in your external IM',
    };
  }

  return {
    state: 'active',
    label: 'Active',
    detail: installation.endpointUrl || 'Webhook ready',
  };
}
