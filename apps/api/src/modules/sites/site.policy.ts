import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { Injectable } from '@nestjs/common';
import {
  normalizeSiteDbPolicy,
  normalizeSiteVisibility,
  resolveSiteTableRule,
  type SiteDbPolicy,
  type SiteTableOperation,
  type SiteVisibility,
  type SiteVisitorRole,
} from '@bubx/bot-adapters/workshop';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import { SiteRlsPolicy } from './site-rls.policy.js';

export const MAX_SITE_FILES = 500;
export const MAX_SITE_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_SITE_DB_DEFAULT_BYTES = 50 * 1024 * 1024;
export const MAX_SITE_ROW_PAYLOAD_BYTES = 256 * 1024;
export const SITE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
export const SAFE_SQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const RESERVED_SITE_SLUGS = new Set([
  '_bub',
  'api',
  'auth',
  'admin',
  'assets',
  'health',
  'healthz',
  'login',
  'logout',
  'metrics',
  'robots.txt',
  'favicon.ico',
  'static',
  'site',
  'sites',
  'ws',
  '__site',
  '__static',
]);

const BLOCKED_FILENAME_RE = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;
const BLOCKED_DIR_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg', 'node_modules']);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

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

export interface SiteSqlResult {
  columns: string[];
  rows: Record<string, unknown>[];
  changes: number;
  lastInsertRowid: number | string | null;
  durationMs: number;
  rowCount: number;
  truncated: boolean;
}

export interface SiteManifestFileEntry {
  objectKey: string;
  storedName: string;
  mimeType: string;
  size: number;
  sha256: string;
}

export interface SiteDeploymentManifest {
  v: 1;
  entryFile: string;
  fileCount: number;
  totalBytes: number;
  files: Record<string, SiteManifestFileEntry>;
}

export interface ParsedSiteConfigJson {
  spaFallback?: boolean;
  dbPolicy?: SiteDbPolicy;
  visibility?: SiteVisibility;
  name?: string;
  description?: string;
}

@Injectable()
export class SitePolicy {
  static validateSlug(raw: string): { ok: true; slug: string } | { ok: false; error: string } {
    const slug = raw.trim().toLowerCase();
    if (!SITE_SLUG_RE.test(slug)) {
      return {
        ok: false,
        error: 'Slug must be 2-48 lowercase letters, digits, or hyphens (starting with a letter or digit)',
      };
    }
    if (slug.endsWith('-') || slug.includes('--')) {
      return { ok: false, error: 'Slug cannot end with a hyphen or contain consecutive hyphens' };
    }
    if (RESERVED_SITE_SLUGS.has(slug)) {
      return { ok: false, error: `Slug "${slug}" is reserved` };
    }
    return { ok: true, slug };
  }

