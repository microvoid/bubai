export type SiteVisibility = 'private' | 'workspace' | 'link' | 'public';
export type SiteTableOperation = 'read' | 'insert' | 'update' | 'delete';
export type SiteVisitorRole = 'site_owner' | 'member' | 'anon';
export type SiteAccessLevel = 'none' | 'all' | 'member' | 'owner' | 'site_owner';
export type SiteInsertAccessLevel = 'none' | 'all' | 'member' | 'site_owner';
export type SiteQueryAllowLevel = 'all' | 'member' | 'site_owner';

export interface SiteTablePolicyRule {
  /** Column storing the owning visitor UID (server-stamped on insert, enforced on owner-scoped ops). */
  ownerColumn?: string;
  read?: SiteAccessLevel;
  insert?: SiteInsertAccessLevel;
  update?: SiteAccessLevel;
  delete?: SiteAccessLevel;
  /** Explicit allowlist of columns accepted from browser insert/update payloads. */
  writableColumns?: string[];
}

export type SiteTablePolicyEntry = SiteTableOperation[] | SiteTablePolicyRule;

export interface ResolvedSiteTableRule {
  ownerColumn: string | null;
  read: SiteAccessLevel;
  insert: SiteInsertAccessLevel;
  update: SiteAccessLevel;
  delete: SiteAccessLevel;
  writableColumns: string[] | null;
}

export interface SiteNamedQueryDef {
  sql: string;
  readonly?: boolean;
  allow?: SiteQueryAllowLevel;
}

export type SiteSecurityWarningCode =
  | 'EXTERNAL_DEFAULT_READ'
  | 'EXTERNAL_PUBLIC_FORM_READ'
  | 'EXTERNAL_ANON_MUTATION'
  | 'EXTERNAL_PUBLIC_TABLE_READ'
  | 'EXTERNAL_ANON_UNRESTRICTED_INSERT';

export interface SiteSecurityWarning {
  code: SiteSecurityWarningCode;
  severity: 'high' | 'medium';
  /** Affected table names, if applicable. */
  targets: string[];
}

export interface SiteDbPolicy {
  /** Whether site viewers can read non-internal tables by default (default: false, deny-by-default). */
  defaultRead: boolean;
  /** Per-table explicit operation grants or RLS rules for browser `/<slug>/api/tables/:table`. */
  tables: Record<string, SiteTablePolicyEntry>;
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
  defaultRead: false,
  tables: {},
  queries: {},
};

const VALID_VISIBILITIES = new Set<SiteVisibility>(['private', 'workspace', 'link', 'public']);
const VALID_TABLE_OPS = new Set<SiteTableOperation>(['read', 'insert', 'update', 'delete']);
const VALID_ACCESS_LEVELS = new Set<SiteAccessLevel>(['none', 'all', 'member', 'owner', 'site_owner']);
const VALID_INSERT_LEVELS = new Set<SiteInsertAccessLevel>(['none', 'all', 'member', 'site_owner']);
const VALID_QUERY_ALLOW_LEVELS = new Set<SiteQueryAllowLevel>(['all', 'member', 'site_owner']);
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SAFE_QUERY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

function isSafeIdent(value: unknown): value is string {
  return typeof value === 'string' && SAFE_IDENT_RE.test(value) && !value.toLowerCase().startsWith('sqlite_');
}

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
    return { defaultRead: false, tables: {}, queries: {} };
  }

  const defaultRead = input.defaultRead === true;
  const tables: Record<string, SiteTablePolicyEntry> = {};
  const rawTables = asRecord(input.tables);
  if (rawTables) {
    for (const [tableName, entry] of Object.entries(rawTables)) {
      if (!isSafeIdent(tableName)) continue;
      if (Array.isArray(entry)) {
        const validOps = Array.from(
          new Set(
            entry.filter(
              (op): op is SiteTableOperation =>
                typeof op === 'string' && VALID_TABLE_OPS.has(op as SiteTableOperation),
            ),
          ),
        );
        if (validOps.length > 0) {
          tables[tableName] = validOps;
        }
        continue;
      }
      const ruleObj = asRecord(entry);
      if (!ruleObj) continue;
      const rule: SiteTablePolicyRule = {};
      if (isSafeIdent(ruleObj.ownerColumn)) rule.ownerColumn = ruleObj.ownerColumn;
      if (typeof ruleObj.read === 'string' && VALID_ACCESS_LEVELS.has(ruleObj.read as SiteAccessLevel)) {
        rule.read = ruleObj.read as SiteAccessLevel;
      }
      if (typeof ruleObj.insert === 'string' && VALID_INSERT_LEVELS.has(ruleObj.insert as SiteInsertAccessLevel)) {
        rule.insert = ruleObj.insert as SiteInsertAccessLevel;
      }
      if (typeof ruleObj.update === 'string' && VALID_ACCESS_LEVELS.has(ruleObj.update as SiteAccessLevel)) {
        rule.update = ruleObj.update as SiteAccessLevel;
      }
      if (typeof ruleObj.delete === 'string' && VALID_ACCESS_LEVELS.has(ruleObj.delete as SiteAccessLevel)) {
        rule.delete = ruleObj.delete as SiteAccessLevel;
      }
      if (Array.isArray(ruleObj.writableColumns)) {
        const cols = Array.from(new Set(ruleObj.writableColumns.filter(isSafeIdent)));
        if (cols.length > 0) rule.writableColumns = cols;
      }
      if (Object.keys(rule).length > 0) {
        tables[tableName] = rule;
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
        const normalized: SiteNamedQueryDef = {
          sql: defObj.sql.trim(),
          readonly: defObj.readonly !== false,
        };
        if (
          typeof defObj.allow === 'string' &&
          VALID_QUERY_ALLOW_LEVELS.has(defObj.allow as SiteQueryAllowLevel)
        ) {
          normalized.allow = defObj.allow as SiteQueryAllowLevel;
        }
        queries[name] = normalized;
      }
    }
  }

  return { defaultRead, tables, queries };
}

