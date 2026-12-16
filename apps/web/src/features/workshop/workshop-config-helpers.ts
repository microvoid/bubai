import type {
  WorkshopInstallation,
  WorkshopPluginManifest,
  WorkshopSchemaProperty,
} from './types';

export type WorkshopSchemaEntry = [string, WorkshopSchemaProperty];

export interface PartitionedEmbeddedFields {
  basicFields: WorkshopSchemaEntry[];
  credentialFields: WorkshopSchemaEntry[];
  policyFields: WorkshopSchemaEntry[];
  advancedFields: WorkshopSchemaEntry[];
}

function isTruthyConfigValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  return Boolean(value);
}

/**
 * Evaluates declarative `x-visible-when` condition against live form config.
 * Hidden fields remain in state until saved, while secret submissions exclude hidden fields.
 */
export function isWorkshopFieldVisible(
  prop: WorkshopSchemaProperty,
  config: Record<string, unknown>,
  schemaProps?: Record<string, WorkshopSchemaProperty>,
): boolean {
  const rule = prop['x-visible-when'];
  if (!rule) return true;
  const raw =
    rule.field in config && config[rule.field] !== undefined
      ? config[rule.field]
      : schemaProps?.[rule.field]?.default;
  if (rule.equals !== undefined && raw !== rule.equals) return false;
  if (rule.notEquals !== undefined && raw === rule.notEquals) return false;
  if (rule.truthy !== undefined && isTruthyConfigValue(raw) !== rule.truthy) {
    return false;
  }
  return true;
}

/**
 * Splits schema properties (excluding `displayName`, bound to the top Name field)
 * into four semantic tiers for the installed Config workspace:
 * - `basicFields`: core identity & agent routing (always 1-click editable)
 * - `credentialFields`: platform connection & secrets (summarized when configured; expandable inline)
 * - `policyFields`: everyday chat/runtime defaults
 * - `advancedFields`: power-user overrides collapsed behind a progressive disclosure
 */
export function partitionEmbeddedConfigFields(
  schemaProps: readonly WorkshopSchemaEntry[],
): PartitionedEmbeddedFields {
  const filtered = schemaProps.filter(([key]) => key !== 'displayName');
  const hasExplicitSections = filtered.some(([, prop]) => Boolean(prop['x-section']));

  const basicFields: WorkshopSchemaEntry[] = [];
  const credentialFields: WorkshopSchemaEntry[] = [];
  const policyFields: WorkshopSchemaEntry[] = [];
  const advancedFields: WorkshopSchemaEntry[] = [];

  for (const entry of filtered) {
    const [, prop] = entry;
    if (hasExplicitSections) {
      const section = prop['x-section'];
      if (section === 'basic') {
        basicFields.push(entry);
      } else if (section === 'credentials') {
        credentialFields.push(entry);
      } else if (section === 'policy') {
        policyFields.push(entry);
      } else if (section === 'advanced') {
        advancedFields.push(entry);
      } else if (prop['x-group'] === 'advanced') {
        policyFields.push(entry);
      } else {
        basicFields.push(entry);
      }
    } else if (prop['x-group'] === 'advanced') {
      policyFields.push(entry);
    } else {
      basicFields.push(entry);
    }
  }

  return { basicFields, credentialFields, policyFields, advancedFields };
}

/**
 * Returns true when all required credential fields are already configured on the installation,
 * allowing credentials to collapse into a quiet single-line summary by default.
 */
export function areRequiredCredentialsConfigured(params: {
  credentialFields: readonly WorkshopSchemaEntry[];
  requiredKeys: ReadonlySet<string>;
  config: Record<string, unknown>;
  installation: WorkshopInstallation | null;
  secretFieldNames?: readonly string[];
}): boolean {
  const { credentialFields, requiredKeys, config, installation, secretFieldNames } = params;
  if (credentialFields.length === 0) return true;

  for (const [key, prop] of credentialFields) {
    if (!requiredKeys.has(key)) continue;
    const isSecret = Boolean(
      prop['x-secret'] || prop.format === 'password' || secretFieldNames?.includes(key),
    );
    if (isSecret) {
      const saved = Boolean(installation?.secrets.some((s) => s.key === key));
      if (!saved) return false;
      continue;
    }
    const raw = config[key];
    if (typeof raw !== 'string' || raw.trim().length === 0) return false;
  }

  return true;
}

export interface CredentialSummaryToken {
  text: string;
  mono?: boolean;
}

/**
 * Builds scannable tokens summarizing configured platform credentials when collapsed.
 */
export function buildCredentialsSummaryTokens(params: {
  config: Record<string, unknown>;
  installation: WorkshopInstallation | null;
  schemaProps: Record<string, WorkshopSchemaProperty>;
  labels: {
    longConnection: string;
    webhook: string;
    notConfigured: string;
  };
}): CredentialSummaryToken[] {
  const { config, installation, schemaProps, labels } = params;
  const tokens: CredentialSummaryToken[] = [];

  const appId = typeof config.appId === 'string' ? config.appId.trim() : '';
  if (appId) {
    tokens.push({ text: appId, mono: true });
  }

  const appSecret = installation?.secrets.find((s) => s.key === 'appSecret');
  if (appSecret?.maskedValue) {
    tokens.push({ text: appSecret.maskedValue, mono: true });
  }

  const mode = config.connectionMode ?? schemaProps.connectionMode?.default;
  if (mode === 'long_connection') {
    tokens.push({ text: labels.longConnection });
  } else if (mode === 'webhook') {
    tokens.push({ text: labels.webhook });
  }

  const domainVal = String(config.domain ?? schemaProps.domain?.default ?? '');
  if (domainVal) {
    const domainLabel = schemaProps.domain?.['x-enum-labels']?.[domainVal] ?? domainVal;
    tokens.push({ text: domainLabel });
  }

  if (tokens.length === 0) {
    tokens.push({ text: labels.notConfigured });
  }

  return tokens;
}

