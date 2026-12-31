export type SiteVisibility = 'private' | 'workspace' | 'link' | 'public';
export type SiteTableOperation = 'read' | 'insert' | 'update' | 'delete';

export interface SiteNamedQueryDef {
  sql: string;
  readonly?: boolean;
}

export interface SiteDbPolicy {
  /** Whether authenticated site viewers can read non-internal tables by default (default: true). */
  defaultRead: boolean;
  /** Per-table explicit operation grants for browser `/<slug>/api/tables/:table`. */
  tables: Record<string, SiteTableOperation[]>;
  /** Named parameterized SQL endpoints exposed at `/<slug>/api/query/:name`. */
  queries: Record<string, SiteNamedQueryDef>;
}

export interface SitePluginConfig {
  scope: 'workspace' | 'selected_bots';
  botIds: string[];
  defaultVisibility: SiteVisibility;
  maxSites: number;
  maxDbSizeMb: number;
}

export const DEFAULT_SITE_PLUGIN_CONFIG: SitePluginConfig = {
  scope: 'workspace',
  botIds: [],
  defaultVisibility: 'workspace',
  maxSites: 20,
  maxDbSizeMb: 50,
};

export const DEFAULT_SITE_DB_POLICY: SiteDbPolicy = {
  defaultRead: true,
  tables: {},
  queries: {},
};

const VALID_VISIBILITIES = new Set<SiteVisibility>(['private', 'workspace', 'link', 'public']);
const VALID_TABLE_OPS = new Set<SiteTableOperation>(['read', 'insert', 'update', 'delete']);
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_QUERY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function normalizeSiteVisibility(value: unknown, fallback: SiteVisibility = 'workspace'): SiteVisibility {
  if (typeof value === 'string' && VALID_VISIBILITIES.has(value as SiteVisibility)) {
    return value as SiteVisibility;
  }
  return fallback;
}

export function normalizeSitePluginConfig(raw: unknown): SitePluginConfig {
  const input =
    typeof raw === 'string'
      ? (() => {
          try {
            return asRecord(JSON.parse(raw));
          } catch {
            return null;
          }
        })()
      : asRecord(raw);
  if (!input) return { ...DEFAULT_SITE_PLUGIN_CONFIG, botIds: [] };

  const scope = input.scope === 'selected_bots' ? 'selected_bots' : 'workspace';
  const botIds = Array.isArray(input.botIds)
    ? Array.from(
        new Set(
          input.botIds
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      )
    : [];
  const defaultVisibility = normalizeSiteVisibility(input.defaultVisibility, 'workspace');
  const rawMaxSites = typeof input.maxSites === 'number' ? Math.floor(input.maxSites) : DEFAULT_SITE_PLUGIN_CONFIG.maxSites;
  const maxSites = Number.isFinite(rawMaxSites) ? Math.min(Math.max(rawMaxSites, 1), 200) : DEFAULT_SITE_PLUGIN_CONFIG.maxSites;
  const rawMaxDbSizeMb =
    typeof input.maxDbSizeMb === 'number' ? Math.floor(input.maxDbSizeMb) : DEFAULT_SITE_PLUGIN_CONFIG.maxDbSizeMb;
  const maxDbSizeMb = Number.isFinite(rawMaxDbSizeMb)
    ? Math.min(Math.max(rawMaxDbSizeMb, 1), 200)
    : DEFAULT_SITE_PLUGIN_CONFIG.maxDbSizeMb;

  return {
    scope,
    botIds,
    defaultVisibility,
    maxSites,
    maxDbSizeMb,
  };
}

export function isSitePluginAllowedForBot(config: SitePluginConfig, botId: string | null | undefined): boolean {
  if (!botId) return true;
  if (config.scope === 'workspace') return true;
  return config.botIds.includes(botId);
}

export function normalizeSiteDbPolicy(raw: unknown): SiteDbPolicy {
  const input =
    typeof raw === 'string'
      ? (() => {
          try {
            return asRecord(JSON.parse(raw));
          } catch {
            return null;
          }
        })()
      : asRecord(raw);
  if (!input) {
    return { defaultRead: true, tables: {}, queries: {} };
  }

  const defaultRead = input.defaultRead !== false;
  const tables: Record<string, SiteTableOperation[]> = {};
  const rawTables = asRecord(input.tables);
  if (rawTables) {
    for (const [tableName, ops] of Object.entries(rawTables)) {
      if (!SAFE_IDENT_RE.test(tableName) || tableName.toLowerCase().startsWith('sqlite_')) continue;
      if (!Array.isArray(ops)) continue;
      const validOps = Array.from(
        new Set(
          ops.filter(
            (op): op is SiteTableOperation =>
              typeof op === 'string' && VALID_TABLE_OPS.has(op as SiteTableOperation),
          ),
        ),
      );
      if (validOps.length > 0) {
        tables[tableName] = validOps;
      }
    }
  }

  const queries: Record<string, SiteNamedQueryDef> = {};
  const rawQueries = asRecord(input.queries);
  if (rawQueries) {
    for (const [name, def] of Object.entries(rawQueries)) {
      if (!SAFE_QUERY_NAME_RE.test(name)) continue;
      if (typeof def === 'string' && def.trim()) {
        queries[name] = { sql: def.trim(), readonly: true };
        continue;
      }
      const defObj = asRecord(def);
      if (defObj && typeof defObj.sql === 'string' && defObj.sql.trim()) {
        queries[name] = {
          sql: defObj.sql.trim(),
          readonly: defObj.readonly !== false,
        };
      }
    }
  }

  return { defaultRead, tables, queries };
}
