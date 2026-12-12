export type {
  WorkshopConfigSchema,
  WorkshopGlyphName,
  WorkshopGlyphTone,
  WorkshopOnboardingExample,
  WorkshopPluginIcon,
  WorkshopPluginKind,
  WorkshopPluginManifest,
  WorkshopPluginOnboarding,
  WorkshopPreflightCheck,
  WorkshopRuntimeConnectionStatus,
  WorkshopSupportTier,
} from '@bubx/bot-adapters/workshop';

import type {
  WorkshopRuntimeConnectionStatus,
  WorkshopSchemaProperty as BaseWorkshopSchemaProperty,
} from '@bubx/bot-adapters/workshop';

export type WorkshopSchemaProperty = BaseWorkshopSchemaProperty & {
  minimum?: number;
  maximum?: number;
};

export interface MaskedSecretSummary {
  key: string;
  maskedValue: string;
  keyVersion: number;
  rotatedAt: string | null;
  updatedAt: string;
}

export interface WorkshopInstallation {
  id: string;
  pluginId: string;
  version: string;
  kind: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  botId: string | null;
  endpointUrl: string | null;
  transportMode: string | null;
  status: 'active' | 'degraded' | 'disabled' | string;
  consecutiveFailures: number;
  lastError: string | null;
  lastTestedAt: string | null;
  deliveryCount?: number;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
  createdAt: string;
  updatedAt: string;
  secrets: MaskedSecretSummary[];
}

export interface WorkshopDeliveryLog {
  id: string;
  installationId: string;
  direction: 'inbound' | 'outbound' | string;
  eventType: string;
  deliveryId: string | null;
  turnId: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  attempt: number;
  ok: boolean;
  error: string | null;
  requestPreview: string | null;
  createdAt: string;
}

export interface IssuedCredentials {
  signingSecret?: string;
  inboundWebhookPath?: string;
  applyCommand?: string;
}

export type InstallationConnectionState = 'active' | 'pending' | 'offline' | 'degraded';

export interface WorkshopTestResult {
  ok: boolean;
  kind: string;
  delivery?: {
    ok: boolean;
    deliveryId: string;
    httpStatus: number | null;
    latencyMs: number;
    attempts: number;
    error: string | null;
    responsePreview: string;
  };
  cliChecks?: Array<{
    binary: string;
    required?: boolean;
    available: boolean;
    hint?: string;
  }>;
  checks?: Array<{
    name: string;
    status: 'pass' | 'fail';
    detail: string;
  }>;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
  message?: string;
}
