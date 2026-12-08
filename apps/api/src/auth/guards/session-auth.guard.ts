import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_TURN_UPLOAD_AUTH_KEY } from '../../common/decorators/allow-turn-upload-auth.decorator.js';
import { IS_BOT_ROUTE_KEY } from '../../common/decorators/bot-route.decorator.js';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator.js';
import { RequestContextService } from '../../logging/request-context.service.js';
import { AuthService } from '../auth.service.js';

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthService,
    @Optional() private readonly requestContext?: RequestContextService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const isBotRoute = this.reflector.getAllAndOverride<boolean>(IS_BOT_ROUTE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isBotRoute) {
      return true;
    }

    const allowTurnUpload = this.reflector.getAllAndOverride<boolean>(ALLOW_TURN_UPLOAD_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowTurnUpload && req.headers['x-bubai-turn']) {
      return true;
    }

    const identity = await this.authService.resolveRequestIdentity(req.headers);
    if (!identity) {
      throw new UnauthorizedException('Unauthorized');
    }

    req.bubai.authUserId = identity.authenticated ? identity.userId : null;
    req.bubai.authOrgId = identity.organizationId;
    req.bubai.authenticated = identity.authenticated;
    if (identity.authenticated || identity.organizationId) {
      this.requestContext?.patch({
        ...(identity.authenticated ? { userId: identity.userId } : {}),
        ...(identity.organizationId ? { orgId: identity.organizationId } : {}),
      });
    }
    return true;
  }
}
