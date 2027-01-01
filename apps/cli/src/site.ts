import fs from 'node:fs';
import path from 'node:path';
import { isHardBlacklistedPath } from '@bubx/bot-adapters/transports/gateway';
import { formatSiteSecurityWarning, type SiteSecurityWarning } from '@bubx/bot-adapters/workshop';
import { getConfigPath, loadCliConfig } from './config';
import { formatTable } from './format';

export interface SiteCliCommandInput {
  sub?: string;
  rest: string[];
  flags: Record<string, string | boolean>;
  serverUrl: string;
  token?: string;
}

const MAX_CLI_SITE_FILES = 500;
const MAX_CLI_SITE_BYTES = 50 * 1024 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', '.ssh', '.aws', '.gnupg']);

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function resolveAuthHeader(
  flags: Record<string, string | boolean>,
  fallbackToken?: string,
): { token?: string } {
  const explicit =
    getStringFlag(flags, 'token') ||
    getStringFlag(flags, 'bot-token') ||
    process.env.BUBAI_BOT_TOKEN?.trim() ||
    process.env.BUBAI_TOKEN?.trim();
  if (explicit) return { token: explicit };

  const saved = loadCliConfig();
  const botSelector =
    getStringFlag(flags, 'agent') ||
    process.env.BUBAI_BOT_ID?.trim() ||
    process.env.BUBAI_EXTERNAL_ID?.trim();
  const allLocalAgents = [
    ...(saved.localAgents ?? []),
    ...Object.values(saved.serverProfiles ?? {}).flatMap((p) => p.localAgents ?? []),
  ];
  if (botSelector) {
    const matched = allLocalAgents.find(
      (a) => a.externalId === botSelector || a.name === botSelector,
    );
    const botApiKey = (matched as { apiKey?: string; botToken?: string } | undefined)?.apiKey
      ?? (matched as { apiKey?: string; botToken?: string } | undefined)?.botToken;
    if (botApiKey?.trim()) return { token: botApiKey.trim() };
  }
  return { token: fallbackToken || saved.token };
}

async function siteApiFetch<T>(
  serverUrl: string,
  endpointPath: string,
  init: RequestInit,
  token?: string,
): Promise<T> {
  const base = serverUrl.replace(/\/+$/, '');
  const headers = new Headers(init.headers ?? {});
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(`${base}${endpointPath}`, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string; message?: string } | null;
    const msg = errObj?.error || errObj?.message || text || `HTTP ${res.status}`;
    throw new Error(`Site API failed (${res.status}): ${msg}`);
  }
  return parsed as T;
}

