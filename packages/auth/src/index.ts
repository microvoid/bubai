import { apiKey } from '@better-auth/api-key';
import { expo } from '@better-auth/expo';
import { bot } from '@bubai/better-auth-bot';
import {
  botApiKeyConfig,
  botServerApiKeyConfig,
} from '@bubai/better-auth-bot/credentials';
import {
  llmGateway,
  type LlmGatewayOptions,
} from '@bubai/better-auth-llm-gateway';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { admin } from 'better-auth/plugins/admin';
import { bearer } from 'better-auth/plugins/bearer';
import { deviceAuthorization } from 'better-auth/plugins/device-authorization';
import { emailOTP, type EmailOTPOptions } from 'better-auth/plugins/email-otp';
import {
  organization,
  type DefaultOrganizationPlugin,
  type OrganizationEndpoints,
  type OrganizationOptions,
  type TeamEndpoints,
} from 'better-auth/plugins/organization';

export { botCredentials } from '@bubai/better-auth-bot/credentials';
export {
  buildBucketId,
  DEFAULT_STALE_RESERVATION_TTL_MS,
  estimateRequestTokens,
  isReservationStale,
  llmGateway,
  LlmGatewayHttpError,
  resolveReserveWindows,
  resolveWindowBounds,
  type LlmGatewayEndpointKind,
  type LlmGatewayHooks,
  type LlmGatewayModelListItem,
  type LlmGatewayModelsServerResponse,
  type LlmGatewayOptions,
  type LlmGatewayQuotaResponse,
  type LlmModelCapabilities,
  type LlmModelDefinition,
  type LlmPrincipal,
  type LlmProviderAdapter,
  type LlmQuotaMode,
  type PolicyResolver,
  type PolicyResolverContext,
  type PrincipalResolver,
  type PrincipalResolverContext,
  type QuotaStore,
  type QuotaViolation,
  type QuotaWindowAlign,
  type QuotaWindowRule,
  type ResolvedLlmQuotaPolicy,
  type TokenUsage,
  type TokenWeightFn,
  type WindowUsageSnapshot,
} from '@bubai/better-auth-llm-gateway';
export {
  DEFAULT_DEEPSEEK_BASE_URL,
  DEFAULT_DEEPSEEK_DISPLAY_NAME,
  DEFAULT_DEEPSEEK_LOGICAL_MODEL,
  DEFAULT_DEEPSEEK_UPSTREAM_MODEL,
  deepseekProvider,
  openaiCompatibleProvider,
  type DeepSeekProviderOptions,
  type OpenAiCompatibleProviderOptions,
} from '@bubai/better-auth-llm-gateway/providers';
export {
  createBetterAuthAdapterStore,
  createPostgresQuotaStore,
  LLM_GATEWAY_DDL,
  type PostgresQuotaDatabase,
  type PostgresQuotaStoreOptions,
} from '@bubai/better-auth-llm-gateway/stores';
export { AUTH_DDL } from './ddl.js';

type PrismaDatabase = Parameters<typeof prismaAdapter>[0];
type DefaultOptions = Record<never, never>;

type TeamOptions = OrganizationOptions & {
  teams: { enabled: true };
  dynamicAccessControl?: { enabled?: false };
};
type OrganizationPlugin = DefaultOrganizationPlugin<TeamOptions> & {
  endpoints: OrganizationEndpoints<TeamOptions> & TeamEndpoints<TeamOptions>;
};

export interface AuthOptions extends BetterAuthOptions {
  plugins: [
    ReturnType<typeof bearer>,
    ReturnType<typeof emailOTP>,
    ReturnType<typeof expo>,
    OrganizationPlugin,
    ReturnType<typeof admin<DefaultOptions>>,
    ReturnType<typeof bot>,
    ReturnType<typeof deviceAuthorization>,
    ReturnType<typeof apiKey>,
    ReturnType<typeof llmGateway>,
  ];
}

export type Auth = ReturnType<typeof betterAuth<AuthOptions>>;

export const OTP_TTL_SECONDS = 300;
export const ACCOUNT_LINK_TTL_SECONDS = 3600;

export interface CreateAuthOptions {
  prisma: PrismaDatabase;
  secret: string;
  baseURL?: string;
  trustedOrigins?: string[];
  emailAndPassword?: boolean;
  sendAccountLink?: (kind: 'verify' | 'reset', email: string, url: string) => Promise<void>;
  sendVerificationOTP?: EmailOTPOptions['sendVerificationOTP'];
  llmGateway?: LlmGatewayOptions;
}

/** Canonical display-name fallback when Better Auth `user.name` is empty (e.g. first-time Email OTP). */
export function resolveDisplayName(
  name?: string | null,
  email?: string | null,
  fallback = 'User',
): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const trimmedEmail = email?.trim();
  if (trimmedEmail) {
    const localPart = trimmedEmail.split('@')[0]?.trim();
    if (localPart) return localPart;
    return trimmedEmail;
  }
  return fallback;
}

/** Logs OTP codes to the console; replace with a real email sender in production. */
export const consoleVerificationOTP: EmailOTPOptions['sendVerificationOTP'] =
  async ({ email, otp, type }) => {
    console.info(`[bubai-auth][otp] type=${type} email=${email} otp=${otp}`);
  };

export function createAuth({
  prisma,
  secret,
  baseURL,
  trustedOrigins = [],
  emailAndPassword = process.env.NODE_ENV !== 'production',
  sendAccountLink,
  sendVerificationOTP = consoleVerificationOTP,
  llmGateway: llmGatewayOptions,
}: CreateAuthOptions): Auth {
  const normalizedBaseURL = baseURL?.trim() || undefined;
  const options: AuthOptions = {
    database: prismaAdapter(prisma, { provider: 'postgresql' }),
    secret,
    ...(normalizedBaseURL ? { baseURL: normalizedBaseURL } : {}),
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 60,
      },
    },
    emailAndPassword: {
      enabled: emailAndPassword,
      requireEmailVerification: Boolean(sendAccountLink),
      ...(emailAndPassword && sendAccountLink && {
        resetPasswordTokenExpiresIn: ACCOUNT_LINK_TTL_SECONDS,
        sendResetPassword: ({ user, url }) => sendAccountLink('reset', user.email, url),
      }),
    },
    ...(emailAndPassword && sendAccountLink && {
      emailVerification: {
        sendOnSignUp: true,
        autoSignInAfterVerification: true,
        expiresIn: ACCOUNT_LINK_TTL_SECONDS,
        sendVerificationEmail: ({ user, url }) => sendAccountLink('verify', user.email, url),
      },
    }),
    trustedOrigins: [...new Set([...trustedOrigins, 'bubai://'])],
    plugins: [
      bearer(),
      emailOTP({ sendVerificationOTP, expiresIn: OTP_TTL_SECONDS }),
      expo(),
      organization<TeamOptions>({ teams: { enabled: true } }),
      admin({}),
      bot(),
      deviceAuthorization(),
      apiKey([botApiKeyConfig, botServerApiKeyConfig]),
      llmGateway(llmGatewayOptions ?? { enabled: false, providers: [] }),
    ],
  };
  return betterAuth(options);
}
