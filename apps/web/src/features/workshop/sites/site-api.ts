import type { SiteDbPolicy, SiteSecurityWarning, SiteVisibility } from '@bubx/bot-adapters/workshop';
import { apiFetch } from '../../auth/auth-client';

export interface SiteItem {
  id: string;
  organizationId: string | null;
  slug: string;
  name: string;
  description: string;
  botId: string | null;
  ownerUserId: string;
  visibility: SiteVisibility;
  enabled: boolean;
  aclVersion: number;
  activeVersion: number;
  spaFallback: boolean;
  dbPolicy: SiteDbPolicy;
  securityWarnings?: SiteSecurityWarning[];
  dbSnapshotKey: string | null;
  dbSizeBytes: number;
  staticSizeBytes: number;
  url: string;
  shareUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SiteListResponse {
  sites: SiteItem[];
  siteOrigin: string | null;
  publicBaseUrl: string;
  isolatedOrigin: boolean;
}

export interface SiteDeploymentItem {
  id: string;
  version: number;
  fileCount: number;
  totalBytes: number;
  createdByUserId: string | null;
  createdByBotId: string | null;
  note: string;
  active: boolean;
  createdAt: string;
}

export interface SiteColumnMeta {
  name: string;
  type: string;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

export interface SiteTableSummary {
  name: string;
  rowCount: number;
  primaryKeyColumn: string | null;
  columns: SiteColumnMeta[];
}

export interface SiteRowsPage {
  table: string;
  primaryKeyColumn: string | null;
  columns: SiteColumnMeta[];
  rows: Record<string, unknown>[];
  total: number;
  limit: number;
  offset: number;
}

export interface SiteSqlResponse {
  ok: boolean;
  columns: string[];
  rows: Record<string, unknown>[];
  changes: number;
  lastInsertRowid: number | string | null;
  durationMs: number;
  rowCount: number;
  truncated: boolean;
  dbSizeBytes: number;
}

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { message?: string | string[]; error?: string };
      if (Array.isArray(data.message)) message = data.message.join(', ');
      else if (typeof data.message === 'string') message = data.message;
      else if (typeof data.error === 'string') message = data.error;
    } catch {
      // Ignore parse error
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export async function fetchSites(serverHttp: string): Promise<SiteListResponse> {
  const res = await apiFetch(`${serverHttp}/api/sites`);
  return readJson<SiteListResponse>(res);
}

export async function createSite(
  serverHttp: string,
  payload: {
    slug: string;
    name?: string;
    description?: string;
    visibility?: SiteVisibility;
    schemaSql?: string;
  },
): Promise<SiteItem> {
  const res = await apiFetch(`${serverHttp}/api/sites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await readJson<{ site: SiteItem }>(res);
  return data.site;
}

export async function publishStarterSite(
  serverHttp: string,
  payload: {
    slug: string;
    name?: string;
    visibility?: SiteVisibility;
    html: string;
    schemaSql?: string;
    configJson?: string;
  },
): Promise<SiteItem> {
  const form = new FormData();
  form.set('slug', payload.slug);
  if (payload.name) form.set('name', payload.name);
  if (payload.visibility) form.set('visibility', payload.visibility);
  if (payload.schemaSql) form.set('schemaSql', payload.schemaSql);
  if (payload.configJson) form.set('configJson', payload.configJson);
  form.set('pathsJson', JSON.stringify(['index.html']));
  form.append('files', new Blob([payload.html], { type: 'text/html' }), 'index.html');
  const res = await apiFetch(`${serverHttp}/api/sites/publish`, { method: 'POST', body: form });
  const data = await readJson<{ site: SiteItem }>(res);
  return data.site;
}

export async function updateSite(
  serverHttp: string,
  siteId: string,
  patch: {
    name?: string;
    description?: string;
    visibility?: SiteVisibility;
    enabled?: boolean;
    spaFallback?: boolean;
    rotateLink?: boolean;
  },
): Promise<SiteItem> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await readJson<{ site: SiteItem }>(res);
  return data.site;
}

export async function deleteSite(serverHttp: string, siteId: string): Promise<void> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}`, {
    method: 'DELETE',
  });
  await readJson<{ ok: boolean }>(res);
}

export async function fetchSiteDeployments(
  serverHttp: string,
  siteId: string,
): Promise<{ activeVersion: number; deployments: SiteDeploymentItem[] }> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}/deployments`);
  return readJson<{ activeVersion: number; deployments: SiteDeploymentItem[] }>(res);
}

export async function rollbackSite(
  serverHttp: string,
  siteId: string,
  version: number,
): Promise<SiteItem> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}/rollback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version }),
  });
  const data = await readJson<{ site: SiteItem }>(res);
  return data.site;
}

export async function fetchSiteDbTables(
  serverHttp: string,
  siteId: string,
): Promise<{ tables: SiteTableSummary[]; dbSizeBytes: number }> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/tables`);
  return readJson<{ tables: SiteTableSummary[]; dbSizeBytes: number }>(res);
}

