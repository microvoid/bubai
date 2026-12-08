import { createDecipheriv, createHash } from 'node:crypto';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import {
  FeishuContentParser,
  type FeishuExtractedPayload,
  type FeishuExtractOptions,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-content.policy.js';

export type { FeishuExtractedPayload, FeishuExtractOptions, FeishuMediaRef, FeishuMention };

export type FeishuConnectionMode = 'long_connection' | 'webhook';
export type FeishuThreadIsolation = 'auto' | 'channel';

export interface FeishuInstallationConfig {
  appId?: string;
  domain?: 'feishu' | 'lark';
  groupTrigger?: 'mention' | 'all';
  connectionMode?: FeishuConnectionMode;
  targetChannelId?: string;
  contextHistoryLimit?: number;
  threadIsolation?: FeishuThreadIsolation;
}

@Injectable()
export class FeishuProtocol {
  static readonly FEISHU_HOST = 'https://open.feishu.cn';
  static readonly LARK_HOST = 'https://open.larksuite.com';
  static readonly DEFAULT_CONTEXT_HISTORY_LIMIT = 15;
  static readonly MAX_CONTEXT_HISTORY_LIMIT = 30;

  static apiBase(domain?: string): string {
    return domain === 'lark' ? FeishuProtocol.LARK_HOST : FeishuProtocol.FEISHU_HOST;
  }

  static parseConfig(configJson: string): FeishuInstallationConfig {
    try {
      return JSON.parse(configJson) as FeishuInstallationConfig;
    } catch {
      return {};
    }
  }

  static resolveContextHistoryLimit(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
  ): number {
    const raw =
      config && typeof config === 'object'
        ? (config as Record<string, unknown>).contextHistoryLimit
        : undefined;
    if (raw === undefined || raw === null || raw === '') {
      return FeishuProtocol.DEFAULT_CONTEXT_HISTORY_LIMIT;
    }
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num)) return FeishuProtocol.DEFAULT_CONTEXT_HISTORY_LIMIT;
    return Math.max(0, Math.min(FeishuProtocol.MAX_CONTEXT_HISTORY_LIMIT, Math.floor(num)));
  }

  static resolveThreadIsolation(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
  ): FeishuThreadIsolation {
    const mode =
      config && typeof config === 'object'
        ? (config as Record<string, unknown>).threadIsolation
        : undefined;
    return mode === 'channel' ? 'channel' : 'auto';
  }

  static resolveConnectionMode(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
    transportMode?: string | null,
  ): FeishuConnectionMode {
    const mode = config && typeof config === 'object' ? config.connectionMode : undefined;
    if (mode === 'long_connection') return 'long_connection';
    if (mode === 'webhook') return 'webhook';
    if (transportMode === 'feishu_ws') return 'long_connection';
    return 'webhook';
  }

  static resolveTransportMode(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
    requestedTransportMode?: string | null,
    existingTransportMode?: string | null,
    hasConfigUpdate = true,
  ): 'feishu_ws' | 'webhook' {
    const explicitMode =
      hasConfigUpdate && config && typeof config === 'object' ? config.connectionMode : undefined;
    if (explicitMode === 'long_connection') return 'feishu_ws';
    if (explicitMode === 'webhook') return 'webhook';
    if (requestedTransportMode === 'feishu_ws') return 'feishu_ws';
    if (requestedTransportMode === 'webhook') return 'webhook';
    return FeishuProtocol.resolveConnectionMode(config, existingTransportMode) === 'long_connection'
      ? 'feishu_ws'
      : 'webhook';
  }

  static decryptPayload(encryptBase64: string, encryptKey: string): Record<string, unknown> {
    const key = createHash('sha256').update(encryptKey, 'utf8').digest();
    const raw = Buffer.from(encryptBase64, 'base64');
    if (raw.length <= 16) {
      throw new BadRequestException('Invalid encrypted Feishu payload');
    }
    const iv = raw.subarray(0, 16);
    const encrypted = raw.subarray(16);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as Record<string, unknown>;
  }

  static extractText(messageType: string | undefined, rawContent: string | undefined): string {
    return FeishuProtocol.extractMessagePayload(messageType, rawContent).text;
  }

  static extractMessagePayload(
    messageType: string | undefined,
    rawContent: string | undefined,
    options?: FeishuExtractOptions,
  ): FeishuExtractedPayload {
    return FeishuContentParser.extractMessagePayload(messageType, rawContent, options);
  }

  static isTerminalAgentPayload(payload: Record<string, unknown>): boolean {
    if (payload.senderRole !== 'agent') return false;
    const content = typeof payload.content === 'string' ? payload.content.trim() : '';
    if (!content) return false;
    const card = payload.card as { status?: string } | undefined;
    const status = card?.status;
    if (status === 'running' || status === 'waiting_approval') return false;
    if (payload.justCompleted === true) return true;
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'interrupted' ||
      status === 'timeout' ||
      status === 'dispatch_failed'
    ) {
      return true;
    }
    return !card;
  }

  static extractExternalMessageId(adapterMeta: unknown): string | undefined {
    const id = (adapterMeta as { bridge?: { externalMessageId?: unknown } } | null)?.bridge
      ?.externalMessageId;
    return typeof id === 'string' && id.trim() ? id.trim() : undefined;
  }

  static verifyWebhookTimestamp(
    headers?: Record<string, string | string[] | undefined>,
    maxSkewSeconds = 300,
  ): void {
    const raw = headers?.['x-lark-request-timestamp'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return;
    const ts = Number(value);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > maxSkewSeconds) {
      throw new UnauthorizedException('Stale or invalid Feishu webhook timestamp');
    }
  }

  static async parseFeishuApiResponse(res: Response): Promise<{
    ok: boolean;
    status: number;
    code?: number;
    msg?: string;
    data?: Record<string, unknown>;
  }> {
    const body = (await res.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: Record<string, unknown>;
    };
    const ok = res.ok && (body.code === 0 || body.code === undefined);
    return { ok, status: res.status, code: body.code, msg: body.msg, data: body.data };
  }
}
