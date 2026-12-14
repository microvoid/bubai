import type { ChatPrismaClient, Prisma } from '@bubai/db';
import { Injectable } from '@nestjs/common';

type PrismaLike = Pick<ChatPrismaClient, 'workshopDeliveryLog'> &
  Partial<Pick<ChatPrismaClient, 'workshopInboundDedup' | '$transaction'>>;

type TxLike = Pick<Prisma.TransactionClient, 'workshopDeliveryLog'> &
  Partial<Pick<Prisma.TransactionClient, 'workshopInboundDedup'>>;

export interface InboundAuditLogInput {
  organizationId: string | null;
  installationId: string;
  eventType: string;
  deliveryId: string;
  turnId?: string | null;
  requestPreview?: string;
}

export type ClaimedInboundHandle =
  | { mode: 'dedup'; installationId: string; deliveryId: string }
  | { mode: 'legacy_log'; logId: string };

@Injectable()
export class WorkshopInboundDedupPolicy {
  static supportsDedupTable(client: PrismaLike | TxLike): boolean {
    const dedup = client.workshopInboundDedup;
    return typeof dedup?.findUnique === 'function' && typeof dedup?.create === 'function';
  }

  static async findInboundDuplicate(
    prisma: PrismaLike,
    installationId: string,
    deliveryId: string,
  ): Promise<{ turnId: string | null } | null> {
    if (this.supportsDedupTable(prisma)) {
      const row = await prisma.workshopInboundDedup!.findUnique({
        where: { installationId_deliveryId: { installationId, deliveryId } },
        select: { turnId: true },
      });
      return row ? { turnId: row.turnId ?? null } : null;
    }
    const legacy = await prisma.workshopDeliveryLog.findFirst({
      where: { installationId, direction: 'inbound', deliveryId },
      select: { id: true, turnId: true },
    });
    return legacy ? { turnId: legacy.turnId ?? null } : null;
  }

  static async claimInboundInTransaction(
    tx: TxLike,
    input: InboundAuditLogInput,
  ): Promise<ClaimedInboundHandle> {
    if (this.supportsDedupTable(tx)) {
      await tx.workshopInboundDedup!.create({
        data: {
          installationId: input.installationId,
          deliveryId: input.deliveryId,
          turnId: null,
        },
      });
      return { mode: 'dedup', installationId: input.installationId, deliveryId: input.deliveryId };
    }
    const claimed = await tx.workshopDeliveryLog.create({
      data: {
        organizationId: input.organizationId,
        installationId: input.installationId,
        direction: 'inbound',
        eventType: input.eventType,
        deliveryId: input.deliveryId,
        turnId: null,
        httpStatus: 200,
        latencyMs: 0,
        attempt: 1,
        ok: true,
        ...(input.requestPreview !== undefined ? { requestPreview: input.requestPreview } : {}),
      },
      select: { id: true },
    });
    return { mode: 'legacy_log', logId: claimed.id };
  }

  static async finalizeInboundInTransaction(
    tx: TxLike,
    claim: ClaimedInboundHandle,
    input: InboundAuditLogInput,
  ): Promise<void> {
    if (claim.mode === 'dedup') {
      await tx.workshopInboundDedup!.update({
        where: {
          installationId_deliveryId: {
            installationId: claim.installationId,
            deliveryId: claim.deliveryId,
          },
        },
        data: { turnId: input.turnId ?? null },
      });
      await tx.workshopDeliveryLog.create({
        data: {
          organizationId: input.organizationId,
          installationId: input.installationId,
          direction: 'inbound',
          eventType: input.eventType,
          deliveryId: input.deliveryId,
          turnId: input.turnId ?? null,
          httpStatus: 200,
          latencyMs: 0,
          attempt: 1,
          ok: true,
          ...(input.requestPreview !== undefined ? { requestPreview: input.requestPreview } : {}),
        },
      });
      return;
    }
    await tx.workshopDeliveryLog.update({
      where: { id: claim.logId },
      data: {
        turnId: input.turnId ?? null,
        ...(input.requestPreview !== undefined ? { requestPreview: input.requestPreview } : {}),
      },
    });
  }

  static async recordWebhookInbound(
    prisma: PrismaLike,
    input: InboundAuditLogInput,
  ): Promise<void> {
    const createAuditLog = (client: PrismaLike | TxLike) =>
      client.workshopDeliveryLog.create({
        data: {
          organizationId: input.organizationId,
          installationId: input.installationId,
          direction: 'inbound',
          eventType: input.eventType,
          deliveryId: input.deliveryId,
          httpStatus: 200,
          latencyMs: 0,
          ok: true,
          ...(input.requestPreview !== undefined ? { requestPreview: input.requestPreview } : {}),
        },
      });

    if (!this.supportsDedupTable(prisma)) {
      await createAuditLog(prisma);
      return;
    }

    const writeBoth = async (client: PrismaLike | TxLike) => {
      await client.workshopInboundDedup!.create({
        data: { installationId: input.installationId, deliveryId: input.deliveryId, turnId: null },
      });
      await createAuditLog(client);
    };

    if (typeof prisma.$transaction === 'function') {
      await prisma.$transaction((tx) => writeBoth(tx));
    } else {
      await writeBoth(prisma);
    }
  }
}