/**
 * Builds a concise live summary of current advanced settings so users can inspect
 * active values without expanding the disclosure.
 */
export function buildAdvancedLiveSummaryParts(params: {
  config: Record<string, unknown>;
  schemaProps: Record<string, WorkshopSchemaProperty>;
  labels: {
    historyCount: (count: number) => string;
    historyOff: string;
    reactionsOn: string;
    reactionsOff: string;
    channelLinked: string;
    ownerSet: string;
  };
}): string[] {
  const { config, schemaProps, labels } = params;
  const parts: string[] = [];

  if ('contextHistoryLimit' in schemaProps) {
    const rawLimit = config.contextHistoryLimit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? rawLimit
        : typeof schemaProps.contextHistoryLimit?.default === 'number'
          ? schemaProps.contextHistoryLimit.default
          : 15;
    parts.push(limit > 0 ? labels.historyCount(limit) : labels.historyOff);
  }

  if ('reactionsEnabled' in schemaProps) {
    const enabled =
      config.reactionsEnabled !== undefined
        ? Boolean(config.reactionsEnabled)
        : Boolean(schemaProps.reactionsEnabled?.default ?? true);
    parts.push(enabled ? labels.reactionsOn : labels.reactionsOff);
  }

  if (typeof config.targetChannelId === 'string' && config.targetChannelId.trim().length > 0) {
    parts.push(labels.channelLinked);
  }

  if (typeof config.ownerOpenId === 'string' && config.ownerOpenId.trim().length > 0) {
    parts.push(labels.ownerSet);
  }

  return parts;
}

function normalizeComparableValue(
  prop: WorkshopSchemaProperty,
  value: unknown,
): string | number | boolean {
  if (prop.type === 'boolean') return Boolean(value);
  if (prop.type === 'integer' || prop.type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    if (typeof prop.default === 'number') return prop.default;
    return '';
  }
  if (typeof value === 'string') return value.trim();
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * Counts how many currently visible advanced fields diverge from their schema default
 * (or hold a non-empty value / saved secret when no default is defined).
 */
export function countCustomizedAdvancedFields(
  advancedFields: readonly WorkshopSchemaEntry[],
  config: Record<string, unknown>,
  secrets: Record<string, string>,
  installation: WorkshopInstallation | null,
  schemaProps?: Record<string, WorkshopSchemaProperty>,
  secretFieldNames?: readonly string[],
): number {
  let count = 0;
  for (const [key, prop] of advancedFields) {
    if (!isWorkshopFieldVisible(prop, config, schemaProps)) continue;
    const isSecret = Boolean(
      prop['x-secret'] || prop.format === 'password' || secretFieldNames?.includes(key),
    );
    if (isSecret) {
      const hasDraft = (secrets[key] ?? '').trim().length > 0;
      const hasSaved = Boolean(installation?.secrets.some((s) => s.key === key));
      if (hasDraft || hasSaved) count += 1;
      continue;
    }
    const current = normalizeComparableValue(prop, config[key]);
    const defaultValue = normalizeComparableValue(
      prop,
      prop.default !== undefined ? prop.default : prop.type === 'boolean' ? false : '',
    );
    if (current !== defaultValue) {
      count += 1;
    }
  }
  return count;
}

export interface WorkshopConfigSnapshot {
  name: string;
  config: Record<string, unknown>;
  endpointUrl: string;
}

/**
 * Computes whether an installed plugin config form has semantic unsaved edits.
 */
export function isWorkshopConfigDirty(params: {
  initial: WorkshopConfigSnapshot;
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  endpointUrl: string;
  schemaProps: readonly WorkshopSchemaEntry[];
  visibleKeys?: ReadonlySet<string>;
  secretFieldNames?: readonly string[];
}): boolean {
  const { initial, name, config, secrets, endpointUrl, schemaProps, visibleKeys, secretFieldNames } =
    params;

  if (name.trim() !== initial.name.trim()) return true;
  if (endpointUrl.trim() !== initial.endpointUrl.trim()) return true;

  for (const [key, prop] of schemaProps) {
    if (key === 'displayName') continue;
    if (visibleKeys && !visibleKeys.has(key)) continue;

    const isSecret = Boolean(
      prop['x-secret'] || prop.format === 'password' || secretFieldNames?.includes(key),
    );
    if (isSecret) {
      if ((secrets[key] ?? '').trim().length > 0) return true;
      continue;
    }

    const currentVal = normalizeComparableValue(prop, config[key]);
    const initialVal = normalizeComparableValue(prop, initial.config[key]);
    if (currentVal !== initialVal) return true;
  }

  return false;
}

/**
 * Only show webhook signing-secret rotation when the plugin actually uses BubAI signing secrets.
 */
export function supportsWorkshopSecretRotation(
  plugin: Pick<WorkshopPluginManifest, 'spec'>,
  adapterSupportsSecretRotation: boolean | undefined,
): boolean {
  if (!adapterSupportsSecretRotation) return false;
  return plugin.spec?.autoGenerateSigningSecret !== false;
}
