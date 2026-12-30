import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { SiteDbPolicy, SiteVisibility } from '@bubx/bot-adapters/workshop';
import type { Request, Response } from 'express';
import multer from 'multer';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { CurrentSiteActor, SiteAccessGuard, type SiteActor } from './site-access.guard.js';
import { SiteDoSqliteService } from './site-do-sqlite.service.js';
import { SiteGatewayService } from './site-gateway.service.js';
import { SiteManagementService } from './site-management.service.js';
import { SitePublishService, type SiteUploadFileInput } from './site-publish.service.js';
import { MAX_SITE_FILES, MAX_SITE_TOTAL_BYTES, SitePolicy } from './site.policy.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';

interface DiskUploadFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  path?: string;
}

@ApiTags('Sites')
@ApiBearerAuth('bearerAuth')
@Public()
@Controller('api/sites')
export class SiteController {
  constructor(
    private readonly management: SiteManagementService,
    private readonly publisher: SitePublishService,
    private readonly sqlite: SiteSqliteService,
    private readonly sqliteQuery: SiteSqliteQueryService,
    private readonly doSqlite: SiteDoSqliteService,
    private readonly gateway: SiteGatewayService,
  ) {}

  @Get('authorize')
  @NoStore()
  @ApiOperation({ operationId: 'sites_authorize', summary: 'Exchange BubAI session for a short-lived isolated site ticket' })
  async authorizeSite(
    @Query('slug') slug: string | undefined,
    @Query('returnTo') returnTo: string | undefined,
    @Query('format') format: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    if (!slug?.trim()) {
      res.status(400).json({ ok: false, error: 'slug query parameter is required' });
      return;
    }
    await this.gateway.authorizeBrowserAccess(req, res, { slug, returnTo, format });
  }

