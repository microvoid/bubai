export type WorkshopPluginKind = 'bot-template' | 'remote-bot';

export type WorkshopPermission =
  | 'bot:provision'
  | 'bot:credentials'
  | 'channel:read'
  | 'channel:write'
  | 'media:upload'
  | 'network:outbound'
  | 'local:exec';

export interface WorkshopPluginIcon {
  type: 'emoji' | 'url' | 'harness';
  value: string;
  background?: string;
}

export interface WorkshopPreflightCheck {
  id: string;
  label: string;
  check:
    | { type: 'binary'; bin: string; installHint: string }
    | { type: 'command'; cmd: string; expectExitCode?: number; fixHint: string }
    | { type: 'env'; name: string; required?: boolean; hint: string };
}

export interface WorkshopPluginManifest {
  id: string;
  version: string;
  kind: WorkshopPluginKind;
  name: string;
  tagline: string;
  description?: string;
  category?: 'creative' | 'remote' | 'im-bridge' | 'coding' | 'custom';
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
  configSchema: Record<string, unknown>;
  secretFields?: string[];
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
  if (obj.kind !== 'bot-template' && obj.kind !== 'remote-bot') {
    return { ok: false, error: 'Manifest "kind" must be "bot-template" or "remote-bot"' };
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name) {
    return { ok: false, error: 'Manifest "name" is required' };
  }
  const tagline = typeof obj.tagline === 'string' ? obj.tagline.trim() : '';
  const configSchema =
    obj.configSchema && typeof obj.configSchema === 'object'
      ? (obj.configSchema as Record<string, unknown>)
      : { type: 'object', properties: {} };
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
      obj.category === 'custom'
        ? obj.category
        : 'custom',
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
    spec,
  };

  return { ok: true, manifest };
}