export function collectSiteDirectoryFiles(
  rootDir: string,
  options: { excludeSiteJson?: boolean } = {},
): Array<{ absPath: string; relPath: string; size: number }> {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Publish directory not found: ${resolvedRoot}`);
  }
  const stateDir = path.dirname(getConfigPath());
  const out: Array<{ absPath: string; relPath: string; size: number }> = [];
  let totalBytes = 0;

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const relPosix = path.relative(resolvedRoot, absPath).split(path.sep).join('/');
      const relSegments = relPosix.split('/').filter(Boolean);
      if (isHardBlacklistedPath({ relSegments, absolutePath: absPath, stateDir })) continue;
      if (options.excludeSiteJson && relPosix === 'site.json') continue;
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile()) {
        const size = fs.statSync(absPath).size;
        totalBytes += size;
        if (out.length + 1 > MAX_CLI_SITE_FILES) {
          throw new Error(`Too many files (max ${MAX_CLI_SITE_FILES})`);
        }
        if (totalBytes > MAX_CLI_SITE_BYTES) {
          throw new Error(`Site bundle exceeds ${Math.round(MAX_CLI_SITE_BYTES / 1024 / 1024)} MiB`);
        }
        out.push({ absPath, relPath: relPosix, size });
      }
    }
  };
  walk(resolvedRoot);
  if (out.length === 0) {
    throw new Error(`No publishable files found in ${resolvedRoot}`);
  }
  return out;
}

function printSecurityWarnings(warnings?: readonly SiteSecurityWarning[]): void {
  if (!warnings?.length) return;
  for (const warning of warnings) {
    const label = warning.severity === 'high' ? 'SECURITY WARNING [HIGH]' : 'SECURITY NOTE [MEDIUM]';
    console.warn(`${label}: ${formatSiteSecurityWarning(warning)}`);
  }
}

function printSiteUsage(): string {
  return [
    'Usage:',
    '  bub site publish <dir> --slug <slug> [--name <name>] [--visibility private|workspace|link|public] [--schema <file.sql>] [--config <site.json>] [--spa] [--note <text>] [--json]',
    '  bub site list [--json]',
    '  bub site access --slug <slug> [--visibility private|workspace|link|public] [--rotate-link] [--enable | --disable] [--json]',
    '  bub site db tables --slug <slug> [--json]',
    '  bub site db query|exec --slug <slug> (--sql "<sql>" | --file <path>) [--json]',
    '  bub site db snapshot --slug <slug> [--json]',
    '  bub site rollback --slug <slug> --version <N> [--json]',
    '  bub site delete --slug <slug> [--json]',
    '',
    'Security defaults:',
    '  - db.defaultRead defaults to false (deny-by-default). Declare per-table rules in site.json.',
    '  - For public/link forms, use { "ownerColumn": "owner_id", "insert": "all", "read": "owner"|"none", "writableColumns": [...] } and avoid innerHTML.',
  ].join('\n');
}

export async function runSiteCommand(input: SiteCliCommandInput): Promise<void> {
  const { sub, rest, flags, serverUrl } = input;
  const { token } = resolveAuthHeader(flags, input.token);
  const asJson = Boolean(flags.json);

  if (!sub || sub === 'help' || sub === '--help') {
    console.log(printSiteUsage());
    return;
  }

  if (sub === 'list') {
    const res = await siteApiFetch<{
      sites: Array<{
        slug: string;
        name: string;
        visibility: string;
        activeVersion: number;
        dbSizeBytes: number;
        url: string;
        shareUrl: string | null;
        enabled: boolean;
      }>;
    }>(serverUrl, '/api/sites', { method: 'GET' }, token);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (!res.sites.length) {
      console.log('No published sites yet. Run `bub site publish <dir> --slug <slug>` to create one.');
      return;
    }
    console.log(
      formatTable(
        ['SLUG', 'NAME', 'VISIBILITY', 'VER', 'URL'],
        res.sites.map((s) => [
          s.slug,
          s.name,
          s.enabled ? s.visibility : `${s.visibility} (disabled)`,
          `v${s.activeVersion}`,
          s.shareUrl ?? s.url,
        ]),
      ),
    );
    return;
  }

  if (sub === 'publish') {
    const targetDir = rest[0];
    const slug = getStringFlag(flags, 'slug');
    if (!targetDir || !slug) {
      throw new Error('Usage: bub site publish <dir> --slug <slug> [--name <name>] [--visibility private|workspace|link|public] [--schema <file.sql>] [--config <site.json>]');
    }
    const resolvedDir = path.resolve(targetDir);
    const configPathFlag = getStringFlag(flags, 'config');
    const autoSiteJsonPath = path.join(resolvedDir, 'site.json');
    let configJson: string | undefined;
    let excludeSiteJson = false;
    if (configPathFlag) {
      configJson = fs.readFileSync(path.resolve(configPathFlag), 'utf8');
    } else if (fs.existsSync(autoSiteJsonPath) && fs.statSync(autoSiteJsonPath).isFile()) {
      configJson = fs.readFileSync(autoSiteJsonPath, 'utf8');
      excludeSiteJson = true;
    }
    const schemaPathFlag = getStringFlag(flags, 'schema');
    const schemaSql = schemaPathFlag ? fs.readFileSync(path.resolve(schemaPathFlag), 'utf8') : undefined;

    const collected = collectSiteDirectoryFiles(resolvedDir, { excludeSiteJson });
    const form = new FormData();
    form.set('slug', slug);
    const name = getStringFlag(flags, 'name');
    if (name) form.set('name', name);
    const description = getStringFlag(flags, 'description');
    if (description) form.set('description', description);
    const visibility = getStringFlag(flags, 'visibility');
    if (visibility) form.set('visibility', visibility);
    const note = getStringFlag(flags, 'note');
    if (note) form.set('note', note);
    if (flags.spa) form.set('spaFallback', 'true');
    if (configJson) form.set('configJson', configJson);
    if (schemaSql) form.set('schemaSql', schemaSql);
    form.set('pathsJson', JSON.stringify(collected.map((f) => f.relPath)));

    for (const file of collected) {
      const bytes = fs.readFileSync(file.absPath);
      form.append('files', new Blob([bytes]), path.basename(file.relPath));
    }

    const res = await siteApiFetch<{
      site: {
        slug: string;
        name: string;
        visibility: string;
        url: string;
        shareUrl: string | null;
        securityWarnings?: SiteSecurityWarning[];
      };
      deployment: { version: number; fileCount: number; totalBytes: number };
    }>(serverUrl, '/api/sites/publish', { method: 'POST', body: form }, token);

    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Published ${res.site.name} (${res.site.slug}) · v${res.deployment.version} (${res.deployment.fileCount} files)`);
    console.log(`URL: ${res.site.url}`);
    if (res.site.shareUrl) console.log(`Share link: ${res.site.shareUrl}`);
    console.log(`Visibility: ${res.site.visibility}`);
    printSecurityWarnings(res.site.securityWarnings);
    return;
  }

  if (sub === 'access') {
    const slug = getStringFlag(flags, 'slug') || rest[0];
    if (!slug) throw new Error('Usage: bub site access --slug <slug> [--visibility private|workspace|link|public] [--rotate-link] [--enable|--disable]');
    const body: Record<string, unknown> = {};
    const vis = getStringFlag(flags, 'visibility');
    if (vis) body.visibility = vis;
    if (flags['rotate-link']) body.rotateLink = true;
    if (flags.enable) body.enabled = true;
    if (flags.disable) body.enabled = false;
    const res = await siteApiFetch<{
      site: {
        slug: string;
        visibility: string;
        enabled: boolean;
        aclVersion: number;
        url: string;
        shareUrl: string | null;
        securityWarnings?: SiteSecurityWarning[];
      };
    }>(
      serverUrl,
      `/api/sites/${encodeURIComponent(slug)}`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      token,
    );
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Updated ${res.site.slug}: visibility=${res.site.visibility}, enabled=${res.site.enabled}, aclVersion=${res.site.aclVersion}`);
    console.log(`URL: ${res.site.shareUrl ?? res.site.url}`);
    printSecurityWarnings(res.site.securityWarnings);
    return;
  }

  if (sub === 'db') {
    const dbSub = rest[0];
    const slug = getStringFlag(flags, 'slug') || rest[1];
    if (!dbSub || !slug) {
      throw new Error('Usage: bub site db <tables|query|exec|snapshot> --slug <slug> [--sql "<sql>" | --file <path>]');
    }
    if (dbSub === 'tables') {
      const res = await siteApiFetch<{
        tables: Array<{ name: string; rowCount: number; columns: Array<{ name: string; type: string }> }>;
        dbSizeBytes: number;
      }>(serverUrl, `/api/sites/${encodeURIComponent(slug)}/db/tables`, { method: 'GET' }, token);
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (!res.tables.length) {
        console.log('No SQLite tables yet.');
        return;
      }
      console.log(
        formatTable(
          ['TABLE', 'ROWS', 'COLUMNS'],
          res.tables.map((t) => [
            t.name,
            String(t.rowCount),
            t.columns.map((c) => `${c.name}:${c.type}`).join(', '),
          ]),
        ),
      );
      return;
    }
    if (dbSub === 'query' || dbSub === 'exec') {
      const fileFlag = getStringFlag(flags, 'file');
      const sql = fileFlag ? fs.readFileSync(path.resolve(fileFlag), 'utf8') : getStringFlag(flags, 'sql');
      if (!sql) throw new Error(`Provide --sql "<statement>" or --file <path> for "bub site db ${dbSub}"`);
      const res = await siteApiFetch<{
        columns: string[];
        rows: Record<string, unknown>[];
        changes: number;
        durationMs: number;
      }>(
        serverUrl,
        `/api/sites/${encodeURIComponent(slug)}/db/sql`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sql }) },
        token,
      );
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.columns.length > 0) {
        console.log(
          formatTable(
            res.columns,
            res.rows.map((r) => res.columns.map((c) => String(r[c] ?? ''))),
          ),
        );
      }
      console.log(`OK (${res.rows.length} rows, ${res.changes} changes, ${res.durationMs}ms)`);
      return;
    }
    if (dbSub === 'snapshot') {
      const res = await siteApiFetch<{ snapshotKey: string; sizeBytes: number }>(
        serverUrl,
        `/api/sites/${encodeURIComponent(slug)}/db/snapshot`,
        { method: 'POST' },
        token,
      );
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`Snapshot saved: ${res.snapshotKey} (${res.sizeBytes} bytes)`);
      return;
    }
    throw new Error(`Unknown "bub site db" subcommand "${dbSub}"`);
  }

  if (sub === 'rollback') {
    const slug = getStringFlag(flags, 'slug') || rest[0];
    const verRaw = getStringFlag(flags, 'version') || rest[1];
    const version = Number(verRaw);
    if (!slug || !Number.isInteger(version) || version <= 0) {
      throw new Error('Usage: bub site rollback --slug <slug> --version <N>');
    }
    const res = await siteApiFetch<{ site: { slug: string; activeVersion: number; url: string } }>(
      serverUrl,
      `/api/sites/${encodeURIComponent(slug)}/rollback`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version }) },
      token,
    );
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Rolled back ${res.site.slug} to v${res.site.activeVersion} (${res.site.url})`);
    return;
  }

  if (sub === 'delete') {
    const slug = getStringFlag(flags, 'slug') || rest[0];
    if (!slug) throw new Error('Usage: bub site delete --slug <slug>');
    const res = await siteApiFetch<{ ok: true; slug: string }>(
      serverUrl,
      `/api/sites/${encodeURIComponent(slug)}`,
      { method: 'DELETE' },
      token,
    );
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`Deleted site "${res.slug}"`);
    return;
  }

  throw new Error(`Unknown "bub site" subcommand "${sub}".\n${printSiteUsage()}`);
}
