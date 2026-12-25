import { randomBytes } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { WorkspaceQuotaService } from '../quotas/workspace-quota.service.js';
import {
  CreateInviteLinkDto,
  INVITE_LINK_TOKEN_REGEX,
  MAX_ACTIVE_INVITE_LINKS_PER_ORG,
  type InviteLinkRole,
  type WorkspaceInviteLinkAcceptResult,
  type WorkspaceInviteLinkItem,
  type WorkspaceInviteLinkPreview,
  type WorkspaceInviteLinkRevokeResult,
} from './invite-links.dto.js';

interface RawInviteLinkRow {
  id: string;
  organizationId: string;
  token: string;
  role: string;
  createdByUserId: string;
  maxUses: number | null;
  useCount: number;
  expiresAt: Date | string | null;
  createdAt: Date | string;
}

@Injectable()
export class InviteLinksService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly workspaceQuota: WorkspaceQuotaService,
  ) {}

  async listActiveLinks(
    actorUserId: string | null,
    sessionOrgId: string | null,
    requestedOrgId?: string,
  ): Promise<{ links: WorkspaceInviteLinkItem[] }> {
    const orgId = await this.assertWorkspaceManager(actorUserId, sessionOrgId, requestedOrgId);
    const now = new Date();
    const rows = await this.prisma.$queryRaw<RawInviteLinkRow[]>(Prisma.sql`
      SELECT
        id,
        organization_id AS "organizationId",
        token,
        role,
        created_by_user_id AS "createdByUserId",
        max_uses AS "maxUses",
        use_count AS "useCount",
        expires_at AS "expiresAt",
        created_at AS "createdAt"
      FROM workspace_invite_links
      WHERE organization_id = ${orgId}
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ${now})
        AND (max_uses IS NULL OR use_count < max_uses)
      ORDER BY created_at DESC
    `);

    if (rows.length === 0) return { links: [] };

    const creatorIds = [...new Set(rows.map((r) => r.createdByUserId))];
    const creators = await this.prisma.user.findMany({
      where: { id: { in: creatorIds } },
      select: { id: true, name: true, email: true },
    });
    const creatorById = new Map(creators.map((u) => [u.id, u]));

    return {
      links: rows.map((row) => this.serializeLink(row, creatorById.get(row.createdByUserId))),
    };
  }

  async createLink(
    actorUserId: string | null,
    sessionOrgId: string | null,
    input: CreateInviteLinkDto,
  ): Promise<WorkspaceInviteLinkItem> {
    const orgId = await this.assertWorkspaceManager(
      actorUserId,
      sessionOrgId,
      input.organizationId,
    );
    const now = new Date();
    const countRows = await this.prisma.$queryRaw<Array<{ count: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM workspace_invite_links
      WHERE organization_id = ${orgId}
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ${now})
        AND (max_uses IS NULL OR use_count < max_uses)
    `);
    if (Number(countRows[0]?.count ?? 0) >= MAX_ACTIVE_INVITE_LINKS_PER_ORG) {
      throw new BadRequestException({
        code: 'INVITE_LINK_LIMIT_REACHED',
        message: 'Maximum number of active invite links reached.',
      });
    }

    await this.workspaceQuota.assertCanAddMember(orgId, { includePendingInvitations: false });

    const role: InviteLinkRole = input.role ?? 'member';
    const expiresInHours = input.expiresInHours === undefined ? 168 : input.expiresInHours;
    const maxUses = input.maxUses === undefined ? null : input.maxUses;
    const expiresAt =
      expiresInHours === null ? null : new Date(now.getTime() + expiresInHours * 3_600_000);
    const token = `lnk_${randomBytes(24).toString('base64url')}`;

    const created = await this.prisma.workspaceInviteLink.create({
      data: {
        organizationId: orgId,
        token,
        role,
        createdByUserId: actorUserId!,
        maxUses,
        useCount: 0,
        expiresAt,
        createdAt: now,
      },
    });
    const creator = await this.prisma.user.findUnique({
      where: { id: actorUserId! },
      select: { id: true, name: true, email: true },
    });
    return this.serializeLink(created, creator ?? undefined);
  }

  async revokeLink(
    actorUserId: string | null,
    sessionOrgId: string | null,
    id: string,
    requestedOrgId?: string,
  ): Promise<WorkspaceInviteLinkRevokeResult> {
    const orgId = await this.assertWorkspaceManager(actorUserId, sessionOrgId, requestedOrgId);
    if (!UUID_REGEX.test(id)) this.throwLinkNotFound();

    const existing = await this.prisma.workspaceInviteLink.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, revokedAt: true },
    });
    if (!existing) this.throwLinkNotFound();

    if (existing.revokedAt) {
      return { ok: true, id: existing.id, revokedAt: existing.revokedAt.toISOString() };
    }

    const now = new Date();
    const updated = await this.prisma.workspaceInviteLink.update({
      where: { id: existing.id },
      data: { revokedAt: now },
      select: { id: true, revokedAt: true },
    });
    return { ok: true, id: updated.id, revokedAt: (updated.revokedAt ?? now).toISOString() };
  }

  async previewLink(
    actorUserId: string | null,
    rawToken: string,
  ): Promise<WorkspaceInviteLinkPreview> {
    const userId = await this.assertHumanInvitee(actorUserId);
    const token = this.validateTokenOrThrow(rawToken);
    const link = await this.prisma.workspaceInviteLink.findUnique({ where: { token } });
    if (!link) this.throwLinkNotFound();

    const org = await this.prisma.organization.findUnique({
      where: { id: link.organizationId },
      select: { id: true, name: true },
    });
    if (!org) this.throwLinkNotFound();

    const now = new Date();
    this.assertNotRevokedOrExpired(link, now);

    const existingMember = await this.prisma.member.findFirst({
      where: { organizationId: org.id, userId },
      select: { id: true },
    });
    const alreadyMember = Boolean(existingMember);
    if (!alreadyMember && link.maxUses !== null && link.useCount >= link.maxUses) {
      throw new GoneException({
        code: 'INVITE_LINK_EXHAUSTED',
        message: 'This invite link has reached its usage limit.',
      });
    }

    const inviter = await this.prisma.user.findUnique({
      where: { id: link.createdByUserId },
      select: { name: true, email: true },
    });

    return {
      id: link.id,
      organizationId: org.id,
      organizationName: org.name,
      role: link.role,
      inviterName: inviter ? this.authService.resolveDisplayName(inviter.name, inviter.email) : null,
      inviterEmail: inviter?.email ?? null,
      expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null,
      maxUses: link.maxUses,
      useCount: link.useCount,
      alreadyMember,
    };
  }

  async acceptLink(
    actorUserId: string | null,
    rawToken: string,
  ): Promise<WorkspaceInviteLinkAcceptResult> {
    const userId = await this.assertHumanInvitee(actorUserId);
    const token = this.validateTokenOrThrow(rawToken);

    const result = await this.prisma.$transaction(async (tx) => {
      const link = await tx.workspaceInviteLink.findUnique({ where: { token } });
      if (!link) this.throwLinkNotFound();

      const org = await tx.organization.findUnique({
        where: { id: link.organizationId },
        select: { id: true, name: true },
      });
      if (!org) this.throwLinkNotFound();

      const now = new Date();
      this.assertNotRevokedOrExpired(link, now);

      const lockKey = `workspace-invite-link:${org.id}:${userId}`;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

      const existingMember = await tx.member.findFirst({
        where: { organizationId: org.id, userId },
        select: { id: true, role: true },
      });
      if (existingMember) {
        return {
          organizationId: org.id,
          organizationName: org.name,
          role: existingMember.role,
          alreadyMember: true,
        };
      }

      await this.workspaceQuota.assertCanAddMember(org.id, { includePendingInvitations: false });

      const updated = await tx.$queryRaw<Array<{ id: string; use_count: number }>>(Prisma.sql`
        UPDATE workspace_invite_links
        SET use_count = use_count + 1
        WHERE id = ${link.id}::uuid
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ${now})
          AND (max_uses IS NULL OR use_count < max_uses)
        RETURNING id, use_count
      `);
      if (updated.length === 0) {
        const latest = await tx.workspaceInviteLink.findUnique({
          where: { id: link.id },
          select: { revokedAt: true, expiresAt: true },
        });
        if (!latest) this.throwLinkNotFound();
        this.assertNotRevokedOrExpired(latest, now);
        throw new GoneException({
          code: 'INVITE_LINK_EXHAUSTED',
          message: 'This invite link has reached its usage limit.',
        });
      }

      await tx.member.create({
        data: {
          id: randomBytes(16).toString('hex'),
          organizationId: org.id,
          userId,
          role: link.role,
          createdAt: now,
        },
      });
      return {
        organizationId: org.id,
        organizationName: org.name,
        role: link.role,
        alreadyMember: false,
      };
    });

    this.authService.invalidateSessionCacheForUser(userId);
    return result;
  }

  private validateTokenOrThrow(rawToken: string): string {
    const token = rawToken.trim();
    if (!INVITE_LINK_TOKEN_REGEX.test(token)) this.throwLinkNotFound();
    return token;
  }

  private throwLinkNotFound(): never {
    throw new NotFoundException({ code: 'INVITE_LINK_NOT_FOUND', message: 'Invite link not found.' });
  }

  private assertNotRevokedOrExpired(
    link: { revokedAt: Date | null; expiresAt: Date | null },
    now: Date,
  ): void {
    if (link.revokedAt) {
      throw new GoneException({
        code: 'INVITE_LINK_REVOKED',
        message: 'This invite link has been revoked.',
      });
    }
    if (link.expiresAt && link.expiresAt.getTime() <= now.getTime()) {
      throw new GoneException({
        code: 'INVITE_LINK_EXPIRED',
        message: 'This invite link has expired.',
      });
    }
  }

  private async assertWorkspaceManager(
    actorUserId: string | null,
    sessionOrgId: string | null,
    requestedOrgId?: string,
  ): Promise<string> {
    if (!actorUserId) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Unauthorized' });
    }
    const orgId = requestedOrgId?.trim() || sessionOrgId?.trim() || null;
    if (!orgId) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Forbidden' });
    }
    const membership = await this.prisma.member.findFirst({
      where: { organizationId: orgId, userId: actorUserId },
      select: { id: true, role: true },
    });
    const roles = (membership?.role ?? '').split(',').map((part) => part.trim().toLowerCase());
    if (!membership || (!roles.includes('owner') && !roles.includes('admin'))) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Forbidden' });
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true },
    });
    if (!org) {
      throw new NotFoundException({ code: 'WORKSPACE_NOT_FOUND', message: 'Workspace not found.' });
    }
    return orgId;
  }

  private async assertHumanInvitee(actorUserId: string | null): Promise<string> {
    if (!actorUserId) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Unauthorized' });
    }
    const user = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { id: true, kind: true },
    });
    if (!user) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Unauthorized' });
    }
    if (user.kind.toUpperCase() === 'BOT') {
      throw new ForbiddenException({
        code: 'INVITE_LINK_BOT_FORBIDDEN',
        message: 'Bot accounts cannot use workspace invite links.',
      });
    }
    return user.id;
  }

  private serializeLink(
    row: RawInviteLinkRow,
    creator?: { id: string; name: string; email: string },
  ): WorkspaceInviteLinkItem {
    const role: InviteLinkRole = row.role === 'admin' ? 'admin' : 'member';
    const expiresAt =
      row.expiresAt === null
        ? null
        : row.expiresAt instanceof Date
          ? row.expiresAt.toISOString()
          : new Date(row.expiresAt).toISOString();
    const createdAt =
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : new Date(row.createdAt).toISOString();

    return {
      id: row.id,
      organizationId: row.organizationId,
      token: row.token,
      role,
      maxUses: row.maxUses,
      useCount: Number(row.useCount),
      expiresAt,
      createdAt,
      createdBy: {
        id: row.createdByUserId,
        name: creator
          ? this.authService.resolveDisplayName(creator.name, creator.email)
          : row.createdByUserId,
        email: creator?.email ?? '',
      },
    };
  }
}
