import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { ChannelRow } from '../events/domain-events.js';
import type { AuthenticatedRequest } from './current-user.decorator.js';

export const ResolvedChannel = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): ChannelRow | null => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return (req.bubai?.resolvedChannel as ChannelRow | null | undefined) ?? null;
  },
);
