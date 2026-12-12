import {
  getChannelDisplayName,
  isUntitledChannel,
} from '../../channel-navigation/channel-display';
import type {
  SlashCommandChannel,
  SlashCommandModule,
  SlashCommandTranslateFn,
} from '../types';

function matchesChannelQuery(
  channel: SlashCommandChannel,
  t: SlashCommandTranslateFn,
  matcher: (candidate: string) => boolean,
): boolean {
  if (matcher(getChannelDisplayName(channel, t).toLowerCase())) return true;
  return !isUntitledChannel(channel) && matcher(channel.name.toLowerCase());
}

function findMatchingChannel(
  channels: readonly SlashCommandChannel[],
  rawQuery: string,
  t: SlashCommandTranslateFn,
): SlashCommandChannel | null {
  const query = rawQuery.trim().replace(/^#+/, '').trim().toLowerCase();
  if (!query) return null;

  // Prefer active (non-archived) channels when ranking matches
  const ordered = [...channels].sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)));

  const exact = ordered.find((ch) =>
    matchesChannelQuery(ch, t, (candidate) => candidate === query),
  );
  if (exact) return exact;

  const prefix = ordered.find((ch) =>
    matchesChannelQuery(ch, t, (candidate) => candidate.startsWith(query)),
  );
  return prefix ?? null;
}

export const navigationSlashCommandModule: SlashCommandModule = {
  id: 'navigation',
  commands: [
    {
      name: 'search',
      category: 'navigation',
      visibility: 'featured',
      priority: 15,
      icon: 'search',
      aliases: ['s'],
      keywords: ['search', 'query', 'lookup', '搜索', '全局搜索', '查找'],
      titleKey: 'chat:slashCommands.search.title',
      defaultTitle: 'Search workspace',
      descriptionKey: 'chat:slashCommands.search.description',
      defaultDescription: 'Search channels, people, agents, and messages',
      argHintKey: 'chat:slashCommands.search.argHint',
      defaultArgHint: '[query]',
      acceptsArgs: true,
      execute: (args, ctx) => {
        const query = args.trim();
        ctx.actions.openGlobalSearch(query || undefined);
        return { ok: true };
      },
    },
    {
      name: 'agents',
      category: 'navigation',
      visibility: 'featured',
      priority: 70,
      icon: 'agents',
      aliases: ['bots'],
      keywords: ['agents', 'bots', 'ai', 'assistants', '智能体', '机器人'],
      titleKey: 'chat:slashCommands.agents.title',
      defaultTitle: 'Open Agents',
      descriptionKey: 'chat:slashCommands.agents.description',
      defaultDescription: 'Go to the Agents directory',
      execute: (_args, ctx) => {
        ctx.actions.openPage('agents');
        return { ok: true };
      },
    },
    {
      name: 'workshop',
      category: 'navigation',
      visibility: 'featured',
      priority: 80,
      icon: 'workshop',
      aliases: ['plugins'],
      keywords: ['workshop', 'plugins', 'marketplace', 'templates', '工坊', '插件', '模板'],
      titleKey: 'chat:slashCommands.workshop.title',
      defaultTitle: 'Open Workshop',
      descriptionKey: 'chat:slashCommands.workshop.description',
      defaultDescription: 'Browse and install agent plugins in Workshop',
      when: (ctx) => Boolean(ctx.workshopEnabled),
      execute: (_args, ctx) => {
        if (!ctx.workshopEnabled) return { ok: false };
        ctx.actions.openPage('workshop');
        return { ok: true };
      },
    },
    {
      name: 'find',
      category: 'navigation',
      visibility: 'searchable',
      priority: 300,
      icon: 'find',
      aliases: ['search-channel'],
      keywords: ['find', 'search', 'channel', 'in-channel', '频道内搜索', '当前频道搜索', '查找消息'],
      titleKey: 'chat:slashCommands.find.title',
      defaultTitle: 'Find in conversation',
      descriptionKey: 'chat:slashCommands.find.description',
      defaultDescription: 'Search messages in the current conversation',
      argHintKey: 'chat:slashCommands.find.argHint',
      defaultArgHint: '[query]',
      acceptsArgs: true,
      when: (ctx) => Boolean(ctx.activeChannel),
      execute: (args, ctx) => {
        if (!ctx.activeChannel) return { ok: false };
        const query = args.trim();
        ctx.actions.openChannelSearch(ctx.activeChannel.id, query || undefined);
        return { ok: true };
      },
    },
    {
      name: 'switch',
      category: 'navigation',
      visibility: 'searchable',
      priority: 310,
      icon: 'switch',
      aliases: ['go', 'open'],
      keywords: ['switch', 'jump', 'channel', 'go', '切换频道', '跳转', '打开频道'],
      titleKey: 'chat:slashCommands.switch.title',
      defaultTitle: 'Switch channel',
      descriptionKey: 'chat:slashCommands.switch.description',
      defaultDescription: 'Jump to a channel by name or open quick switcher',
      argHintKey: 'chat:slashCommands.switch.argHint',
      defaultArgHint: '[channel]',
      acceptsArgs: true,
      execute: (args, ctx) => {
        const query = args.trim().replace(/^#+/, '').trim();
        if (!query) {
          ctx.actions.openGlobalSearch();
          return { ok: true };
        }
        const matched = findMatchingChannel(ctx.channels, query, ctx.t);
        if (matched) {
          ctx.actions.openChannel(matched.id);
          return { ok: true };
        }
        ctx.actions.openGlobalSearch(query);
        return { ok: true };
      },
    },
    {
      name: 'activity',
      category: 'navigation',
      visibility: 'searchable',
      priority: 320,
      icon: 'activity',
      aliases: ['notifications', 'mentions'],
      keywords: ['activity', 'notifications', 'mentions', 'inbox', '动态', '通知', '提及'],
      titleKey: 'chat:slashCommands.activity.title',
      defaultTitle: 'Activity',
      descriptionKey: 'chat:slashCommands.activity.description',
      defaultDescription: 'Open the Activity & mentions feed',
      execute: (_args, ctx) => {
        ctx.actions.openPage('activity');
        return { ok: true };
      },
    },
    {
      name: 'sidebar',
      category: 'navigation',
      visibility: 'searchable',
      priority: 330,
      icon: 'sidebar',
      aliases: ['toggle-sidebar'],
      keywords: ['sidebar', 'navigation', 'panel', 'collapse', 'expand', '侧边栏', '折叠侧栏', '展开侧栏'],
      titleKey: 'chat:slashCommands.sidebar.title',
      defaultTitle: 'Toggle sidebar',
      descriptionKey: 'chat:slashCommands.sidebar.description',
      defaultDescription: 'Show or hide the workspace sidebar',
      execute: (_args, ctx) => {
        ctx.actions.toggleSidebar();
        return { ok: true };
      },
    },
    {
      name: 'close-thread',
      category: 'navigation',
      visibility: 'searchable',
      priority: 340,
      icon: 'close-thread',
      aliases: ['exit-thread'],
      keywords: ['close', 'exit', 'thread', '关闭话题', '退出线程', '关闭回复'],
      titleKey: 'chat:slashCommands.closeThread.title',
      defaultTitle: 'Close thread',
      descriptionKey: 'chat:slashCommands.closeThread.description',
      defaultDescription: 'Close the active thread panel',
      when: (ctx) => ctx.isThreadOpen,
      execute: (_args, ctx) => {
        ctx.actions.closeThread();
        return { ok: true };
      },
    },
  ],
};
