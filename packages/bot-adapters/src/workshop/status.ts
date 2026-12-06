import type { WorkshopPluginManifest } from './types.js';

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
  lastError: string | null;
  lastTestedAt: string | null;
  deliveryCount?: number;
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
      detail: 'Local CLI process is not running',
      matchedAgent: matched,
    };
  }

  return {
    state: 'pending',
    label: 'Needs local CLI',
    detail: 'Run activation command on your computer',
    matchedAgent: null,
  };
}

export function resolveRemoteBotStatus(
  installation: WorkshopStatusInstallation,
  plugin?: Pick<WorkshopPluginManifest, 'spec'> | null,
  options?: { deliveryCount?: number },
): WorkshopResolvedStatusResult<never> {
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
