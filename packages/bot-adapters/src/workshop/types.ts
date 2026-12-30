export type WorkshopPluginKind = 'bot-template' | 'remote-bot' | 'bot-capability';
export type WorkshopSupportTier = 'tier1' | 'community';

export type WorkshopPermission =
  | 'bot:provision'
  | 'bot:credentials'
  | 'channel:read'
  | 'channel:write'
  | 'media:upload'
  | 'network:outbound'
  | 'local:exec'
  | 'static:serve'
  | 'site:publish'
  | 'turn:usage:read';

export type WorkshopGlyphName =
  | 'palette'
  | 'video'
  | 'cloud'
  | 'globe'
  | 'monitor'
  | 'chats'
  | 'slack'
  | 'send'
  | 'terminal'
  | 'webhook'
  | 'sparkles'
  | 'coins';

export type WorkshopGlyphTone = 'purple' | 'blue' | 'amber' | 'green' | 'neutral';

export interface WorkshopPluginIcon {
  type: 'emoji' | 'url' | 'harness';
  value: string;
  background?: string;
  glyph?: WorkshopGlyphName;
  tone?: WorkshopGlyphTone;
}

export interface WorkshopSchemaVisibilityRule {
  field: string;
  equals?: string | number | boolean;
  notEquals?: string | number | boolean;
  truthy?: boolean;
}

export interface WorkshopSchemaProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  title?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  format?: string;
  placeholder?: string;
  minimum?: number;
  maximum?: number;
  'x-secret'?: boolean;
  'x-widget'?: string;
  'x-placeholder'?: string;
  'x-group'?: 'basic' | 'advanced';
  /** Installed-config section grouping (orthogonal to x-group install-wizard folding). */
  'x-section'?: 'basic' | 'credentials' | 'policy' | 'advanced';
  /** Conditional visibility evaluated against live config values. */
  'x-visible-when'?: WorkshopSchemaVisibilityRule;
  /** Optional grid span hint inside multi-column form grids ('half' | 'full'). */
  'x-width'?: 'half' | 'full';
  /** Render text or secret inputs with monospace typography (IDs, tokens, enum codes). */
  'x-mono'?: boolean;
  'x-enum-labels'?: Record<string, string>;
}

export interface WorkshopRuntimeConnectionStatus {
  mode: 'long_connection';
  state: 'connected' | 'connecting' | 'reconnecting' | 'disconnected' | 'error';
  connectedAt?: string | null;
  lastEventAt?: string | null;
  lastError?: string | null;
  reconnectCount?: number;
}

export interface WorkshopConfigSchema {
  type?: 'object';
  required?: string[];
  properties?: Record<string, WorkshopSchemaProperty>;
  [key: string]: unknown;
}

export interface WorkshopPreflightCheck {
  id: string;
  label: string;
  check:
    | { type: 'binary'; bin: string; installHint: string }
    | { type: 'command'; cmd: string; expectExitCode?: number; fixHint: string }
    | { type: 'env'; name: string; required?: boolean; hint: string };
}

export interface WorkshopOnboardingExample {
  label: string;
  prompt: string;
}

export interface WorkshopPluginOnboarding {
  examples?: WorkshopOnboardingExample[];
}

export interface WorkshopPluginManifest {
  id: string;
  version: string;
  kind: WorkshopPluginKind;
  name: string;
  tagline: string;
  description?: string;
  category?: 'creative' | 'remote' | 'im-bridge' | 'coding' | 'tools' | 'custom';
  /** Support tier for UI grouping: 'tier1' is officially covered in release gates; 'community' folds into collapsible examples. */
  supportTier?: WorkshopSupportTier;
  icon?: WorkshopPluginIcon;
  author: {
    name: string;
    url?: string;
  };
  source: {
    type: 'builtin' | 'git' | 'registry' | 'local' | 'custom';
    repository?: string;
    path?: string;
    ref?: string;
  };
  permissions: WorkshopPermission[];
  configSchema: WorkshopConfigSchema;
  secretFields?: string[];
  onboarding?: WorkshopPluginOnboarding;
  spec: Record<string, unknown>;
}

