import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthenticatedRequest, AuthRequestContext } from './current-user.decorator.js';

export const BotAuth = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthRequestContext['botAuth'] => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return req.bubai?.botAuth;
  },
);