  @Get()
  @NoStore()
  @UseGuards(SiteAccessGuard)
  @ApiOperation({ operationId: 'sites_list', summary: 'List published Bot sites in the active workspace' })
  listSites(@CurrentSiteActor() actor: SiteActor) {
    return this.management.listSites(actor);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(SiteAccessGuard)
  @ApiOperation({ operationId: 'sites_create', summary: 'Create a site container and optional initial SQLite schema' })
  createSite(
    @CurrentSiteActor() actor: SiteActor,
    @Body()
    body: {
      slug?: string;
      name?: string;
      description?: string;
      visibility?: SiteVisibility;
      spaFallback?: boolean;
      dbPolicy?: SiteDbPolicy;
      schemaSql?: string;
    },
  ) {
    if (!body?.slug?.trim()) throw new BadRequestException('slug is required');
    return this.management.createSite(actor, {
      slug: body.slug,
      name: body.name,
      description: body.description,
      visibility: body.visibility,
      spaFallback: body.spaFallback,
      dbPolicy: body.dbPolicy,
      schemaSql: body.schemaSql,
    });
  }

  @Post('publish')
  @HttpCode(HttpStatus.CREATED)
  @NoStore()
  @UseGuards(SiteAccessGuard)
  @UseInterceptors(
    FilesInterceptor('files', MAX_SITE_FILES, {
      storage: multer.diskStorage({
        destination: os.tmpdir(),
        filename: (_req, _file, cb) => cb(null, `bubai-site-${randomUUID()}`),
      }),
      defParamCharset: 'utf8',
      limits: { fileSize: MAX_SITE_TOTAL_BYTES, files: MAX_SITE_FILES },
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ operationId: 'sites_publish', summary: 'Publish or update a multi-file Bot site version' })
  async publishSite(
    @CurrentSiteActor() actor: SiteActor,
    @UploadedFiles() rawFiles: DiskUploadFile[] | undefined,
    @Body() body: Record<string, string | undefined>,
  ) {
    const files = rawFiles ?? [];
    try {
      if (!body.slug?.trim()) throw new BadRequestException('slug is required');
      const inputs: SiteUploadFileInput[] = files.map((file) => ({
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
        buffer: file.buffer,
        path: file.path,
      }));
      return await this.publisher.publishSite(actor, {
        slug: body.slug,
        name: body.name,
        description: body.description,
        visibility: body.visibility,
        spaFallback: body.spaFallback === 'true' ? true : body.spaFallback === 'false' ? false : undefined,
        configJson: body.configJson,
        schemaSql: body.schemaSql,
        note: body.note,
        pathsJson: body.pathsJson,
        files: inputs,
      });
    } finally {
      await Promise.all(files.map((f) => (f.path ? fsp.rm(f.path, { force: true }).catch(() => {}) : Promise.resolve())));
    }
  }

  @Get(':siteId')
  @NoStore()
  @UseGuards(SiteAccessGuard)
  async getSite(@CurrentSiteActor() actor: SiteActor, @Param('siteId') siteId: string) {
    const row = await this.management.requireSiteForActor(actor, siteId);
    return { site: this.management.formatSite(row) };
  }

  @Patch(':siteId')
  @UseGuards(SiteAccessGuard)
  updateSite(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Body()
    body: {
      name?: string;
      description?: string;
      visibility?: SiteVisibility;
      enabled?: boolean;
      spaFallback?: boolean;
      dbPolicy?: SiteDbPolicy;
      rotateLink?: boolean;
    },
  ) {
    return this.management.updateSite(actor, siteId, body ?? {});
  }

  @Delete(':siteId')
  @UseGuards(SiteAccessGuard)
  deleteSite(@CurrentSiteActor() actor: SiteActor, @Param('siteId') siteId: string) {
    return this.management.deleteSite(actor, siteId);
  }

  @Get(':siteId/deployments')
  @NoStore()
  @UseGuards(SiteAccessGuard)
  listDeployments(@CurrentSiteActor() actor: SiteActor, @Param('siteId') siteId: string) {
    return this.management.listDeployments(actor, siteId);
  }

  @Post(':siteId/rollback')
  @UseGuards(SiteAccessGuard)
  rollbackSite(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Body() body: { version?: number },
  ) {
    const version = Number(body?.version);
    if (!Number.isInteger(version) || version <= 0) {
      throw new BadRequestException('Positive integer version is required');
    }
    return this.management.rollbackSite(actor, siteId, version);
  }

  @Get(':siteId/db/tables')
  @NoStore()
  @UseGuards(SiteAccessGuard)
  async listTables(@CurrentSiteActor() actor: SiteActor, @Param('siteId') siteId: string) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const data = await this.sqlite.listTables(site.id, site.dbSnapshotKey);
    if (data.dbSizeBytes !== Number(site.dbSizeBytes)) {
      await this.management.recordDbStats(site.id, data.dbSizeBytes);
    }
    return { siteId: site.id, slug: site.slug, ...data };
  }

  @Get(':siteId/db/tables/:table/rows')
  @NoStore()
  @UseGuards(SiteAccessGuard)
  async listTableRows(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Param('table') table: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('orderBy') orderBy?: string,
    @Query('order') order?: string,
    @Query('search') search?: string,
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    return this.sqlite.listRows(site.id, table, {
      snapshotKey: site.dbSnapshotKey,
      limit: limit ? Number(limit) : 50,
      offset: offset ? Number(offset) : 0,
      orderBy: orderBy || undefined,
      order: order === 'asc' ? 'asc' : 'desc',
      search: search || undefined,
    });
  }

  @Post(':siteId/db/tables/:table/rows')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(SiteAccessGuard)
  async insertTableRow(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Param('table') table: string,
    @Body() body: Record<string, unknown>,
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const inserted = await this.sqlite.insertRow(site.id, table, body ?? {}, {
      snapshotKey: site.dbSnapshotKey,
      maxDbSizeBytes: actor.pluginConfig.maxDbSizeMb * 1024 * 1024,
    });
    await this.management.recordDbStats(site.id, inserted.dbSizeBytes);
    return { ok: true, rowid: inserted.rowid, row: inserted.row, dbSizeBytes: inserted.dbSizeBytes };
  }

  @Patch(':siteId/db/tables/:table/rows/:rowid')
  @UseGuards(SiteAccessGuard)
  async updateTableRow(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Param('table') table: string,
    @Param('rowid') rowid: string,
    @Body() body: Record<string, unknown>,
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const updated = await this.sqlite.updateRow(site.id, table, rowid, body ?? {}, {
      snapshotKey: site.dbSnapshotKey,
      maxDbSizeBytes: actor.pluginConfig.maxDbSizeMb * 1024 * 1024,
    });
    await this.management.recordDbStats(site.id, updated.dbSizeBytes);
    return { ok: true, changes: updated.changes, dbSizeBytes: updated.dbSizeBytes };
  }

  @Delete(':siteId/db/tables/:table/rows/:rowid')
  @UseGuards(SiteAccessGuard)
  async deleteTableRow(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Param('table') table: string,
    @Param('rowid') rowid: string,
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const deleted = await this.sqlite.deleteRow(site.id, table, rowid, { snapshotKey: site.dbSnapshotKey });
    await this.management.recordDbStats(site.id, deleted.dbSizeBytes);
    return { ok: true, changes: deleted.changes, dbSizeBytes: deleted.dbSizeBytes };
  }

  @Post(':siteId/db/sql')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SiteAccessGuard)
  async runSql(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Body() body: { sql?: string; params?: unknown[] },
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const sql = String(body?.sql ?? '');
    const { result, dbSizeBytes } = await this.sqliteQuery.executeAdminSql(site.id, sql, {
      snapshotKey: site.dbSnapshotKey,
      params: Array.isArray(body?.params) ? body.params : undefined,
      maxDbSizeBytes: actor.pluginConfig.maxDbSizeMb * 1024 * 1024,
    });
    await this.management.recordDbStats(site.id, dbSizeBytes);
    return { ok: true, ...result, dbSizeBytes, destructive: SitePolicy.isDestructiveSql(sql) };
  }