export function resolveSiteTableRule(policy: SiteDbPolicy, table: string): ResolvedSiteTableRule {
  const defaultReadLevel: SiteAccessLevel = policy.defaultRead ? 'all' : 'none';
  if (!isSafeIdent(table)) {
    return { ownerColumn: null, read: 'none', insert: 'none', update: 'none', delete: 'none', writableColumns: null };
  }
  const entry = policy.tables[table];
  if (!entry) {
    return {
      ownerColumn: null,
      read: defaultReadLevel,
      insert: 'none',
      update: 'none',
      delete: 'none',
      writableColumns: null,
    };
  }
  if (Array.isArray(entry)) {
    return {
      ownerColumn: null,
      read: entry.includes('read') ? 'all' : 'none',
      insert: entry.includes('insert') ? 'all' : 'none',
      update: entry.includes('update') ? 'all' : 'none',
      delete: entry.includes('delete') ? 'all' : 'none',
      writableColumns: null,
    };
  }
  return {
    ownerColumn: entry.ownerColumn ?? null,
    read: entry.read ?? defaultReadLevel,
    insert: entry.insert ?? 'none',
    update: entry.update ?? 'none',
    delete: entry.delete ?? 'none',
    writableColumns: entry.writableColumns?.length ? entry.writableColumns : null,
  };
}

export function evaluateSiteSecurityWarnings(
  visibility: SiteVisibility,
  policy: SiteDbPolicy,
): SiteSecurityWarning[] {
  if (visibility !== 'public' && visibility !== 'link') return [];
  const warnings: SiteSecurityWarning[] = [];
  if (policy.defaultRead) {
    warnings.push({ code: 'EXTERNAL_DEFAULT_READ', severity: 'high', targets: [] });
  }
  const formReadTables: string[] = [];
  const anonMutationTables: string[] = [];
  const publicReadOnlyTables: string[] = [];
  const unrestrictedInsertTables: string[] = [];

  for (const table of Object.keys(policy.tables).sort()) {
    const rule = resolveSiteTableRule(policy, table);
    if (rule.update === 'all' || rule.delete === 'all') {
      anonMutationTables.push(table);
    }
    if (rule.read === 'all' && rule.insert === 'all') {
      formReadTables.push(table);
    } else if (rule.read === 'all') {
      publicReadOnlyTables.push(table);
    }
    if (rule.insert === 'all' && !rule.writableColumns?.length) {
      unrestrictedInsertTables.push(table);
    }
  }

  if (formReadTables.length > 0) {
    warnings.push({ code: 'EXTERNAL_PUBLIC_FORM_READ', severity: 'high', targets: formReadTables });
  }
  if (anonMutationTables.length > 0) {
    warnings.push({ code: 'EXTERNAL_ANON_MUTATION', severity: 'high', targets: anonMutationTables });
  }
  if (publicReadOnlyTables.length > 0) {
    warnings.push({ code: 'EXTERNAL_PUBLIC_TABLE_READ', severity: 'medium', targets: publicReadOnlyTables });
  }
  if (unrestrictedInsertTables.length > 0) {
    warnings.push({
      code: 'EXTERNAL_ANON_UNRESTRICTED_INSERT',
      severity: 'medium',
      targets: unrestrictedInsertTables,
    });
  }
  return warnings;
}

export function formatSiteSecurityWarning(warning: SiteSecurityWarning): string {
  const list = warning.targets.join(', ');
  switch (warning.code) {
    case 'EXTERNAL_DEFAULT_READ':
      return 'db.defaultRead is true on an external site — any undeclared SQLite table can be read by anonymous visitors. Set "defaultRead": false in site.json.';
    case 'EXTERNAL_PUBLIC_FORM_READ':
      return `Tables [${list}] allow both anonymous insert and public read — visitors can read every submission. Set "read": "owner" (with "ownerColumn") or "read": "none".`;
    case 'EXTERNAL_ANON_MUTATION':
      return `Tables [${list}] allow anonymous update/delete on any row. Restrict to "owner" (with "ownerColumn"), "member", or "site_owner".`;
    case 'EXTERNAL_PUBLIC_TABLE_READ':
      return `Tables [${list}] are readable by anyone with the URL — ensure they contain no private or personal data.`;
    case 'EXTERNAL_ANON_UNRESTRICTED_INSERT':
      return `Tables [${list}] allow anonymous insert without "writableColumns". Add a "writableColumns" allowlist to prevent spoofing extra columns.`;
  }
}
