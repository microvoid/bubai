import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { WorkspaceQuotaResource } from '../../common/i18n/quota-error.util.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { ServerLoggerService } from '../../logging/server-logger.service.js';
import {
  QuotaPlansPolicy,
  WORKSPACE_PLAN_LIMITS,
  type EffectiveWorkspacePlan,
  type WorkspacePlanStatus,
  type WorkspacePlanTier,
  type WorkspaceQuotaLimits,
  type WorkspaceQuotaMode,
  type WorkspaceQuotaOverrides,
} from './quota-plans.policy.js';
import { WorkspaceQuotaException } from './workspace-quota.exception.js';
import {
  WorkspaceQuotaRepository,
  type WorkspaceLlmWindowUsage,
} from './workspace-quota.repository.js';

export type { WorkspaceLlmWindowUsage };

export interface WorkspaceQuotaUsage {
  members: number;
  pendingInvitations: number;
  schedules: number;
  storageBytes: number;
  llmHourly: WorkspaceLlmWindowUsage;
  llmMonthly: WorkspaceLlmWindowUsage;
}

export interface WorkspaceQuotaSnapshot {
  organizationId: string | null;
  mode: WorkspaceQuotaMode;
  plan: WorkspacePlanTier;
  configuredPlan: WorkspacePlanTier;
  status: WorkspacePlanStatus;
  expiresAt: string | null;
  overrides: WorkspaceQuotaOverrides | null;
  limits: WorkspaceQuotaLimits;
  usage: WorkspaceQuotaUsage;
  officialLlmEnabled: boolean;
}

export interface ScheduleQuotaCheckInput {
  checkCount: boolean;
  checkInterval: boolean;
  scheduleKind: 'interval' | 'cron' | 'once';
  intervalSec?: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
}

export interface UpdateWorkspacePlanInput {
  plan: WorkspacePlanTier;
  status?: WorkspacePlanStatus;
  expiresAt?: string | null;
  overrides?: WorkspaceQuotaOverrides | null;
}

