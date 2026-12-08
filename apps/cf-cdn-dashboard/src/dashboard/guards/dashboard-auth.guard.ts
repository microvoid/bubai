import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { constantTimeEqual } from '../../common/constant-time-equal.js';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class DashboardAuthGuard implements CanActivate {
  constructor(@Inject(AppConfigService) private readonly config: AppConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.dashboardToken;
    if (!expected) {
      throw new ServiceUnavailableException('DASHBOARD_TOKEN is not configured');
    }

    const req = context.switchToHttp().getRequest<Request>();
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieHeader = req.headers.cookie || '';
    const cookieMatch = cookieHeader.match(/(?:^|;\s*)cdn_dash_token=([^;]+)/);
    let cookieToken = '';
    if (cookieMatch?.[1]) {
      try {
        cookieToken = decodeURIComponent(cookieMatch[1]);
      } catch {
        cookieToken = '';
      }
    }

    if (constantTimeEqual(bearer, expected) || constantTimeEqual(cookieToken, expected)) {
      return true;
    }
    throw new UnauthorizedException('Dashboard token required');
  }
}