export async function fetchSiteDbRows(
  serverHttp: string,
  siteId: string,
  table: string,
  params: { limit?: number; offset?: number; search?: string } = {},
): Promise<SiteRowsPage> {
  const qs = new URLSearchParams();
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.offset !== undefined) qs.set('offset', String(params.offset));
  if (params.search?.trim()) qs.set('search', params.search.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await apiFetch(
    `${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/tables/${encodeURIComponent(table)}/rows${suffix}`,
  );
  return readJson<SiteRowsPage>(res);
}

export async function insertSiteDbRow(
  serverHttp: string,
  siteId: string,
  table: string,
  row: Record<string, unknown>,
): Promise<{ rowid: number | string; dbSizeBytes: number }> {
  const res = await apiFetch(
    `${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/tables/${encodeURIComponent(table)}/rows`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(row),
    },
  );
  return readJson<{ rowid: number | string; dbSizeBytes: number }>(res);
}

export async function updateSiteDbRow(
  serverHttp: string,
  siteId: string,
  table: string,
  rowKey: string,
  patch: Record<string, unknown>,
): Promise<{ changes: number; dbSizeBytes: number }> {
  const res = await apiFetch(
    `${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(rowKey)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  return readJson<{ changes: number; dbSizeBytes: number }>(res);
}

export async function deleteSiteDbRow(
  serverHttp: string,
  siteId: string,
  table: string,
  rowKey: string,
): Promise<{ changes: number; dbSizeBytes: number }> {
  const res = await apiFetch(
    `${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/tables/${encodeURIComponent(table)}/rows/${encodeURIComponent(rowKey)}`,
    { method: 'DELETE' },
  );
  return readJson<{ changes: number; dbSizeBytes: number }>(res);
}

export async function runSiteDbSql(
  serverHttp: string,
  siteId: string,
  sql: string,
): Promise<SiteSqlResponse> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
  });
  return readJson<SiteSqlResponse>(res);
}

export async function createSiteDbSnapshot(
  serverHttp: string,
  siteId: string,
): Promise<{ snapshotKey: string; sizeBytes: number }> {
  const res = await apiFetch(`${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/snapshot`, {
    method: 'POST',
  });
  return readJson<{ snapshotKey: string; sizeBytes: number }>(res);
}

export async function downloadSiteDbExport(
  serverHttp: string,
  siteId: string,
  format: 'sqlite' | 'csv' | 'json',
  filename: string,
  table?: string,
): Promise<void> {
  const qs = new URLSearchParams({ format });
  if (table) qs.set('table', table);
  const res = await apiFetch(
    `${serverHttp}/api/sites/${encodeURIComponent(siteId)}/db/export?${qs.toString()}`,
  );
  if (!res.ok) {
    throw new Error(`Export failed (${res.status})`);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function isDestructiveClientSql(sql: string): boolean {
  const cleaned = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .trim();
  if (/\b(?:DROP\s+TABLE|DROP\s+INDEX|DROP\s+VIEW|TRUNCATE)\b/i.test(cleaned)) return true;
  if (/\bDELETE\s+FROM\b/i.test(cleaned) && !/\bWHERE\b/i.test(cleaned)) return true;
  if (/\bUPDATE\s+\S+\s+SET\b/i.test(cleaned) && !/\bWHERE\b/i.test(cleaned)) return true;
  return false;
}
