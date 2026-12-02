import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import { and, eq, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';

@Injectable()
export class SoloScopeGuard implements CanActivate {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userId = req.bubai?.authUserId;
    const organizationId = req.bubai?.authOrgId;
    if (!userId) throw new UnauthorizedException('Sign in to use Solo');
    if (!organizationId) throw new ConflictException('Select a community to use Solo');
    const [member] = await this.db
      .select({ id: authSchema.member.id })
      .from(authSchema.member)
      .where(
        and(
          eq(authSchema.member.userId, userId),
          eq(authSchema.member.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!member) throw new ForbiddenException('Community membership required');
    req.bubai!.soloScope = { userId, organizationId };
    return true;
  }
}