export function validateWorkshopManifest(input: unknown): {
  ok: true;
  manifest: WorkshopPluginManifest;
} | {
  ok: false;
  error: string;
} {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Manifest must be a JSON object' };
  }
  const obj = input as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id || !/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id)) {
    return { ok: false, error: 'Manifest "id" must be 2-64 chars (letters, digits, ., _, -)' };
  }
  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!version) {
    return { ok: false, error: 'Manifest "version" is required' };
  }
  if (obj.kind !== 'bot-template' && obj.kind !== 'remote-bot' && obj.kind !== 'bot-capability') {
    return { ok: false, error: 'Manifest "kind" must be "bot-template", "remote-bot", or "bot-capability"' };
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) {
    return { ok: false, error: 'Manifest "name" is required' };
  }
  const tagline = typeof obj.tagline === 'string' ? obj.tagline.trim() : '';
  const configSchema =
    obj.configSchema && typeof obj.configSchema === 'object'
      ? (obj.configSchema as WorkshopConfigSchema)
      : { type: 'object' as const, properties: {} };
  const spec =
    obj.spec && typeof obj.spec === 'object'
      ? (obj.spec as Record<string, unknown>)
      : {};
  const authorObj =
    obj.author && typeof obj.author === 'object'
      ? (obj.author as Record<string, unknown>)
      : {};
  const sourceObj =
    obj.source && typeof obj.source === 'object'
      ? (obj.source as Record<string, unknown>)
      : {};
  const permissions = Array.isArray(obj.permissions)
    ? obj.permissions.filter((p): p is WorkshopPermission => typeof p === 'string')
    : [];
  const secretFields = Array.isArray(obj.secretFields)
    ? obj.secretFields.filter((f): f is string => typeof f === 'string')
    : undefined;
  let onboarding: WorkshopPluginOnboarding | undefined;
  if (obj.onboarding && typeof obj.onboarding === 'object') {
    const onboardingObj = obj.onboarding as Record<string, unknown>;
    const rawExamples = Array.isArray(onboardingObj.examples) ? onboardingObj.examples : [];
    const examples = rawExamples
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => ({
        label: typeof item.label === 'string' ? item.label.trim() : '',
        prompt: typeof item.prompt === 'string' ? item.prompt.trim() : '',
      }))
      .filter((item) => item.label.length > 0 && item.prompt.length > 0);
    if (examples.length > 0) {
      onboarding = { examples };
    }
  }

  const manifest: WorkshopPluginManifest = {
    id,
    version,
    kind: obj.kind,
    name,
    tagline,
    description: typeof obj.description === 'string' ? obj.description : undefined,
    category:
      obj.category === 'creative' ||
      obj.category === 'remote' ||
      obj.category === 'im-bridge' ||
      obj.category === 'coding' ||
      obj.category === 'tools' ||
      obj.category === 'custom'
        ? obj.category
        : 'custom',
    ...(obj.supportTier === 'tier1' || obj.supportTier === 'community'
      ? { supportTier: obj.supportTier }
      : {}),
    icon:
      obj.icon && typeof obj.icon === 'object'
        ? (obj.icon as WorkshopPluginIcon)
        : undefined,
    author: {
      name: typeof authorObj.name === 'string' && authorObj.name.trim() ? authorObj.name.trim() : 'Community',
      url: typeof authorObj.url === 'string' ? authorObj.url : undefined,
    },
    source: {
      type:
        sourceObj.type === 'builtin' ||
        sourceObj.type === 'git' ||
        sourceObj.type === 'registry' ||
        sourceObj.type === 'local'
          ? sourceObj.type
          : 'custom',
      repository: typeof sourceObj.repository === 'string' ? sourceObj.repository : undefined,
      path: typeof sourceObj.path === 'string' ? sourceObj.path : undefined,
      ref: typeof sourceObj.ref === 'string' ? sourceObj.ref : undefined,
    },
    permissions,
    configSchema,
    secretFields,
    ...(onboarding ? { onboarding } : {}),
    spec,
  };

  return { ok: true, manifest };
}
