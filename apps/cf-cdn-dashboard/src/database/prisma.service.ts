import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service.js';
import { PrismaClient } from '../generated/prisma/client.js';
import {
  CloudflareD1HttpAdapterFactory,
  NodeSqliteAdapterFactory,
} from './sqlite-d1.adapter.js';

const BOOTSTRAP_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS probe_samples (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    target_host TEXT NOT NULL,
    region TEXT NOT NULL,
    city TEXT NOT NULL,
    isp TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    dns_ms INTEGER,
    tcp_ms INTEGER,
    tls_ms INTEGER,
    ttfb_ms INTEGER NOT NULL,
    total_ms INTEGER NOT NULL,
    cache_status TEXT,
    resolved_ip TEXT,
    checked_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_probe_checked_at ON probe_samples (checked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_probe_region ON probe_samples (region, checked_at)`,
  `CREATE TABLE IF NOT EXISTS tencent_cdn_hourly (
    hour_ts INTEGER PRIMARY KEY,
    domain TEXT NOT NULL,
    flux_bytes INTEGER NOT NULL,
    requests INTEGER NOT NULL,
    hit_flux_bytes INTEGER NOT NULL,
    bandwidth_bps INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tencent_cdn_domain_hour ON tencent_cdn_hourly (domain, hour_ts)`,
  `CREATE TABLE IF NOT EXISTS health_events (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_health_kind_created ON health_events (kind, created_at)`,
];

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  readonly client: PrismaClient;
  readonly backend: 'd1' | 'sqlite';
  private localDb?: DatabaseSync;

  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {
    const d1 = config.d1Config;
    if (d1) {
      this.backend = 'd1';
      this.client = new PrismaClient({
        adapter: new CloudflareD1HttpAdapterFactory(d1),
      });
    } else {
      this.backend = 'sqlite';
      const filePath = config.sqlitePath;
      if (filePath !== ':memory:') {
        fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
      }
      this.localDb = new DatabaseSync(filePath);
      this.localDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.client = new PrismaClient({
        adapter: new NodeSqliteAdapterFactory(this.localDb),
      });
    }
  }

  async onModuleInit(): Promise<void> {
    for (const sql of BOOTSTRAP_STATEMENTS) {
      await this.client.$executeRawUnsafe(sql);
    }
    this.logger.log(
      `Database ready (backend=${this.backend}${this.backend === 'sqlite' ? `, path=${this.config.sqlitePath}` : ''})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
