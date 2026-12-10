import type { SlashCommandModule, SlashCommandParticipant } from '../types';

function findUniqueParticipant(
  candidates: readonly SlashCommandParticipant[],
  rawQuery: string,
): SlashCommandParticipant | null {
  const query = rawQuery.trim().replace(/^@+/, '').trim().toLowerCase();
  if (!query) return null;

  const exact = candidates.filter(
    (p) =>
      p.name.toLowerCase() === query ||
      p.id.toLowerCase() === query ||
      (p.cliId ? p.cliId.toLowerCase() === query : false),
  );
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;

  const prefix = candidates.filter((p) => p.name.toLowerCase().startsWith(query));
  if (prefix.length === 1) return prefix[0]!;
  return null;
}

export const membersSlashCommandModule: SlashCommandModule = {
  id: 'members',
  commands: [
    {
      name: 'invite',
      category: 'members',
      visibility: 'featured',
      priority: 20,
      icon: 'user-plus',
      aliases: ['add-member', 'add'],
      keywords: ['invite', 'add', 'member', 'agent', 'people', '邀请', '添加成员', '拉人'],
      titleKey: 'chat:slashCommands.invite.title',
      defaultTitle: 'Invite to conversation',
      descriptionKey: 'chat:slashCommands.invite.description',
      defaultDescription: 'Add people or agents to this channel or DM',
      argHintKey: 'chat:slashCommands.invite.argHint',
      defaultArgHint: '[name]',
      acceptsArgs: true,
      when: (ctx) => Boolean(ctx.activeChannel && !ctx.activeChannel.archived),
      execute: async (args, ctx) => {
        const channel = ctx.activeChannel;
        if (!channel) return { ok: false };

        if (channel.kind === 'dm') {
          ctx.actions.openAddDmMembersDialog(channel.id);
          return { ok: true };
        }

        const query = args.trim().replace(/^@+/, '').trim();
        if (!query) {
          ctx.actions.openMembersDialog();
          return { ok: true };
        }

        const existingMemberIds = new Set<string>();
        for (const member of ctx.channelMembers) {
          if (member.userId) existingMemberIds.add(member.userId);
          if (member.agentId) existingMemberIds.add(member.agentId);
        }
        for (const id of channel.memberIds ?? []) {
          if (id) existingMemberIds.add(id);
        }

        const nonMembers = ctx.participants.filter(
          (p) =>
            !p.archived &&
            p.id !== ctx.currentUserId &&
            !existingMemberIds.has(p.id),
        );

        const match = findUniqueParticipant(nonMembers, query);
        if (match) {
          const ok = await ctx.actions.addChannelMember(channel.id, match);
          return { ok, clearComposer: ok };
        }

        ctx.actions.openMembersDialog();
        return { ok: true };
      },
    },
    {
      name: 'dm',
      category: 'members',
      visibility: 'featured',
      priority: 30,
      icon: 'dm',
      aliases: ['msg', 'message'],
      keywords: ['dm', 'direct', 'message', 'chat', '私信', '发私信', '单聊'],
      titleKey: 'chat:slashCommands.dm.title',
      defaultTitle: 'Direct message',
      descriptionKey: 'chat:slashCommands.dm.description',
      defaultDescription: 'Start or open a direct message with someone or an agent',
      argHintKey: 'chat:slashCommands.dm.argHint',
      defaultArgHint: '[person or agent]',
      acceptsArgs: true,
      execute: async (args, ctx) => {
        const query = args.trim().replace(/^@+/, '').trim();
        if (!query) {
          ctx.actions.openNewDmDialog();
          return { ok: true };
        }

        const targets = ctx.participants.filter(
          (p) => !p.archived && p.id !== ctx.currentUserId,
        );
        const match = findUniqueParticipant(targets, query);
        if (match) {
          const ok = await ctx.actions.openDm(match);
          return { ok, clearComposer: ok };
        }

        ctx.actions.openNewDmDialog();
        return { ok: true };
      },
    },
    {
      name: 'members',
      category: 'members',
      visibility: 'searchable',
      priority: 200,
      icon: 'users',
      aliases: ['who', 'people'],
      keywords: ['members', 'who', 'people', 'participants', '成员', '频道成员', '成员列表'],
      titleKey: 'chat:slashCommands.members.title',
      defaultTitle: 'View members',
      descriptionKey: 'chat:slashCommands.members.description',
      defaultDescription: 'View and manage members of this conversation',
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: (_args, ctx) => {
        ctx.actions.openMembersDialog();
        return { ok: true };
      },
    },
    {
      name: 'close-dm',
      category: 'members',
      visibility: 'searchable',
      priority: 210,
      icon: 'close-dm',
      aliases: ['hide-dm'],
      keywords: ['close', 'hide', 'dm', 'conversation', '关闭私信', '隐藏私信'],
      titleKey: 'chat:slashCommands.closeDm.title',
      defaultTitle: 'Close direct message',
      descriptionKey: 'chat:slashCommands.closeDm.description',
      defaultDescription: 'Hide this direct message from your sidebar',
      when: (ctx) => Boolean(ctx.activeChannel && ctx.activeChannel.kind === 'dm'),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.closeDm(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'notes',
      category: 'members',
      visibility: 'searchable',
      priority: 220,
      icon: 'notes',
      aliases: ['self'],
      keywords: ['notes', 'self', 'memo', 'scratchpad', '备忘', '个人备忘', '给自己发消息'],
      titleKey: 'chat:slashCommands.notes.title',
      defaultTitle: 'Notes to self',
      descriptionKey: 'chat:slashCommands.notes.description',
      defaultDescription: 'Open your private Notes to self conversation',
      when: (ctx) => Boolean(ctx.currentUserId),
      execute: async (_args, ctx) => {
        await ctx.actions.openNotesToSelf();
        return { ok: true };
      },
    },
    {
      name: 'community-members',
      category: 'members',
      visibility: 'searchable',
      priority: 230,
      icon: 'community-members',
      aliases: ['org-members', 'team'],
      keywords: [
        'community',
        'org',
        'team',
        'workspace',
        'invite',
        '社区成员',
        '团队成员',
        '组织成员',
      ],
      titleKey: 'chat:slashCommands.communityMembers.title',
      defaultTitle: 'Community members',
      descriptionKey: 'chat:slashCommands.communityMembers.description',
      defaultDescription: 'Manage workspace members and invite links',
      execute: (_args, ctx) => {
        ctx.actions.openCommunityMembersDialog();
        return { ok: true };
      },
    },
  ],
};
