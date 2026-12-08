import { createDecipheriv, createHash } from 'node:crypto';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';

export type FeishuConnectionMode = 'long_connection' | 'webhook';

export interface FeishuInstallationConfig {
  appId?: string;
  domain?: 'feishu' | 'lark';
  groupTrigger?: 'mention' | 'all';
  connectionMode?: FeishuConnectionMode;
  targetChannelId?: string;
}

@Injectable()
export class FeishuProtocol {
  static readonly FEISHU_HOST = 'https://open.feishu.cn';
  static readonly LARK_HOST = 'https://open.larksuite.com';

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
    if (!rawContent) return '';
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawContent) as Record<string, unknown>;
    } catch {
      return rawContent.trim();
    }

    let text = '';
    if (messageType === 'text' || typeof parsed.text === 'string') {
      text = typeof parsed.text === 'string' ? parsed.text : '';
    } else if (messageType === 'post') {
      const body =
        (parsed.zh_cn as Record<string, unknown> | undefined) ??
        (parsed.en_us as Record<string, unknown> | undefined) ??
        parsed;
      const title = typeof body?.title === 'string' ? body.title.trim() : '';
      const paragraphs = Array.isArray(body?.content) ? body.content : [];
      const lines: string[] = [];
      if (title) lines.push(title);
      for (const para of paragraphs) {
        if (!Array.isArray(para)) continue;
        const line = para
          .map((node) => {
            if (!node || typeof node !== 'object') return '';
            const rec = node as Record<string, unknown>;
            if (rec.tag === 'a' && typeof rec.href === 'string') {
              return typeof rec.text === 'string' ? `[${rec.text}](${rec.href})` : rec.href;
            }
            if (typeof rec.text === 'string') return rec.text;
            return '';
          })
          .join('')
          .trim();
        if (line) lines.push(line);
      }
      text = lines.join('\n');
    } else {
      text = `[Unsupported Feishu message type: ${messageType || 'unknown'}]`;
    }

    return text.replace(/@_user_\d+\s*/g, '').trim();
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
