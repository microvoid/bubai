import type { Logger as LarkSdkLogger } from '@larksuiteoapi/node-sdk';
import { Injectable, type Logger } from '@nestjs/common';

@Injectable()
export class FeishuWsLogPolicy {
  static formatSdkArgs(args: unknown[], knownSecrets: readonly string[]): string {
    return FeishuWsLogPolicy.redactSecrets(
      args
        .map((a) => {
          if (typeof a === 'string') return a;
          if (a instanceof Error) return a.message;
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })
        .join(' '),
      knownSecrets,
    );
  }

  static redactSecrets(input: string, knownSecrets: readonly string[]): string {
    let text = input;
    for (const secret of knownSecrets) {
      if (secret) text = text.split(secret).join('[REDACTED]');
    }
    text = text
      .replace(
        /(app_?secret|tenant_access_token|app_access_token|access_token|verification_?token|encrypt_?key|signing_?secret)(["']?\s*[:=]\s*["']?)([^"'\s&,}\]]+)/gi,
        '$1$2[REDACTED]',
      )
      .replace(/\b(ticket|token)=([^&\s"']+)/gi, '$1=[REDACTED]')
      .replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi, '$1[REDACTED]');
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  }

  static createSdkLogger(params: {
    installationId: string;
    secrets: readonly string[];
    logger: Logger;
    onSdkErrorText: (text: string) => void;
  }): LarkSdkLogger {
    const prefix = `[FeishuWS:${params.installationId.slice(0, 8)}]`;
    const format = (args: unknown[]): string =>
      FeishuWsLogPolicy.formatSdkArgs(args, params.secrets);
    return {
      error: (...msg: unknown[]) => {
        const text = format(msg);
        params.logger.error(`${prefix} ${text}`);
        params.onSdkErrorText(text);
      },
      warn: (...msg: unknown[]) => params.logger.warn(`${prefix} ${format(msg)}`),
      info: (...msg: unknown[]) => params.logger.log(`${prefix} ${format(msg)}`),
      debug: (...msg: unknown[]) => params.logger.debug(`${prefix} ${format(msg)}`),
      trace: () => undefined,
    };
  }
}
