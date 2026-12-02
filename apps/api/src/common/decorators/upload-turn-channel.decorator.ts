import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthenticatedRequest } from './current-user.decorator.js';

export const UploadTurnChannel = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | null => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return req.bubai?.uploadTurnChannelId ?? null;
  },
);