  @Post(':siteId/db/snapshot')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SiteAccessGuard)
  async createSnapshot(@CurrentSiteActor() actor: SiteActor, @Param('siteId') siteId: string) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const snap = await this.sqliteQuery.createR2Snapshot(site.id, site.dbSnapshotKey);
    await this.management.recordDbStats(site.id, snap.sizeBytes, snap.snapshotKey);
    return { ok: true, ...snap };
  }

  @Get(':siteId/db/export')
  @NoStore()
  @UseGuards(SiteAccessGuard)
  async exportDatabase(
    @CurrentSiteActor() actor: SiteActor,
    @Param('siteId') siteId: string,
    @Query('format') format: string | undefined,
    @Query('table') table: string | undefined,
    @Res() res: Response,
  ) {
    const site = await this.management.requireSiteForActor(actor, siteId);
    const fmt = (format || 'sqlite').toLowerCase();
    if (fmt === 'csv' || fmt === 'json') {
      if (!table?.trim()) throw new BadRequestException('table query parameter is required for CSV/JSON export');
      const exported = await this.sqliteQuery.exportTable(site.id, table.trim(), fmt, site.dbSnapshotKey);
      res.setHeader('Content-Type', exported.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`);
      res.status(200).send(exported.body);
      return;
    }
    if (this.doSqlite.isEnabled()) {
      const { filePath } = await this.doSqlite.materializePortableSqliteFile(site.id);
      res.setHeader('Content-Type', 'application/vnd.sqlite3');
      res.setHeader('Content-Disposition', `attachment; filename="${site.slug}.sqlite"`);
      const stream = fs.createReadStream(filePath);
      const cleanup = () => void fsp.rm(filePath, { force: true }).catch(() => {});
      stream.once('close', cleanup);
      stream.once('error', cleanup);
      stream.pipe(res);
      return;
    }
    const dbPath = await this.sqlite.ensureHydrated(site.id, site.dbSnapshotKey);
    if (!fs.existsSync(dbPath)) {
      await this.sqlite.listTables(site.id, site.dbSnapshotKey);
    }
    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${site.slug}.sqlite"`);
    fs.createReadStream(dbPath).pipe(res);
  }
}
