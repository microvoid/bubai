import { Injectable, Optional } from '@nestjs/common';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import type { ImBridgeAdapter } from './im-bridge-adapter.interface.js';

@Injectable()
export class ImBridgeAdapterRegistry {
  private readonly byPluginId = new Map<string, ImBridgeAdapter>();
  private readonly byPlatform = new Map<string, ImBridgeAdapter>();

  constructor(@Optional() feishuAdapter?: FeishuBridgeAdapter) {
    if (feishuAdapter) {
      this.registerAdapter(feishuAdapter);
    }
  }

  registerAdapter(adapter: ImBridgeAdapter): void {
    this.byPluginId.set(adapter.pluginId, adapter);
    this.byPlatform.set(adapter.platform, adapter);
  }

  hasAdapter(pluginId: string): boolean {
    return this.byPluginId.has(pluginId);
  }

  getByPluginId(pluginId: string): ImBridgeAdapter | undefined {
    return this.byPluginId.get(pluginId);
  }

  getByPlatform(platform: string): ImBridgeAdapter | undefined {
    return this.byPlatform.get(platform);
  }
}
