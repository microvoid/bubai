import { BeforeApplicationShutdown, Inject, Injectable, Optional } from '@nestjs/common';
import { DATABASE_DRIVER, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';

export interface BotmuxHealthSnapshot {
  enabled: boolean;
  connected: boolean;
  authenticated: boolean;
  detail?: string;
}

export interface HealthRuntimeProvider {
  checkBotmuxHealth(): Promise<BotmuxHealthSnapshot>;
  getConnectedGatewayAgentCount(): number;
}

export const HEALTH_RUNTIME_PROVIDER = Symbol('HEALTH_RUNTIME_PROVIDER');

@Injectable()
export class HealthService implements BeforeApplicationShutdown {
  private runtimeProvider: HealthRuntimeProvider | null = null;
  private shuttingDown = false;

  constructor(
    private readonly config: AppConfigService,
    @Inject(DATABASE_DRIVER) private readonly dbDriver: string,
    @Inject(UPLOAD_STORAGE) private readonly uploadStorage: UploadStorage,
    @Optional() runtime?: HealthRuntimeProvider,
  ) {
    if (runtime) {
      this.runtimeProvider = runtime;
    }
  }

  registerRuntimeProvider(provider: HealthRuntimeProvider): void {
    this.runtimeProvider = provider;
  }

  beforeApplicationShutdown(): void {
    this.shuttingDown = true;
  }

  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getHealthz() {
    return { ok: true, db: this.dbDriver, storage: this.uploadStorage.driver };
  }

  async getHealth() {
    const botmuxStatus = await this.getBotmuxStatus();
    const connectedAgents = this.runtimeProvider?.getConnectedGatewayAgentCount() ?? 0;
    return {
      status: 'ok',
      botmux: {
        connected: botmuxStatus.connected,
        authenticated: botmuxStatus.authenticated,
        detail: botmuxStatus.detail,
      },
      adapters: {
        botmux: botmuxStatus,
        gateway: { connectedAgents },
      },
    };
  }

  async getInstance(authOnly: boolean) {
    const llmCfg = this.config.officialLlm;
    const authInfo = {
      name: this.config.instanceName,
      authRequired: this.config.authRequired,
      emailAndPasswordEnabled: this.config.emailPasswordEnabled,
      homeEnabled: this.config.homeEnabled,
      waitlistEnabled: this.config.waitlistEnabled,
      officialLlm: {
        enabled: llmCfg.enabled,
        provider: llmCfg.provider,
        defaultModel: llmCfg.defaultModel,
        displayName: llmCfg.displayName,
        baseUrl: llmCfg.gatewayBasePath,
        vision: llmCfg.vision,
      },
    };
    if (authOnly) return authInfo;
    const botmuxStatus = await this.getBotmuxStatus();
    return {
      ...authInfo,
      version: '0.1.0',
      publicUrl: this.config.publicUrl,
      botmux: {
        connected: botmuxStatus.connected,
        authenticated: botmuxStatus.authenticated,
        detail: botmuxStatus.detail,
      },
      capabilities: {
        terminalProxy: true,
        ws: true,
        botGateway: true,
        webhooks: true,
      },
    };
  }

  private async getBotmuxStatus(): Promise<BotmuxHealthSnapshot> {
    if (this.runtimeProvider) {
      return this.runtimeProvider.checkBotmuxHealth();
    }
    return {
      enabled: !this.config.botmuxDisabled,
      connected: false,
      authenticated: false,
      detail: this.config.botmuxDisabled ? 'disabled' : 'initializing',
    };
  }
}
