import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
  UnauthorizedException,
} from '@nestjs/common';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { SiteRowsPage, SiteSqlResult, SiteTableSummary } from './site.policy.js';

const DO_REQUEST_TIMEOUT_MS = 15_000;

@Injectable()
export class SiteDoSqliteService {
  constructor(private readonly config: AppConfigService) {}

  isEnabled(): boolean {
    return Boolean(this.config.siteDbWorker);
  }

  async listTables(siteId: string): Promise<{ tables: SiteTableSummary[]; dbSizeBytes: number }> {
    return this.request(siteId, '/tables', { method: 'GET' });
  }

  async listRows(
    siteId: string,
    table: string,
    options: {
      limit?: number;
      offset?: number;
      orderBy?: string;
      order?: 'asc' | 'desc';
      search?: string;
      filters?: Record<string, string>;
    } = {},
  ): Promise<SiteRowsPage> {
    return this.request(siteId, '/rows/list', {
      method: 'POST',
      body: JSON.stringify({ table, ...options }),
    });
  }

  async insertRow(
    siteId: string,
    table: string,
    row: Record<string, unknown>,
    options: { maxDbSizeBytes?: number } = {},
  ): Promise<{ rowid: number | string; row: Record<string, unknown> | null; dbSizeBytes: number }> {
    return this.request(siteId, '/rows/insert', {
      method: 'POST',
      body: JSON.stringify({ table, row, maxDbSizeBytes: options.maxDbSizeBytes }),
    });
  }

  async updateRow(
    siteId: string,
    table: string,
    rowKey: string,
    patch: Record<string, unknown>,
    options: { maxDbSizeBytes?: number } = {},
  ): Promise<{ changes: number; dbSizeBytes: number }> {
    return this.request(siteId, '/rows/update', {
      method: 'POST',
      body: JSON.stringify({ table, rowKey, patch, maxDbSizeBytes: options.maxDbSizeBytes }),
    });
  }

  async deleteRow(
    siteId: string,
    table: string,
    rowKey: string,
  ): Promise<{ changes: number; dbSizeBytes: number }> {
    return this.request(siteId, '/rows/delete', {
      method: 'POST',
      body: JSON.stringify({ table, rowKey }),
    });
  }

  async executeSql(
    siteId: string,
    sql: string,
    options: { params?: unknown[]; readonly?: boolean; maxDbSizeBytes?: number } = {},
  ): Promise<{ result: SiteSqlResult; dbSizeBytes: number }> {
    return this.request(siteId, '/sql', {
      method: 'POST',
      body: JSON.stringify({
        sql,
        params: options.params,
        readonly: Boolean(options.readonly),
        maxDbSizeBytes: options.maxDbSizeBytes,
      }),
    });
  }

  async removeSiteDatabase(siteId: string): Promise<void> {
    await this.request(siteId, '', { method: 'DELETE' });
  }

  /**
   * Exports a site's Durable Object SQLite contents into a temporary portable
   * binary `.sqlite` file in `os.tmpdir()` (caller must remove `filePath` in `finally`).
   */
  async materializePortableSqliteFile(siteId: string): Promise<{ filePath: string; sizeBytes: number }> {
    const dump = await this.request<{ statements: string[]; dbSizeBytes: number }>(siteId, '/dump', {
      method: 'GET',
    });
    const filePath = path.join(os.tmpdir(), `bubai-site-do-export-${siteId}-${randomUUID()}.sqlite`);
    const db = new DatabaseSync(filePath, { allowExtension: false });
    try {
      db.exec('PRAGMA foreign_keys = OFF;');
      for (const stmt of dump.statements ?? []) {
        if (stmt.trim()) db.exec(stmt);
      }
      db.exec('PRAGMA foreign_keys = ON;');
    } catch (err) {
      db.close();
      await fsp.rm(filePath, { force: true }).catch(() => {});
      throw new BadGatewayException(
        err instanceof Error ? `Failed to materialize SQLite dump: ${err.message}` : 'Failed to materialize SQLite dump',
      );
    }
    db.close();
    const stat = await fsp.stat(filePath);
    return { filePath, sizeBytes: stat.size };
  }

  private async request<T>(siteId: string, subPath: string, init: RequestInit): Promise<T> {
    const cfg = this.config.siteDbWorker;
    if (!cfg) throw new BadGatewayException('Cloudflare Site DB Worker is not configured');
    if (!UUID_REGEX.test(siteId)) throw new BadRequestException('Invalid siteId');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DO_REQUEST_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { 'X-Site-Db-Secret': cfg.secret };
      if (init.body !== undefined) headers['Content-Type'] = 'application/json';
      const url = `${cfg.url}/v1/sites/${encodeURIComponent(siteId)}${subPath}`;
      const res = await fetch(url, { ...init, headers, signal: controller.signal });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!res.ok) {
        const msg =
          (parsed as { error?: string; message?: string } | null)?.error ||
          (parsed as { error?: string; message?: string } | null)?.message ||
          text ||
          `Site DB Worker HTTP ${res.status}`;
        if (res.status === 400) throw new BadRequestException(msg);
        if (res.status === 401) throw new UnauthorizedException(msg);
        if (res.status === 403) throw new ForbiddenException(msg);
        if (res.status === 404) throw new NotFoundException(msg);
        if (res.status === 413) throw new PayloadTooLargeException(msg);
        throw new BadGatewayException(msg);
      }
      return parsed as T;
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof UnauthorizedException ||
        err instanceof ForbiddenException ||
        err instanceof NotFoundException ||
        err instanceof PayloadTooLargeException ||
        err instanceof BadGatewayException
      ) {
        throw err;
      }
      throw new BadGatewayException(
        err instanceof Error ? `Site DB Worker unreachable: ${err.message}` : 'Site DB Worker unreachable',
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
