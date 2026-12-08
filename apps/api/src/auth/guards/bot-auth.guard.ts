import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { RequestContextService } from '../../logging/request-context.service.js';
import { AuthService } from '../auth.service.js';

@Injectable()
export class BotAuthGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    @Optional() private readonly requestContext?: RequestContextService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const queryToken = typeof req.query?.token === 'string' ? req.query.token : null;
    const botAuth = await this.authService.verifyBotRequest(req.headers, queryToken);
    if (!botAuth.ok) {
      throw new UnauthorizedException('Unauthorized');
    }
    req.bubai = req.bubai ?? {
      authUserId: null,
      authOrgId: null,
      authenticated: false,
    };
    req.bubai.botAuth = botAuth;
    if (botAuth.botUserId) {
      this.requestContext?.patch({ userId: botAuth.botUserId });
    }
    return true;
  }
}