@Injectable()
export class WorkspaceQuotaService {
  private readonly logger = new Logger(WorkspaceQuotaService.name);
  private readonly usageRepo: WorkspaceQuotaRepository;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly policy: QuotaPlansPolicy,
    @Optional() private readonly serverLogger?: ServerLoggerService,
    @Optional() usageRepo?: WorkspaceQuotaRepository,
  ) {
    this.usageRepo = usageRepo ?? new WorkspaceQuotaRepository(prisma, policy);
  }

  get quotaMode(): WorkspaceQuotaMode {
    return this.config.quotaMode;
  }

  async resolvePlan(organizationId: string | null): Promise<EffectiveWorkspacePlan> {
    if (!organizationId) {
      return this.policy.resolveEffectivePlan(null);
    }
    const row = await this.prisma.workspacePlan.findUnique({ where: { organizationId } });
    return this.policy.resolveEffectivePlan(row);
  }

  async getQuotaSnapshot(organizationId: string | null): Promise<WorkspaceQuotaSnapshot> {
    const effective = await this.resolvePlan(organizationId);
    const now = new Date();
    const officialLlmEnabled = this.config.officialLlm?.enabled ?? false;
    if (!organizationId) {
      const emptyLlm = WorkspaceQuotaRepository.emptyLlmUsage(effective.limits, now);
      return {
        organizationId: null,
        mode: this.quotaMode,
        plan: effective.plan,
        configuredPlan: effective.configuredPlan,
        status: effective.status,
        expiresAt: effective.expiresAt ? effective.expiresAt.toISOString() : null,
        overrides: effective.overrides,
        limits: effective.limits,
        usage: {
          members: 0,
          pendingInvitations: 0,
          schedules: 0,
          storageBytes: 0,
          ...emptyLlm,
        },
        officialLlmEnabled,
      };
    }

    const [members, pendingInvitations, schedules, storageBytes, llmUsage] = await Promise.all([
      this.usageRepo.countMembers(organizationId),
      this.usageRepo.countPendingInvitations(organizationId, now),
      this.usageRepo.countEnabledSchedules(organizationId),
      this.usageRepo.sumStorageBytes(organizationId),
      this.usageRepo.getLlmWindowUsage(organizationId, effective.limits, now),
    ]);

    return {
      organizationId,
      mode: this.quotaMode,
      plan: effective.plan,
      configuredPlan: effective.configuredPlan,
      status: effective.status,
      expiresAt: effective.expiresAt ? effective.expiresAt.toISOString() : null,
      overrides: effective.overrides,
      limits: effective.limits,
      usage: { members, pendingInvitations, schedules, storageBytes, ...llmUsage },
      officialLlmEnabled,
    };
  }

  async assertCanCreateFreeWorkspace(userId: string): Promise<void> {
    const mode = this.quotaMode;
    if (mode === 'off') return;
    const limit = WORKSPACE_PLAN_LIMITS.free.maxFreeWorkspacesPerOwner;
    const used = await this.usageRepo.countFreeWorkspacesOwnedBy(userId);
    if (used + 1 > limit) {
      this.handleViolation({
        mode,
        organizationId: null,
        userId,
        resource: 'free_workspaces',
        plan: 'free',
        used,
        limit,
        required: used + 1,
      });
    }
  }

  async assertCanAddMember(
    organizationId: string,
    options?: { includePendingInvitations?: boolean; count?: number },
  ): Promise<void> {
    const mode = this.quotaMode;
    if (mode === 'off') return;
    const effective = await this.resolvePlan(organizationId);
    const includePending = options?.includePendingInvitations !== false;
    const delta = Math.max(1, Math.floor(options?.count ?? 1));
    const now = new Date();
    const [members, pendingInvitations] = await Promise.all([
      this.usageRepo.countMembers(organizationId),
      includePending ? this.usageRepo.countPendingInvitations(organizationId, now) : Promise.resolve(0),
    ]);
    const used = members + pendingInvitations;
    if (used + delta > effective.limits.maxMembers) {
      this.handleViolation({
        mode,
        organizationId,
        resource: 'members',
        plan: effective.plan,
        used,
        limit: effective.limits.maxMembers,
        required: used + delta,
      });
    }
  }

  async assertCanActivateSchedule(
    organizationId: string,
    input: ScheduleQuotaCheckInput,
  ): Promise<void> {
    const mode = this.quotaMode;
    if (mode === 'off') return;
    const effective = await this.resolvePlan(organizationId);

    if (input.checkCount) {
      const used = await this.usageRepo.countEnabledSchedules(organizationId);
      if (used + 1 > effective.limits.maxSchedules) {
        this.handleViolation({
          mode,
          organizationId,
          resource: 'schedules',
          plan: effective.plan,
          used,
          limit: effective.limits.maxSchedules,
          required: used + 1,
        });
      }
    }

    if (input.checkInterval && input.scheduleKind !== 'once') {
      let effectiveIntervalSec: number | null = null;
      if (input.scheduleKind === 'interval' && typeof input.intervalSec === 'number') {
        effectiveIntervalSec = Math.floor(input.intervalSec);
      } else if (input.scheduleKind === 'cron' && input.cronExpr) {
        effectiveIntervalSec = this.policy.computeMinCronIntervalSec(input.cronExpr, input.timezone);
      }
      if (
        effectiveIntervalSec !== null &&
        effectiveIntervalSec < effective.limits.minScheduleIntervalSec
      ) {
        this.handleViolation({
          mode,
          organizationId,
          resource: 'schedule_interval_sec',
          plan: effective.plan,
          used: effectiveIntervalSec,
          limit: effective.limits.minScheduleIntervalSec,
          required: effectiveIntervalSec,
        });
      }
    }
  }

  async assertCanUpload(organizationId: string, fileBytes: number): Promise<void> {
    const mode = this.quotaMode;
    if (mode === 'off') return;
    const safeBytes = Math.max(0, Math.floor(Number(fileBytes) || 0));
    const effective = await this.resolvePlan(organizationId);

    if (safeBytes > effective.limits.maxUploadBytes) {
      this.handleViolation({
        mode,
        organizationId,
        resource: 'upload_bytes',
        plan: effective.plan,
        used: safeBytes,
        limit: effective.limits.maxUploadBytes,
        required: safeBytes,
      });
    }

    const usedBytes = await this.usageRepo.sumStorageBytes(organizationId);
    if (usedBytes + safeBytes > effective.limits.maxStorageBytes) {
      this.handleViolation({
        mode,
        organizationId,
        resource: 'storage_bytes',
        plan: effective.plan,
        used: usedBytes,
        limit: effective.limits.maxStorageBytes,
        required: usedBytes + safeBytes,
      });
    }
  }

  async setWorkspacePlan(
    actorUserId: string | null,
    organizationId: string,
    input: UpdateWorkspacePlanInput,
  ): Promise<WorkspaceQuotaSnapshot> {
    if (!actorUserId) {
      throw new ForbiddenException('Forbidden: platform admin role required');
    }
    const actor = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { id: true, role: true },
    });
    if (actor?.role !== 'admin') {
      throw new ForbiddenException('Forbidden: platform admin role required');
    }

    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!org) {
      throw new NotFoundException({ code: 'WORKSPACE_NOT_FOUND', message: 'Workspace not found' });
    }

    const plan = QuotaPlansPolicy.normalizePlan(input.plan);
    const status = QuotaPlansPolicy.normalizeStatus(input.status ?? 'active');
    const expiresAt =
      input.expiresAt === undefined || input.expiresAt === null
        ? null
        : new Date(input.expiresAt);
    const sanitizedOverrides =
      input.overrides === undefined || input.overrides === null
        ? null
        : QuotaPlansPolicy.sanitizeOverrides(input.overrides);
    const overridesValue = sanitizedOverrides
      ? (sanitizedOverrides as unknown as Prisma.InputJsonValue)
      : (Prisma.DbNull as unknown as Prisma.InputJsonValue);
    const now = new Date();

    await this.prisma.workspacePlan.upsert({
      where: { organizationId },
      create: {
        organizationId,
        plan,
        status,
        overrides: overridesValue,
        expiresAt,
        updatedByUserId: actorUserId,
        createdAt: now,
        updatedAt: now,
      },
      update: {
        plan,
        status,
        overrides: overridesValue,
        expiresAt,
        updatedByUserId: actorUserId,
        updatedAt: now,
      },
    });

    this.serverLogger?.info('Workspace plan updated', {
      event: 'workspace_plan_updated',
      organization_id: organizationId,
      plan,
      status,
      updated_by_user_id: actorUserId,
    });

    return this.getQuotaSnapshot(organizationId);
  }

  private handleViolation(params: {
    mode: WorkspaceQuotaMode;
    organizationId: string | null;
    userId?: string;
    resource: WorkspaceQuotaResource;
    plan: WorkspacePlanTier;
    used: number;
    limit: number;
    required?: number;
  }): void {
    if (params.mode === 'shadow') {
      const logFields: Record<string, unknown> = {
        event: 'workspace_quota_shadow_exceeded',
        ...(params.organizationId ? { organization_id: params.organizationId } : {}),
        ...(params.userId ? { user_id: params.userId } : {}),
        resource: params.resource,
        plan: params.plan,
        used: params.used,
        limit: params.limit,
        ...(params.required !== undefined ? { required: params.required } : {}),
      };
      if (this.serverLogger) {
        this.serverLogger.warn('Workspace quota exceeded in shadow mode', logFields);
      } else {
        this.logger.warn(JSON.stringify(logFields));
      }
      return;
    }

    throw new WorkspaceQuotaException({
      resource: params.resource,
      plan: params.plan,
      used: params.used,
      limit: params.limit,
      required: params.required,
    });
  }
}
