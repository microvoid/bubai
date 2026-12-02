import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../../common/decorators/current-user.decorator.js';
import { WorkspaceAccessPolicy } from '../workspace-access.policy.js';

@Injectable()
export class WorkspaceAccessGuard implements CanActivate {
  constructor(private readonly workspaceAccess: WorkspaceAccessPolicy) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const userId = req.bubai?.authUserId || queryUserId || 'u-owner';
    const orgId = req.bubai?.authOrgId ?? null;
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, orgId))) {
      throw new ForbiddenException('Forbidden');
    }
    return true;
  }
}
