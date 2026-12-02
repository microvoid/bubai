import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

export interface AuthRequestContext {
  authUserId: string | null;
  authOrgId: string | null;
  authenticated: boolean;
  uploadTurnChannelId?: string | null;
  resolvedChannel?: unknown;
  botAuth?: {
    ok: boolean;
    botUserId?: string;
    method?: 'bot-key' | 'bot-server-key' | 'static-token' | 'local-dev';
  };
  soloScope?: {
    userId: string;
    organizationId: string;
  };
}

export type AuthenticatedRequest = Request & {
  bubai?: AuthRequestContext;
};

export const CurrentUser = createParamDecorator(
  (options: { allowFallback?: boolean } | undefined, ctx: ExecutionContext): string | null => {
    const req = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    const authed = req.bubai?.authUserId ?? null;
    if (authed) return authed;
    if (options?.allowFallback === false) return null;
    const queryUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    return queryUserId || 'u-owner';
  },
);
