export type WorkshopPluginKind = 'bot-template' | 'remote-bot';

export interface WorkshopSchemaProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  format?: string;
  'x-secret'?: boolean;
  'x-widget'?: string;
  'x-placeholder'?: string;
}

export interface WorkshopConfigSchema {
  type?: 'object';
  required?: string[];
  properties?: Record<string, WorkshopSchemaProperty>;
}

export interface WorkshopPluginIcon {
  type: 'emoji' | 'url' | 'harness';
  value: string;
  background?: string;
}

export interface WorkshopPluginManifest {
  id: string;
  version: string;
  kind: WorkshopPluginKind;
  name: string;
  tagline: string;
  description?: string;
  category?: 'creative' | 'remote' | 'im-bridge' | 'coding' | 'custom';
  author: {
    name: string;
    url?: string;
  };
  icon?: WorkshopPluginIcon;
  permissions?: string[];
  source: {
    type: 'builtin' | 'git' | 'registry' | 'local' | 'custom';
    repository?: string;
    path?: string;
    ref?: string;
  };
  configSchema: WorkshopConfigSchema;
  secretFields?: string[];
  spec?: Record<string, unknown>;
}

export function renderPluginIconText(icon?: WorkshopPluginIcon): string {
  if (!icon) return '🧩';
  if (icon.type === 'emoji') return icon.value;
  return '🧩';
}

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
  kind: WorkshopPluginKind | string;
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
}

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
    installHint?: string;
  }>;
  message?: string;
}
