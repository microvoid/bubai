import { createHash } from 'node:crypto';
import type { WorkshopRuntimeConnectionStatus } from '@bubx/bot-adapters/workshop';
import type { ChatPrismaClient } from '@bubai/db';
import {
  Domain, EventDispatcher, LoggerLevel, WSClient,
  type Logger as LarkSdkLogger, type WSConnectionStatus,
} from '@larksuiteoapi/node-sdk';
import {
  Inject, Injectable, Logger, NotFoundException, Optional,
  type OnModuleDestroy, type OnModuleInit,
} from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { ImBridgeInstallationContext } from './im-bridge-adapter.interface.js';
import { ImBridgeDispatcherService } from './im-bridge-dispatcher.service.js';
import { SecretVaultService } from './secret-vault.service.js';

const FEISHU_BRIDGE_PLUGIN_ID = 'bub.feishu-bridge';
const WS_CHECK_NAME = 'Feishu WebSocket Long Connection';

export const FEISHU_WS_CLIENT_FACTORY = Symbol('FEISHU_WS_CLIENT_FACTORY');

export interface FeishuWsClientHandle {
  start(params: { eventDispatcher: EventDispatcher }): Promise<void> | void;
  close(params?: { force?: boolean }): Promise<void> | void;
  getConnectionStatus?: () => WSConnectionStatus;
}

export interface FeishuWsClientFactoryParams {
  installationId: string; appId: string; appSecret: string;
  domain: 'feishu' | 'lark'; sdkDomain: Domain;
  loggerLevel: LoggerLevel; logger: LarkSdkLogger; autoReconnect: boolean;
  onReady: () => void; onError: (err: Error) => void;
  onReconnecting: () => void; onReconnected: () => void;
}

export type FeishuWsClientFactory = (params: FeishuWsClientFactoryParams) => FeishuWsClientHandle;

export interface FeishuWsTestResult {
  ok: boolean;
  checks: Array<{ name: string; status: 'pass' | 'fail'; detail: string }>;
  runtimeConnection: WorkshopRuntimeConnectionStatus | null;
}

type InstallationRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['workshopInstallation']['findUnique']>>
>;

interface FeishuWsSession {
  installationId: string; generation: number; fingerprint: string;
  installation: ImBridgeInstallationContext; client: FeishuWsClientHandle | null;
  status: WorkshopRuntimeConnectionStatus; secretsToRedact: string[];
  settleWaiters: Set<() => void>;
}

