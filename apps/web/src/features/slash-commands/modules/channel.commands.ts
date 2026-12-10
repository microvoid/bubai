import type { SlashCommandChannel, SlashCommandModule } from '../types';

function isChannelOwner(channel: SlashCommandChannel, currentUserId: string): boolean {
  return !channel.createdByUserId || channel.createdByUserId === currentUserId;
}

export const channelSlashCommandModule: SlashCommandModule = {
  id: 'channel',
  commands: [
    {
      name: 'new-channel',
      category: 'channel',
      visibility: 'featured',
      priority: 10,
      icon: 'hash-plus',
      aliases: ['nc', 'create-channel'],
      keywords: ['create', 'channel', 'room', '新建频道', '创建频道', '频道'],
      titleKey: 'chat:slashCommands.newChannel.title',
      defaultTitle: 'New channel',
      descriptionKey: 'chat:slashCommands.newChannel.description',
      defaultDescription: 'Create a new channel and open it',
      argHintKey: 'chat:slashCommands.newChannel.argHint',
      defaultArgHint: '[name]',
      acceptsArgs: true,
      execute: async (args, ctx) => {
        const name = args.trim().replace(/^#+/, '').trim();
        if (name) {
          const ok = await ctx.actions.createChannel(name);
          return { ok, clearComposer: ok };
        }
        ctx.actions.openCreateChannelDialog();
        return { ok: true };
      },
    },
    {
      name: 'pins',
      category: 'channel',
      visibility: 'featured',
      priority: 40,
      icon: 'pin',
      aliases: ['pinned'],
      keywords: ['pin', 'pinned', 'messages', '置顶', '置顶消息'],
      titleKey: 'chat:slashCommands.pins.title',
      defaultTitle: 'Pinned messages',
      descriptionKey: 'chat:slashCommands.pins.description',
      defaultDescription: 'Toggle the pinned messages panel',
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: (_args, ctx) => {
        ctx.actions.togglePinsPanel();
        return { ok: true };
      },
    },
    {
      name: 'schedules',
      category: 'channel',
      visibility: 'featured',
      priority: 50,
      icon: 'clock',
      aliases: ['cron', 'tasks'],
      keywords: ['schedule', 'cron', 'timer', 'automation', '定时任务', '日程', '计划任务'],
      titleKey: 'chat:slashCommands.schedules.title',
      defaultTitle: 'Schedules',
      descriptionKey: 'chat:slashCommands.schedules.description',
      defaultDescription: 'Toggle the channel schedules panel',
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: (_args, ctx) => {
        ctx.actions.toggleSchedulesPanel();
        return { ok: true };
      },
    },
    {
      name: 'mute',
      category: 'channel',
      visibility: 'featured',
      priority: 60,
      icon: 'bell-off',
      aliases: ['silence'],
      keywords: ['mute', 'quiet', 'notifications', '静音', '免打扰', '关闭通知'],
      titleKey: 'chat:slashCommands.mute.title',
      defaultTitle: 'Mute conversation',
      descriptionKey: 'chat:slashCommands.mute.description',
      defaultDescription: 'Silence notifications for this conversation',
      when: (ctx) => Boolean(ctx.activeChannel && !ctx.activeChannel.muted),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.setChannelMuted(ctx.activeChannel, true);
        return { ok: true };
      },
    },
    {
      name: 'unmute',
      category: 'channel',
      visibility: 'featured',
      priority: 60,
      icon: 'bell',
      aliases: ['unsilence'],
      keywords: ['unmute', 'notifications', '取消静音', '开启通知'],
      titleKey: 'chat:slashCommands.unmute.title',
      defaultTitle: 'Unmute conversation',
      descriptionKey: 'chat:slashCommands.unmute.description',
      defaultDescription: 'Resume notifications for this conversation',
      when: (ctx) => Boolean(ctx.activeChannel && ctx.activeChannel.muted),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.setChannelMuted(ctx.activeChannel, false);
        return { ok: true };
      },
    },
    {
      name: 'archive-channel',
      category: 'channel',
      visibility: 'searchable',
      priority: 100,
      tone: 'danger',
      icon: 'archive',
      aliases: ['archive'],
      keywords: ['archive', 'close', '归档', '归档频道'],
      titleKey: 'chat:slashCommands.archiveChannel.title',
      defaultTitle: 'Archive channel',
      descriptionKey: 'chat:slashCommands.archiveChannel.description',
      defaultDescription: 'Archive this channel (asks for confirmation)',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            !ctx.activeChannel.archived &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        ctx.actions.requestChannelLifecycle('archive', ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'unarchive-channel',
      category: 'channel',
      visibility: 'searchable',
      priority: 105,
      icon: 'archive-off',
      aliases: ['unarchive', 'restore-channel'],
      keywords: ['unarchive', 'restore', '取消归档', '恢复频道'],
      titleKey: 'chat:slashCommands.unarchiveChannel.title',
      defaultTitle: 'Unarchive channel',
      descriptionKey: 'chat:slashCommands.unarchiveChannel.description',
      defaultDescription: 'Restore this archived channel',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            ctx.activeChannel.archived &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.unarchiveChannel(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'delete-channel',
      category: 'channel',
      visibility: 'searchable',
      priority: 110,
      tone: 'danger',
      icon: 'trash',
      aliases: ['remove-channel'],
      keywords: ['delete', 'destroy', 'remove', '删除', '删除频道'],
      titleKey: 'chat:slashCommands.deleteChannel.title',
      defaultTitle: 'Delete channel',
      descriptionKey: 'chat:slashCommands.deleteChannel.description',
      defaultDescription: 'Permanently delete this channel (asks for confirmation)',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        ctx.actions.requestChannelLifecycle('delete', ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'leave-channel',
      category: 'channel',
      visibility: 'searchable',
      priority: 115,
      tone: 'danger',
      icon: 'leave',
      aliases: ['leave'],
      keywords: ['leave', 'exit', '退出', '离开频道'],
      titleKey: 'chat:slashCommands.leaveChannel.title',
      defaultTitle: 'Leave channel',
      descriptionKey: 'chat:slashCommands.leaveChannel.description',
      defaultDescription: 'Leave this channel (asks for confirmation)',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            !isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        ctx.actions.requestChannelLifecycle('leave', ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'channel-settings',
      category: 'channel',
      visibility: 'searchable',
      priority: 120,
      icon: 'settings',
      aliases: ['edit-channel'],
      keywords: ['channel', 'settings', 'edit', 'configure', '频道设置', '编辑频道'],
      titleKey: 'chat:slashCommands.channelSettings.title',
      defaultTitle: 'Channel settings',
      descriptionKey: 'chat:slashCommands.channelSettings.description',
      defaultDescription: 'Edit channel name, topic, and reply mode',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        ctx.actions.openChannelSettings(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'topic',
      category: 'channel',
      visibility: 'searchable',
      priority: 125,
      icon: 'topic',
      aliases: ['set-topic'],
      keywords: ['topic', 'description', 'subject', '主题', '频道简介', '设置主题'],
      titleKey: 'chat:slashCommands.topic.title',
      defaultTitle: 'Set channel topic',
      descriptionKey: 'chat:slashCommands.topic.description',
      defaultDescription: 'Update the channel topic or open channel settings',
      argHintKey: 'chat:slashCommands.topic.argHint',
      defaultArgHint: '[topic]',
      acceptsArgs: true,
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            !ctx.activeChannel.archived &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: async (args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        const nextTopic = args.trim();
        if (nextTopic) {
          const ok = await ctx.actions.updateChannelTopic(ctx.activeChannel, nextTopic);
          return { ok, clearComposer: ok };
        }
        ctx.actions.openChannelSettings(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'rename-channel',
      category: 'channel',
      visibility: 'searchable',
      priority: 130,
      icon: 'rename',
      aliases: ['rename'],
      keywords: ['rename', 'name', '重命名', '修改频道名', '改名'],
      titleKey: 'chat:slashCommands.renameChannel.title',
      defaultTitle: 'Rename channel',
      descriptionKey: 'chat:slashCommands.renameChannel.description',
      defaultDescription: 'Rename this channel or open channel settings',
      argHintKey: 'chat:slashCommands.renameChannel.argHint',
      defaultArgHint: '[name]',
      acceptsArgs: true,
      when: (ctx) =>
        Boolean(
          ctx.activeChannel &&
            ctx.activeChannel.kind !== 'dm' &&
            !ctx.activeChannel.archived &&
            isChannelOwner(ctx.activeChannel, ctx.currentUserId),
        ),
      execute: async (args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        const nextName = args.trim().replace(/^#+/, '').trim();
        if (nextName) {
          const ok = await ctx.actions.renameChannel(ctx.activeChannel, nextName);
          return { ok, clearComposer: ok };
        }
        ctx.actions.openChannelSettings(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'star',
      category: 'channel',
      visibility: 'searchable',
      priority: 135,
      icon: 'star',
      aliases: ['favorite', 'fav'],
      keywords: ['star', 'favorite', 'bookmark', '星标', '收藏'],
      titleKey: 'chat:slashCommands.star.title',
      defaultTitle: 'Star conversation',
      descriptionKey: 'chat:slashCommands.star.description',
      defaultDescription: 'Add this conversation to Starred',
      when: (ctx) =>
        Boolean(
          ctx.activeChannel && !ctx.activeChannel.starred && !ctx.activeChannel.archived,
        ),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.setChannelStarred(ctx.activeChannel, true);
        return { ok: true };
      },
    },
    {
      name: 'unstar',
      category: 'channel',
      visibility: 'searchable',
      priority: 135,
      icon: 'star-off',
      aliases: ['unfavorite'],
      keywords: ['unstar', 'unfavorite', '取消星标', '取消收藏'],
      titleKey: 'chat:slashCommands.unstar.title',
      defaultTitle: 'Unstar conversation',
      descriptionKey: 'chat:slashCommands.unstar.description',
      defaultDescription: 'Remove this conversation from Starred',
      when: (ctx) => Boolean(ctx.activeChannel && ctx.activeChannel.starred),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.setChannelStarred(ctx.activeChannel, false);
        return { ok: true };
      },
    },
    {
      name: 'unread',
      category: 'channel',
      visibility: 'searchable',
      priority: 140,
      icon: 'unread',
      aliases: ['mark-unread'],
      keywords: ['unread', 'mark', '标记未读', '未读'],
      titleKey: 'chat:slashCommands.unread.title',
      defaultTitle: 'Mark as unread',
      descriptionKey: 'chat:slashCommands.unread.description',
      defaultDescription: 'Mark this conversation as unread',
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.markChannelUnread(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'copy-link',
      category: 'channel',
      visibility: 'searchable',
      priority: 145,
      icon: 'link',
      aliases: ['link'],
      keywords: ['copy', 'link', 'url', 'share', '复制链接', '分享链接'],
      titleKey: 'chat:slashCommands.copyLink.title',
      defaultTitle: 'Copy link',
      descriptionKey: 'chat:slashCommands.copyLink.description',
      defaultDescription: 'Copy a link to this conversation',
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: async (_args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        await ctx.actions.copyChannelLink(ctx.activeChannel);
        return { ok: true };
      },
    },
    {
      name: 'new-section',
      category: 'channel',
      visibility: 'searchable',
      priority: 150,
      icon: 'folder-plus',
      aliases: ['new-group'],
      keywords: ['section', 'group', 'folder', 'sidebar', '新建分组', '侧栏分组', '分组'],
      titleKey: 'chat:slashCommands.newSection.title',
      defaultTitle: 'New sidebar section',
      descriptionKey: 'chat:slashCommands.newSection.description',
      defaultDescription: 'Create a custom sidebar section',
      argHintKey: 'chat:slashCommands.newSection.argHint',
      defaultArgHint: '[name]',
      acceptsArgs: true,
      execute: async (args, ctx) => {
        const name = args.trim();
        if (name) {
          const ok = await ctx.actions.createSidebarGroup(name);
          return { ok, clearComposer: ok };
        }
        ctx.actions.openCreateSidebarGroupDialog();
        return { ok: true };
      },
    },
    {
      name: 'archived',
      category: 'channel',
      visibility: 'searchable',
      priority: 155,
      icon: 'archived-list',
      aliases: ['show-archived'],
      keywords: ['archived', 'channels', 'history', '归档列表', '已归档频道', '显示归档'],
      titleKey: 'chat:slashCommands.archived.title',
      defaultTitle: 'Toggle archived channels',
      descriptionKey: 'chat:slashCommands.archived.description',
      defaultDescription: 'Show or hide archived channels in the sidebar',
      when: (ctx) => ctx.archivedChannelsCount > 0,
      execute: (_args, ctx) => {
        ctx.actions.toggleShowArchivedChannels();
        return { ok: true };
      },
    },
  ],
};
