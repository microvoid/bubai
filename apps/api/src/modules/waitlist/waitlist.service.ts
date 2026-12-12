import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ServerLoggerService } from '../../logging/server-logger.service.js';
import type {
  WaitlistPlanInterest,
  WaitlistSource,
  WaitlistStatus,
  WaitlistTeamSize,
} from './waitlist.dto.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SubmitWaitlistInput {
  email: string;
  teamSize?: WaitlistTeamSize;
  planInterest?: WaitlistPlanInterest;
  note?: string;
  source?: WaitlistSource;
  website?: string;
}

export interface SubmitWaitlistContext {
  clientIp: string;
  locale: string;
  headers?: IncomingHttpHeaders;
}

export interface SubmitWaitlistResult {
  ok: true;
  alreadyRegistered: boolean;
}

export interface WaitlistEntrySummary {
  id: string;
  email: string;
  teamSize: string | null;
  planInterest: string | null;
  note: string | null;
  locale: string | null;
  source: string;
  status: string;
  userId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListWaitlistInput {
  status?: WaitlistStatus | '';
  planInterest?: WaitlistPlanInterest | '';
  limit?: string;
  offset?: string;
}

@Injectable()
export class WaitlistService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    @Optional() private readonly authService?: AuthService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
  ) {}

  isHoneypotTriggered(website?: string): boolean {
    return typeof website === 'string' && website.trim().length > 0;
  }

  hashClientIp(clientIp: string): string {
    const normalized = (clientIp || 'unknown').trim() || 'unknown';
    return createHash('sha256')
      .update(`${this.config.betterAuthSecret}:waitlist:${normalized}`, 'utf8')
      .digest('hex');
  }

  async submitEntry(
    input: SubmitWaitlistInput,
    ctx: SubmitWaitlistContext,
  ): Promise<SubmitWaitlistResult> {
    if (!this.config.waitlistEnabled) {
      throw new NotFoundException({
        statusCode: 404,
        code: 'WAITLIST_DISABLED',
        message: 'Waitlist is not enabled on this instance.',
      });
    }

    if (this.isHoneypotTriggered(input.website)) {
      return { ok: true, alreadyRegistered: false };
    }

    const email = input.email.trim().toLowerCase();
    const note = input.note !== undefined ? input.note.trim() || null : undefined;
    const source: WaitlistSource = input.source ?? 'home_hero';
    const ipHash = this.hashClientIp(ctx.clientIp);
    const userId = await this.tryResolveSessionUserId(ctx.headers);
    const now = new Date();

    const existing = await this.prisma.waitlistEntry.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      await this.prisma.waitlistEntry.update({
        where: { email },
        data: {
          ...(input.teamSize !== undefined ? { teamSize: input.teamSize } : {}),
          ...(input.planInterest !== undefined ? { planInterest: input.planInterest } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(input.source !== undefined ? { source } : {}),
          locale: ctx.locale,
          ipHash,
          ...(userId ? { userId } : {}),
          updatedAt: now,
        },
      });
      this.serverLogger?.info('Waitlist entry updated', {
        event: 'waitlist_entry_updated',
        source,
        has_user_id: Boolean(userId),
      });
      return { ok: true, alreadyRegistered: true };
    }

    try {
      await this.prisma.waitlistEntry.create({
        data: {
          email,
          teamSize: input.teamSize ?? null,
          planInterest: input.planInterest ?? null,
          note: note ?? null,
          locale: ctx.locale,
          source,
          status: 'pending',
          ipHash,
          userId,
          createdAt: now,
          updatedAt: now,
        },
      });
      this.serverLogger?.info('Waitlist entry created', {
        event: 'waitlist_entry_created',
        source,
        has_user_id: Boolean(userId),
      });
      return { ok: true, alreadyRegistered: false };
    } catch (err) {
      if (this.isUniqueEmailViolation(err)) {
        await this.prisma.waitlistEntry.update({
          where: { email },
          data: {
            ...(input.teamSize !== undefined ? { teamSize: input.teamSize } : {}),
            ...(input.planInterest !== undefined ? { planInterest: input.planInterest } : {}),
            ...(note !== undefined ? { note } : {}),
            ...(input.source !== undefined ? { source } : {}),
            locale: ctx.locale,
            ipHash,
            ...(userId ? { userId } : {}),
            updatedAt: now,
          },
        });
        return { ok: true, alreadyRegistered: true };
      }
      throw err;
    }
  }

  async listEntries(
    actorUserId: string | null,
    query: ListWaitlistInput,
  ): Promise<{ items: WaitlistEntrySummary[]; total: number }> {
    await this.assertPlatformAdmin(actorUserId);

    const limit = this.parsePaginationInt(query.limit, 50, 1, 100, 'limit');
    const offset = this.parsePaginationInt(query.offset, 0, 0, 100_000, 'offset');
    const where: Prisma.WaitlistEntryWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.planInterest ? { planInterest: query.planInterest } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.waitlistEntry.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.waitlistEntry.count({ where }),
    ]);

    return {
      items: rows.map((row) => this.serializeEntry(row)),
      total,
    };
  }

  async updateEntryStatus(
    actorUserId: string | null,
    id: string,
    status: WaitlistStatus,
  ): Promise<{ ok: true; item: WaitlistEntrySummary }> {
    await this.assertPlatformAdmin(actorUserId);

    const trimmedId = id.trim();
    if (!UUID_RE.test(trimmedId)) {
      throw new NotFoundException({
        code: 'WAITLIST_ENTRY_NOT_FOUND',
        message: 'Waitlist entry not found',
      });
    }

    const existing = await this.prisma.waitlistEntry.findUnique({
      where: { id: trimmedId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException({
        code: 'WAITLIST_ENTRY_NOT_FOUND',
        message: 'Waitlist entry not found',
      });
    }

    const updated = await this.prisma.waitlistEntry.update({
      where: { id: trimmedId },
      data: { status, updatedAt: new Date() },
    });

    this.serverLogger?.info('Waitlist entry status updated', {
      event: 'waitlist_entry_status_updated',
      entry_id: updated.id,
      status,
      updated_by_user_id: actorUserId,
    });

    return { ok: true, item: this.serializeEntry(updated) };
  }

  private async assertPlatformAdmin(actorUserId: string | null): Promise<void> {
    if (!actorUserId) {
      throw new UnauthorizedException('Unauthorized');
    }
    const actor = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { id: true, role: true },
    });
    if (actor?.role !== 'admin') {
      throw new ForbiddenException('Forbidden: platform admin role required');
    }
  }

  private async tryResolveSessionUserId(headers?: IncomingHttpHeaders): Promise<string | null> {
    if (!headers || !this.authService) return null;
    if (!headers.authorization && !headers.cookie) return null;
    try {
      const session = await this.authService.resolveAuthSession(headers);
      return session?.userId ?? null;
    } catch {
      return null;
    }
  }

  private parsePaginationInt(
    raw: string | undefined,
    fallback: number,
    min: number,
    max: number,
    name: string,
  ): number {
    if (raw === undefined || raw.trim() === '') return fallback;
    if (!/^\d+$/.test(raw.trim())) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: `Invalid ${name}` });
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: `Invalid ${name}` });
    }
    return parsed;
  }

  private isUniqueEmailViolation(err: unknown): boolean {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return true;
    }
    const message = err instanceof Error ? err.message : String(err);
    return /unique constraint|duplicate key/i.test(message);
  }

  private serializeEntry(row: {
    id: string;
    email: string;
    teamSize: string | null;
    planInterest: string | null;
    note: string | null;
    locale: string | null;
    source: string;
    status: string;
    userId: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): WaitlistEntrySummary {
    return {
      id: row.id,
      email: row.email,
      teamSize: row.teamSize,
      planInterest: row.planInterest,
      note: row.note,
      locale: row.locale,
      source: row.source,
      status: row.status,
      userId: row.userId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
