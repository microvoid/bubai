import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { describe, expect, test } from 'vitest';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@buzz-botmux/db';
import { PrismaChannelReadRepository } from '../channels/repositories/prisma-channel-read.repository.js';
import { SidebarGroupsService } from './sidebar-groups.service.js';

describe('SidebarGroups workspace isolation & legacy backfill', () => {
  test('isolates sidebar groups across workspaces on list, rename, and remove', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-sidebar-groups-'));
    const { prisma, close } = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    try {
      await prisma.user.create({
        data: { id: 'u-1', name: 'Alice', email: 'alice@test.local', emailVerified: true },
      });

      const service = new SidebarGroupsService(prisma);
      const repo = new PrismaChannelReadRepository(prisma);

      const { group: gBubai } = await service.create('u-1', 'org-a', 'bubai');
      const { group: gDreamina } = await service.create('u-1', 'org-a', 'dreamina');
      const { group: gNewWs } = await service.create('u-1', 'org-b', 'new-project');

      const orgAGroups = await repo.listSidebarGroups('u-1', 'org-a');
      const orgBGroups = await repo.listSidebarGroups('u-1', 'org-b');
      const instanceGroups = await repo.listSidebarGroups('u-1', null);

      expect(orgAGroups.map((g) => g.name)).toEqual(['bubai', 'dreamina']);
      expect(orgBGroups.map((g) => g.name)).toEqual(['new-project']);
      expect(instanceGroups).toEqual([]);

      // Renaming or removing an org-a group from org-b must not affect org-a
      await expect(service.rename('u-1', 'org-b', gBubai.id, 'hijacked')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      const chA = await prisma.channel.create({
        data: { name: 'bubai-bugfix', organizationId: 'org-a', kind: 'channel', visibility: 'public' },
      });
      await prisma.channelRead.create({
        data: { channelId: chA.id, userId: 'u-1', groupId: gBubai.id },
      });

      await service.remove('u-1', 'org-b', gBubai.id);
      const stillInOrgA = await repo.listSidebarGroups('u-1', 'org-a');
      expect(stillInOrgA.map((g) => g.id)).toEqual([gBubai.id, gDreamina.id]);
      const readAfterCrossOrgDelete = await prisma.channelRead.findUnique({
        where: { channelId_userId: { channelId: chA.id, userId: 'u-1' } },
      });
      expect(readAfterCrossOrgDelete?.groupId).toBe(gBubai.id);

      // Removing in the owning org deletes the group and clears channel_reads.group_id
      await service.remove('u-1', 'org-a', gBubai.id);
      expect((await repo.listSidebarGroups('u-1', 'org-a')).map((g) => g.id)).toEqual([gDreamina.id]);
      expect((await repo.listSidebarGroups('u-1', 'org-b')).map((g) => g.id)).toEqual([gNewWs.id]);
      const readAfterDelete = await prisma.channelRead.findUnique({
        where: { channelId_userId: { channelId: chA.id, userId: 'u-1' } },
      });
      expect(readAfterDelete?.groupId).toBeNull();
    } finally {
      await close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('backfills legacy NULL organization_id sidebar groups to their original workspace on reopen', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-sidebar-backfill-'));
    const first = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });

    try {
      await first.prisma.user.create({
        data: { id: 'u-1', name: 'Alice', email: 'alice@test.local', emailVerified: true },
      });
      await first.prisma.organization.createMany({
        data: [
          { id: 'org-old', name: 'Old WS', slug: 'old-ws', createdAt: new Date('2026-01-01T00:00:00Z') },
          { id: 'org-new', name: 'New WS', slug: 'new-ws', createdAt: new Date('2026-02-01T00:00:00Z') },
        ],
      });
      await first.prisma.member.createMany({
        data: [
          { id: 'm-1', organizationId: 'org-old', userId: 'u-1', role: 'owner', createdAt: new Date('2026-01-01T00:00:00Z') },
          { id: 'm-2', organizationId: 'org-new', userId: 'u-1', role: 'owner', createdAt: new Date('2026-02-01T00:00:00Z') },
        ],
      });

      const chOld = await first.prisma.channel.create({
        data: { name: 'bubai-web', organizationId: 'org-old', kind: 'channel', visibility: 'public' },
      });
      // Simulate pre-migration rows with organization_id = NULL
      const gWithChannel = await first.prisma.sidebarGroup.create({
        data: { userId: 'u-1', organizationId: null, name: 'bubai' },
      });
      const gEmptyLegacy = await first.prisma.sidebarGroup.create({
        data: { userId: 'u-1', organizationId: null, name: 'dreamina' },
      });
      await first.prisma.channelRead.create({
        data: { channelId: chOld.id, userId: 'u-1', groupId: gWithChannel.id },
      });
      expect(gEmptyLegacy.organizationId).toBeNull();
    } finally {
      await first.close();
    }

    // Reopening runs INIT_SCHEMA_SQL which backfills legacy NULL organization_id rows
    const second = await openChatDatabase({
      dataDir: tmpDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    try {
      const repo = new PrismaChannelReadRepository(second.prisma);
      const oldWsGroups = await repo.listSidebarGroups('u-1', 'org-old');
      const newWsGroups = await repo.listSidebarGroups('u-1', 'org-new');

      expect(oldWsGroups.map((g) => g.name)).toEqual(['bubai', 'dreamina']);
      expect(newWsGroups).toEqual([]);
    } finally {
      await second.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