  static normalizeRelativePath(raw: string): { ok: true; relPath: string } | { ok: false; error: string } {
    if (!raw || raw.includes('\0')) return { ok: false, error: 'Invalid file path' };
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) return { ok: false, error: 'Empty file path' };
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0) return { ok: false, error: 'Empty file path' };
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        return { ok: false, error: `Path traversal segment "${seg}" is forbidden` };
      }
      if (BLOCKED_DIR_SEGMENTS.has(seg.toLowerCase())) {
        return { ok: false, error: `Blocked path segment "${seg}"` };
      }
    }
    const base = segments[segments.length - 1]!;
    if (BLOCKED_FILENAME_RE.test(base)) {
      return { ok: false, error: `Sensitive file "${base}" cannot be published` };
    }
    return { ok: true, relPath: segments.join('/') };
  }

  static detectMimeType(relPath: string, fallback?: string): string {
    const ext = path.extname(relPath).toLowerCase();
    if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext]!;
    if (fallback && fallback !== 'application/octet-stream') return fallback;
    return 'application/octet-stream';
  }

  static isSafeSqlIdentifier(ident: string): boolean {
    return SAFE_SQL_IDENT_RE.test(ident) && !ident.toLowerCase().startsWith('sqlite_');
  }

  static quoteSqlIdent(ident: string): string {
    if (!SitePolicy.isSafeSqlIdentifier(ident)) {
      throw new Error(`Invalid SQL identifier: ${ident}`);
    }
    return `"${ident}"`;
  }

  static stripSqlLeadingComments(sql: string): string {
    let rest = sql.trim();
    while (rest.length > 0) {
      if (rest.startsWith('--')) {
        const nl = rest.indexOf('\n');
        rest = nl === -1 ? '' : rest.slice(nl + 1).trim();
        continue;
      }
      if (rest.startsWith('/*')) {
        const end = rest.indexOf('*/');
        if (end === -1) return '';
        rest = rest.slice(end + 2).trim();
        continue;
      }
      break;
    }
    return rest;
  }

  static isForbiddenHostSql(sql: string): string | null {
    // Strip single/double quoted strings and comments before scanning for forbidden statements.
    const cleaned = sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/'(?:''|[^'])*'/g, "''")
      .replace(/"(?:""|[^"])*"/g, '""');
    if (/\b(?:ATTACH|DETACH)\b/i.test(cleaned)) {
      return 'ATTACH/DETACH statements are forbidden in site SQLite databases';
    }
    if (/\bLOAD_EXTENSION\s*\(/i.test(cleaned)) {
      return 'load_extension() is forbidden in site SQLite databases';
    }
    if (/\bPRAGMA\s+writable_schema\b/i.test(cleaned)) {
      return 'PRAGMA writable_schema is forbidden';
    }
    return null;
  }

  static isSingleStatement(sql: string): boolean {
    const cleaned = sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/'(?:''|[^'])*'/g, "''")
      .replace(/"(?:""|[^"])*"/g, '""')
      .trim()
      .replace(/;+\s*$/, '');
    return Boolean(cleaned) && !cleaned.includes(';');
  }

  static isReadOnlySingleStatement(sql: string): boolean {
    const cleaned = sql
      .replace(/--[^\n]*/g, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/'(?:''|[^'])*'/g, "''")
      .replace(/"(?:""|[^"])*"/g, '""')
      .trim()
      .replace(/;+\s*$/, '');
    if (!cleaned || cleaned.includes(';')) return false;
    return /^(?:SELECT|WITH|EXPLAIN)\b/i.test(cleaned);
  }

  static isDestructiveSql(sql: string): boolean {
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

  static isTableOpAllowed(
    policy: SiteDbPolicy,
    table: string,
    op: SiteTableOperation,
    role: SiteVisitorRole = 'member',
  ): boolean {
    if (!SitePolicy.isSafeSqlIdentifier(table)) return false;
    const rule = resolveSiteTableRule(policy, table);
    return SiteRlsPolicy.checkAccessLevel(rule[op], role).allowed;
  }

  static parseSiteConfigJson(raw: string | undefined): ParsedSiteConfigJson {
    if (!raw?.trim()) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Invalid site.json: must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid site.json: root must be a JSON object');
    }
    const obj = parsed as Record<string, unknown>;
    const dbPolicyInput = obj.db ?? obj.dbPolicy;
    const result: ParsedSiteConfigJson = {};
    if (typeof obj.spaFallback === 'boolean') result.spaFallback = obj.spaFallback;
    if (dbPolicyInput && typeof dbPolicyInput === 'object') {
      result.dbPolicy = normalizeSiteDbPolicy(dbPolicyInput);
    }
    if (typeof obj.visibility === 'string') {
      result.visibility = normalizeSiteVisibility(obj.visibility);
    }
    if (typeof obj.name === 'string' && obj.name.trim()) {
      result.name = obj.name.trim().slice(0, 80);
    }
    if (typeof obj.description === 'string') {
      result.description = obj.description.trim().slice(0, 300);
    }
    return result;
  }

  static generateLinkToken(): { token: string; hash: string } {
    const token = randomBytes(24).toString('base64url');
    return { token, hash: SitePolicy.hashLinkToken(token) };
  }

  static hashLinkToken(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  static verifyLinkToken(candidate: string | undefined, expectedHash: string | null | undefined): boolean {
    if (!candidate || !expectedHash) return false;
    return safeTokenEquals(SitePolicy.hashLinkToken(candidate.trim()), expectedHash);
  }
}
