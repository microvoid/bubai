import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { parseTelemetryProjectId } from '@bubai/telemetry';
import { TelemetryConfigService } from '../../config/telemetry-config.service.js';
import {
  type TelemetryHttpRequest,
  timingSafeTokenEqual,
} from '../../http/http-utils.js';

export function extractSentryKeyFromAuthHeader(headerValue: string | undefined): string | undefined {
  if (!headerValue || typeof headerValue !== 'string') {
    return undefined;
  }
  const match = /\bsentry_key\s*=\s*([^,\s]+)/i.exec(headerValue);
  if (!match?.[1]) return undefined;
  return match[1].trim().replace(/^["']|["']$/g, '');
}

@Injectable()
export class SentryAuthGuard implements CanActivate {
  constructor(private readonly config: TelemetryConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<TelemetryHttpRequest>();
    const rawProjectId = req.params?.projectId;
    const projectId = parseTelemetryProjectId(
      Array.isArray(rawProjectId) ? rawProjectId[0] : rawProjectId,
    );

    if (!projectId) {
      throw new UnauthorizedException('Invalid Sentry projectId');
    }

    const expectedKey = this.config.getSentryKey(projectId);
    if (!expectedKey) {
      throw new UnauthorizedException(`Sentry project ${projectId} is not configured`);
    }

    const authHeader =
      typeof req.headers['x-sentry-auth'] === 'string'
        ? req.headers['x-sentry-auth']
        : Array.isArray(req.headers['x-sentry-auth'])
          ? req.headers['x-sentry-auth'][0]
          : undefined;
    const queryKey =
      typeof req.query?.sentry_key === 'string'
        ? req.query.sentry_key.trim()
        : Array.isArray(req.query?.sentry_key) && typeof req.query.sentry_key[0] === 'string'
          ? req.query.sentry_key[0].trim()
          : undefined;

    const providedKey = extractSentryKeyFromAuthHeader(authHeader) ?? queryKey;

    if (!timingSafeTokenEqual(providedKey, expectedKey)) {
      throw new UnauthorizedException('Invalid Sentry DSN key');
    }

    req.telemetryProjectId = projectId;
    return true;
  }
}
