import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const INVITE_LINK_TOKEN_REGEX = /^lnk_[A-Za-z0-9_-]{16,128}$/;
export const INVITE_LINK_ROLES = ['member', 'admin'] as const;
export const MAX_ACTIVE_INVITE_LINKS_PER_ORG = 20;

export type InviteLinkRole = (typeof INVITE_LINK_ROLES)[number];

export const ListInviteLinksQuerySchema = z.object({
  organizationId: z.string().trim().min(1).max(128).optional(),
});

export const CreateInviteLinkSchema = z.object({
  organizationId: z.string().trim().min(1).max(128).optional(),
  role: z.enum(INVITE_LINK_ROLES).default('member'),
  expiresInHours: z
    .number()
    .int()
    .min(1)
    .max(8760)
    .nullable()
    .optional()
    .default(168),
  maxUses: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .nullable()
    .optional()
    .default(null),
});

export const DeleteInviteLinkQuerySchema = z.object({
  organizationId: z.string().trim().min(1).max(128).optional(),
});

export class ListInviteLinksQueryDto extends createZodDto(ListInviteLinksQuerySchema) {}
export class CreateInviteLinkDto extends createZodDto(CreateInviteLinkSchema) {}
export class DeleteInviteLinkQueryDto extends createZodDto(DeleteInviteLinkQuerySchema) {}

export interface InviteLinkCreatedBy {
  id: string;
  name: string;
  email: string;
}

export interface WorkspaceInviteLinkItem {
  id: string;
  organizationId: string;
  token: string;
  role: InviteLinkRole;
  maxUses: number | null;
  useCount: number;
  expiresAt: string | null;
  createdAt: string;
  createdBy: InviteLinkCreatedBy;
}

export interface WorkspaceInviteLinkPreview {
  id: string;
  organizationId: string;
  organizationName: string;
  role: string;
  inviterName: string | null;
  inviterEmail: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  useCount: number;
  alreadyMember: boolean;
}

export interface WorkspaceInviteLinkAcceptResult {
  organizationId: string;
  organizationName: string;
  role: string;
  alreadyMember: boolean;
}

export interface WorkspaceInviteLinkRevokeResult {
  ok: true;
  id: string;
  revokedAt: string;
}
