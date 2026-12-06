import type { ReactNode } from 'react';
import type { Participant } from '../../messages/types';
import type {
  InstallationConnectionState,
  IssuedCredentials,
  WorkshopDeliveryLog,
  WorkshopInstallation,
  WorkshopPluginManifest,
  WorkshopTestResult,
} from '../types';

export interface WorkshopResolvedStatus {
  state: InstallationConnectionState;
  label: string;
  detail?: string;
  matchedAgent?: Participant | null;
}

export interface WorkshopPrimaryAction {
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}

export interface WorkshopResolveStatusOptions {
  deliveries?: readonly WorkshopDeliveryLog[];
}

export interface WorkshopAdapterContext {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation;
  agents: readonly Participant[];
  status: WorkshopResolvedStatus;
  issuedCredentials: IssuedCredentials | null;
  testResult: WorkshopTestResult | null;
  testing: boolean;
  deliveries: readonly WorkshopDeliveryLog[];
  copiedKey: string | null;
  copyText: (key: string, value: string) => void;
  onTest: () => void;
  onRefreshDeliveries: () => void;
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
}

export interface WorkshopKindAdapter {
  readonly kind: string;
  readonly kindLabel: string;
  readonly filterLabel: string;
  readonly sectionTitle: string;
  readonly sectionSubtitle: string;
  readonly order: number;
  readonly supportsSecretRotation?: boolean;
  resolveTransportMode: (plugin: WorkshopPluginManifest) => 'webhook' | 'gateway_ws' | 'cli';
  requiresEndpointField?: (plugin: WorkshopPluginManifest, schemaPropKeys: readonly string[]) => boolean;
  resolveStatus: (
    installation: WorkshopInstallation,
    plugin: WorkshopPluginManifest | null | undefined,
    agents: readonly Participant[],
    options?: WorkshopResolveStatusOptions,
  ) => WorkshopResolvedStatus;
  getPrimaryAction: (ctx: WorkshopAdapterContext) => WorkshopPrimaryAction | null;
  getDiagnosticsCount?: (ctx: { deliveries: readonly WorkshopDeliveryLog[]; plugin: WorkshopPluginManifest }) => number | null;
  renderActivation: (ctx: WorkshopAdapterContext) => ReactNode;
  renderDiagnostics: (ctx: WorkshopAdapterContext) => ReactNode;
}