@Injectable()
export class FeishuWsManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FeishuWsManagerService.name);
  private readonly sessions = new Map<string, FeishuWsSession>();
  private readonly generations = new Map<string, number>();
  private clientFactory: FeishuWsClientFactory;
  private hasCustomClientFactory: boolean;
  private connectWaitTimeoutMs = 5000;
  private destroyed = false;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly vault: SecretVaultService,
    private readonly feishuAdapter: FeishuBridgeAdapter,
    private readonly imBridge: ImBridgeDispatcherService,
    @Optional() @Inject(FEISHU_WS_CLIENT_FACTORY) clientFactory?: FeishuWsClientFactory,
  ) {
    this.hasCustomClientFactory = Boolean(clientFactory);
    this.clientFactory =
      clientFactory ??
      ((p) =>
        new WSClient({
          appId: p.appId, appSecret: p.appSecret, domain: p.sdkDomain,
          loggerLevel: p.loggerLevel, logger: p.logger, autoReconnect: p.autoReconnect,
          onReady: p.onReady, onError: p.onError,
          onReconnecting: p.onReconnecting, onReconnected: p.onReconnected,
        }));
  }

  setClientFactoryForTest(factory: FeishuWsClientFactory): void {
    this.clientFactory = factory;
    this.hasCustomClientFactory = true;
  }

  setConnectWaitTimeoutForTest(timeoutMs: number): void {
    this.connectWaitTimeoutMs = Math.max(0, timeoutMs);
  }

  async onModuleInit(): Promise<void> {
    if (this.destroyed || this.config.nodeEnv === 'test' || this.config.feishuWsDisabled) return;
    const rows = await this.prisma.workshopInstallation.findMany({
      where: { pluginId: FEISHU_BRIDGE_PLUGIN_ID, enabled: true },
    });
    await Promise.allSettled(
      rows.map(async (row) => {
        const cfg = FeishuProtocol.parseConfig(row.configJson);
        if (FeishuProtocol.resolveConnectionMode(cfg, row.transportMode) === 'long_connection') {
          await this.syncInstallationRow(row);
        }
      }),
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.destroyed = true;
    await Promise.allSettled([...this.sessions.keys()].map((id) => this.stopInstallation(id)));
    this.sessions.clear();
  }

  getConnectionStatus(installationId: string): WorkshopRuntimeConnectionStatus | null {
    const entry = this.sessions.get(installationId);
    return entry ? { ...entry.status } : null;
  }

  async syncInstallation(
    installationId: string,
    options?: { forceReconnect?: boolean },
  ): Promise<WorkshopRuntimeConnectionStatus | null> {
    if (this.destroyed) return null;
    const row = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!row) {
      await this.stopInstallation(installationId);
      return null;
    }
    return this.syncInstallationRow(row, options);
  }

  async stopInstallation(installationId: string): Promise<void> {
    this.bumpGeneration(installationId);
    const existing = this.sessions.get(installationId);
    if (!existing) return;
    this.sessions.delete(installationId);
    this.notifyWaiters(existing);
    if (existing.client) await this.closeClientQuietly(installationId, existing.client);
  }

  async testAndReconnect(
    installationId: string,
    options?: { waitTimeoutMs?: number },
  ): Promise<FeishuWsTestResult> {
    const installation = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!installation) throw new NotFoundException('Workshop installation not found');

    const authCheck = await this.feishuAdapter.testConnection(installation);
    const checks: FeishuWsTestResult['checks'] = [
      { name: authCheck.checkName, status: authCheck.ok ? 'pass' : 'fail', detail: authCheck.detail },
    ];
    const permWarnings = this.feishuAdapter.getPermissionWarnings?.(installation) ?? [];
    if (permWarnings.length > 0) {
      checks.push({
        name: 'Feishu Permission Diagnostics',
        status: 'fail',
        detail: permWarnings.map((w) => w.message).join('; '),
      });
    }
    const finish = (wsOk: boolean, detail: string, runtimeConnection = this.getConnectionStatus(installationId)) => {
      checks.push({ name: WS_CHECK_NAME, status: wsOk ? 'pass' : 'fail', detail });
      return { ok: authCheck.ok && wsOk, checks, runtimeConnection };
    };

    if (!authCheck.ok) {
      await this.stopInstallation(installationId);
      return finish(false, 'Skipped WebSocket reconnect because Open API credentials failed');
    }
    if (!installation.enabled) return finish(false, 'Installation is disabled; enable it to start WebSocket long connection');
    if (this.config.feishuWsDisabled) return finish(false, 'Feishu WebSocket long connection is disabled by server configuration');
    if (this.isConnectionBlocked()) return finish(false, 'Feishu WebSocket connection is skipped in test environment without a mock clientFactory');

    await this.syncInstallationRow(installation, { forceReconnect: true });
    const generation = this.generations.get(installationId) ?? 0;
    const status = await this.waitForHandshake(
      installationId,
      generation,
      options?.waitTimeoutMs ?? this.connectWaitTimeoutMs,
    );
    const wsOk = status?.state === 'connected';
    const detail = wsOk
      ? 'Feishu WebSocket long connection active'
      : status?.state === 'error'
        ? status.lastError || 'Feishu WebSocket connection failed'
        : status?.lastError || 'Feishu WebSocket handshake timed out (still connecting)';
    return finish(wsOk, detail, status);
  }

  private isConnectionBlocked(): boolean {
    return this.config.feishuWsDisabled || (this.config.nodeEnv === 'test' && !this.hasCustomClientFactory);
  }

  private async syncInstallationRow(
    row: InstallationRow,
    options?: { forceReconnect?: boolean },
  ): Promise<WorkshopRuntimeConnectionStatus | null> {
    if (this.destroyed) return null;
    const cfg = FeishuProtocol.parseConfig(row.configJson);
    if (
      row.pluginId !== FEISHU_BRIDGE_PLUGIN_ID ||
      !row.enabled ||
      FeishuProtocol.resolveConnectionMode(cfg, row.transportMode) !== 'long_connection'
    ) {
      await this.stopInstallation(row.id);
      return null;
    }
    if (this.isConnectionBlocked()) return this.getConnectionStatus(row.id);

    const priorGen = this.generations.get(row.id) ?? 0;
    const appId = cfg.appId?.trim() || '';
    const appSecret = (await this.vault.getSecret(row.id, 'appSecret'))?.trim() || '';
    if (this.destroyed || (this.generations.get(row.id) ?? 0) !== priorGen) {
      return this.getConnectionStatus(row.id);
    }

    const domain: 'feishu' | 'lark' = cfg.domain === 'lark' ? 'lark' : 'feishu';
    const ctx: ImBridgeInstallationContext = {
      id: row.id, organizationId: row.organizationId, pluginId: row.pluginId,
      botId: row.botId, configJson: row.configJson, createdBy: row.createdBy,
    };

    if (!appId || !appSecret) {
      const generation = this.bumpGeneration(row.id);
      const prev = this.sessions.get(row.id);
      if (prev?.client) await this.closeClientQuietly(row.id, prev.client);
      if (!this.isCurrentGeneration(row.id, generation)) return this.getConnectionStatus(row.id);
      const errEntry = this.makeSession(row.id, generation, '', ctx, prev?.status.lastEventAt ?? null, 'error', 'Missing Feishu App ID or App Secret', []);
      this.sessions.set(row.id, errEntry);
      if (prev) this.notifyWaiters(prev);
      return { ...errEntry.status };
    }

    const fingerprint = `${domain}:${appId}:${createHash('sha256').update(appSecret, 'utf8').digest('hex')}`;
    const current = this.sessions.get(row.id);
    if (
      !options?.forceReconnect &&
      current?.client &&
      current.fingerprint === fingerprint &&
      current.status.state !== 'error' &&
      current.status.state !== 'disconnected'
    ) {
      current.installation = ctx;
      return { ...current.status };
    }

    const generation = this.bumpGeneration(row.id);
    if (current?.client) {
      await this.closeClientQuietly(row.id, current.client);
      this.notifyWaiters(current);
    }
    if (!this.isCurrentGeneration(row.id, generation)) return this.getConnectionStatus(row.id);

    const secrets = [appSecret];
    const entry = this.makeSession(row.id, generation, fingerprint, ctx, current?.status.lastEventAt ?? null, 'connecting', null, secrets);
    const sdkLogger = this.createSdkLogger(row.id, generation, secrets);
    const eventDispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.info, logger: sdkLogger }).register({
      'im.message.receive_v1': (data) => {
        this.handleInboundMessageEvent(row.id, generation, data as unknown as Record<string, unknown>);
      },
    });
    const client = this.clientFactory({
      installationId: row.id, appId, appSecret, domain,
      sdkDomain: domain === 'lark' ? Domain.Lark : Domain.Feishu,
      loggerLevel: LoggerLevel.info, logger: sdkLogger, autoReconnect: true,
      onReady: () => this.onConnected(row.id, generation),
      onError: (err) => this.onError(row.id, generation, err),
      onReconnecting: () => this.onReconnecting(row.id, generation),
      onReconnected: () => this.onConnected(row.id, generation),
    });
    entry.client = client;
    this.sessions.set(row.id, entry);

    try {
      await client.start({ eventDispatcher });
    } catch (err) {
      const msg = this.redactSecrets(err instanceof Error ? err.message : String(err), secrets);
      if (this.isCurrentGeneration(row.id, generation)) {
        entry.status.state = 'error';
        entry.status.lastError = msg;
        entry.client = null;
        this.notifyWaiters(entry);
      }
      await this.closeClientQuietly(row.id, client);
      return this.getConnectionStatus(row.id);
    }

    if (!this.isCurrentGeneration(row.id, generation)) await this.closeClientQuietly(row.id, client);
    return this.getConnectionStatus(row.id);
  }

  private makeSession(
    installationId: string, generation: number, fingerprint: string,
    installation: ImBridgeInstallationContext, lastEventAt: string | null,
    state: WorkshopRuntimeConnectionStatus['state'], lastError: string | null, secretsToRedact: string[],
  ): FeishuWsSession {
    return {
      installationId, generation, fingerprint, installation, client: null, secretsToRedact,
      settleWaiters: new Set(),
      status: { mode: 'long_connection', state, connectedAt: null, lastEventAt, lastError, reconnectCount: 0 },
    };
  }

  private onConnected(installationId: string, generation: number): void {
    const entry = this.getActiveSession(installationId, generation);
    if (!entry) return;
    entry.status.state = 'connected';
    entry.status.connectedAt = new Date().toISOString();
    entry.status.lastError = null;
    this.notifyWaiters(entry);
  }

  private onReconnecting(installationId: string, generation: number): void {
    const entry = this.getActiveSession(installationId, generation);
    if (!entry) return;
    entry.status.state = 'reconnecting';
    entry.status.reconnectCount = (entry.status.reconnectCount ?? 0) + 1;
  }

  private onError(installationId: string, generation: number, err: Error): void {
    const entry = this.getActiveSession(installationId, generation);
    if (!entry) return;
    const message = this.redactSecrets(err?.message || String(err), entry.secretsToRedact);
    entry.status.state = 'error';
    entry.status.lastError = message;
    this.logger.warn(`[FeishuWS:${installationId.slice(0, 8)}] Connection error: ${message}`);
    this.notifyWaiters(entry);
  }

  private handleInboundMessageEvent(installationId: string, generation: number, data: Record<string, unknown>): void {
    const entry = this.getActiveSession(installationId, generation);
    if (!entry) return;
    entry.status.lastEventAt = new Date().toISOString();
    void this.dispatchInboundAsync(entry, generation, data);
  }

  private async dispatchInboundAsync(entry: FeishuWsSession, generation: number, data: Record<string, unknown>): Promise<void> {
    try {
      const parsed = await this.feishuAdapter.parseMessageReceiveEvent(entry.installation, data);
      if (!this.isCurrentGeneration(entry.installationId, generation)) return;
      await this.imBridge.handleInboundEvent(entry.installation, parsed, 'feishu');
    } catch (err) {
      const msg = this.redactSecrets(err instanceof Error ? err.message : String(err), entry.secretsToRedact);
      this.logger.error(`[FeishuWS:${entry.installationId.slice(0, 8)}] Inbound message dispatch failed: ${msg}`);
    }
  }

  private createSdkLogger(installationId: string, generation: number, secrets: readonly string[]): LarkSdkLogger {
    const prefix = `[FeishuWS:${installationId.slice(0, 8)}]`;
    const format = (args: unknown[]): string =>
      this.redactSecrets(
        args.map((a) => {
          if (typeof a === 'string') return a;
          if (a instanceof Error) return a.message;
          try { return JSON.stringify(a); } catch { return String(a); }
        }).join(' '),
        secrets,
      );
    return {
      error: (...msg: unknown[]) => {
        const text = format(msg);
        this.logger.error(`${prefix} ${text}`);
        const entry = this.getActiveSession(installationId, generation);
        if (!entry) return;
        if (/invalid appid/i.test(text)) {
          entry.status.state = 'error';
          entry.status.lastError = text;
          this.notifyWaiters(entry);
        } else if (entry.status.state !== 'connected') {
          entry.status.lastError = text;
        }
      },
      warn: (...msg: unknown[]) => this.logger.warn(`${prefix} ${format(msg)}`),
      info: (...msg: unknown[]) => this.logger.log(`${prefix} ${format(msg)}`),
      debug: (...msg: unknown[]) => this.logger.debug(`${prefix} ${format(msg)}`),
      trace: () => undefined,
    };
  }

  private redactSecrets(input: string, knownSecrets: readonly string[]): string {
    let text = input;
    for (const secret of knownSecrets) {
      if (secret) text = text.split(secret).join('[REDACTED]');
    }
    text = text
      .replace(/(app_?secret|tenant_access_token|app_access_token|access_token|verification_?token|encrypt_?key|signing_?secret)(["']?\s*[:=]\s*["']?)([^"'\s&,}\]]+)/gi, '$1$2[REDACTED]')
      .replace(/\b(ticket|token)=([^&\s"']+)/gi, '$1=[REDACTED]')
      .replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi, '$1[REDACTED]');
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }

  private waitForHandshake(installationId: string, generation: number, timeoutMs: number): Promise<WorkshopRuntimeConnectionStatus | null> {
    const entry = this.getActiveSession(installationId, generation);
    if (!entry || entry.status.state === 'connected' || entry.status.state === 'error' || timeoutMs <= 0) {
      return Promise.resolve(this.getConnectionStatus(installationId));
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        entry.settleWaiters.delete(done);
        resolve(this.getConnectionStatus(installationId));
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      entry.settleWaiters.add(done);
    });
  }

  private notifyWaiters(entry: FeishuWsSession): void {
    for (const fn of [...entry.settleWaiters]) fn();
    entry.settleWaiters.clear();
  }

  private bumpGeneration(installationId: string): number {
    const next = (this.generations.get(installationId) ?? 0) + 1;
    this.generations.set(installationId, next);
    return next;
  }

  private isCurrentGeneration(installationId: string, generation: number): boolean {
    return !this.destroyed && this.generations.get(installationId) === generation;
  }

  private getActiveSession(installationId: string, generation: number): FeishuWsSession | null {
    if (!this.isCurrentGeneration(installationId, generation)) return null;
    const entry = this.sessions.get(installationId);
    return entry && entry.generation === generation ? entry : null;
  }

  private async closeClientQuietly(installationId: string, client: FeishuWsClientHandle): Promise<void> {
    try {
      await client.close({ force: true });
    } catch (err) {
      this.logger.warn(`[FeishuWS:${installationId.slice(0, 8)}] Error closing WSClient: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
