import {
  CanActivate,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';

@Injectable()
export class SoloScopeGuard implements CanActivate {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userId = req.bubai?.authUserId;
    const organizationId = req.bubai?.authOrgId;
    if (!userId) throw new UnauthorizedException('Sign in to use Solo');
    if (!organizationId) throw new ConflictException('Select a community to use Solo');
    const member = await this.prisma.member.findFirst({
      where: { userId, organizationId },
      select: { id: true },
    });
    if (!member) throw new ForbiddenException('Community membership required');
    req.bubai!.soloScope = { userId, organizationId };
    return true;
  }
}
