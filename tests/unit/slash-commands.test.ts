import { describe, expect, it } from 'bun:test';
import {
  BUILTIN_SLASH_COMMAND_MODULES,
  SlashCommandRegistry,
  extractSlashQuery,
  parseSlashInvocation,
  registerBuiltinSlashCommandModules,
  type SlashCommandActions,
  type SlashCommandChannel,
  type SlashCommandContext,
  type SlashCommandParticipant,
} from '../../apps/web/src/features/slash-commands';

interface ActionCall {
  action: string;
  args: unknown[];
}

function createTestContext(
  overrides: Partial<Omit<SlashCommandContext, 'actions' | 'notify' | 't'>> & {
    translations?: Record<string, string>;
    actionOverrides?: Partial<SlashCommandActions>;
  } = {},
) {
  const calls: ActionCall[] = [];
  const notifications: Array<{ text: string; tone?: string }> = [];

  const record =
    <TResult = void>(name: string, result?: TResult) =>
    (...args: unknown[]) => {
      calls.push({ action: name, args });
      return result as TResult;
    };

  const defaultChannel: SlashCommandChannel = {
    id: 'ch-general',
    name: 'general',
    topic: 'General discussion',
    kind: 'channel',
    createdByUserId: 'u-owner',
    muted: false,
    starred: false,
    archived: false,
    memberIds: ['u-owner', 'u-alice'],
  };

  const defaultChannels: SlashCommandChannel[] = [
    defaultChannel,
    {
      id: 'ch-release',
      name: 'release-ops',
      topic: 'Release coordination',
      kind: 'channel',
      createdByUserId: 'u-owner',
    },
    {
      id: 'dm-bob',
      name: 'Bob',
      topic: 'Bob',
      kind: 'dm',
      dmKey: 'u:u-bob|u:u-owner',
    },
  ];

  const defaultParticipants: SlashCommandParticipant[] = [
    { id: 'u-owner', name: 'Owner', role: 'human', status: 'online' },
    { id: 'u-alice', name: 'Alice', role: 'human', status: 'online' },
    { id: 'u-bob', name: 'Bob', role: 'human', status: 'online' },
    { id: 'u-charlie', name: 'Charlie Chen', role: 'human', status: 'online' },
    { id: 'u-chris', name: 'Charlie Wang', role: 'human', status: 'offline' },
    { id: 'a-codex', name: 'Codex Bot', role: 'agent', status: 'online', cliId: 'codex' },
    { id: 'a-old', name: 'Archived Bot', role: 'agent', status: 'offline', archived: true },
  ];

  const actions: SlashCommandActions = {
    createChannel: async (name) => {
      calls.push({ action: 'createChannel', args: name === undefined ? [] : [name] });
      return true;
    },
    togglePinsPanel: record('togglePinsPanel'),
    toggleSchedulesPanel: record('toggleSchedulesPanel'),
    setChannelMuted: async (channel, muted) => {
      calls.push({ action: 'setChannelMuted', args: [channel.id, muted] });
    },
    requestChannelLifecycle: record('requestChannelLifecycle'),
    unarchiveChannel: async (channel) => {
      calls.push({ action: 'unarchiveChannel', args: [channel.id] });
    },
    openChannelSettings: record('openChannelSettings'),
    updateChannelTopic: async (channel, topic) => {
      calls.push({ action: 'updateChannelTopic', args: [channel.id, topic] });
      return true;
    },
    renameChannel: async (channel, name) => {
      calls.push({ action: 'renameChannel', args: [channel.id, name] });
      return true;
    },
    setChannelStarred: async (channel, starred) => {
      calls.push({ action: 'setChannelStarred', args: [channel.id, starred] });
    },
    markChannelUnread: async (channel) => {
      calls.push({ action: 'markChannelUnread', args: [channel.id] });
    },
    copyChannelLink: async (channel) => {
      calls.push({ action: 'copyChannelLink', args: [channel.id] });
    },
    createSidebarGroup: async (name) => {
      calls.push({ action: 'createSidebarGroup', args: [name] });
      return true;
    },
    openCreateSidebarGroupDialog: record('openCreateSidebarGroupDialog'),
    toggleShowArchivedChannels: record('toggleShowArchivedChannels'),
    openMembersDialog: record('openMembersDialog'),
    openAddDmMembersDialog: record('openAddDmMembersDialog'),
    addChannelMember: async (channelId, participant) => {
      calls.push({ action: 'addChannelMember', args: [channelId, participant.id] });
      return true;
    },
    openNewDmDialog: record('openNewDmDialog'),
    openDm: async (participant) => {
      calls.push({ action: 'openDm', args: [participant.id] });
      return true;
    },
    closeDm: async (channel) => {
      calls.push({ action: 'closeDm', args: [channel.id] });
    },
    openNotesToSelf: async () => {
      calls.push({ action: 'openNotesToSelf', args: [] });
    },
    openCommunityMembersDialog: record('openCommunityMembersDialog'),
    openGlobalSearch: record('openGlobalSearch'),
    openChannelSearch: record('openChannelSearch'),
    openPage: record('openPage'),
    openChannel: record('openChannel'),
    toggleSidebar: record('toggleSidebar'),
    closeThread: record('closeThread'),
    setColorMode: record('setColorMode'),
    setLocale: async (pref) => {
      calls.push({ action: 'setLocale', args: [pref] });
      return pref === 'system' ? 'en' : pref;
    },
    openSettingsDialog: record('openSettingsDialog'),
    openProfileDialog: record('openProfileDialog'),
    openCreateWorkspaceDialog: record('openCreateWorkspaceDialog'),
    openNewLocalAgentWizard: record('openNewLocalAgentWizard'),
    ...overrides.actionOverrides,
  };

  const translations = overrides.translations ?? {};

  const ctx: SlashCommandContext = {
    page: overrides.page ?? 'messages',
    activeChannel: 'activeChannel' in overrides ? overrides.activeChannel : defaultChannel,
    channels: overrides.channels ?? defaultChannels,
    participants: overrides.participants ?? defaultParticipants,
    channelMembers: overrides.channelMembers ?? [
      { userId: 'u-owner', agentId: null, role: 'owner' },
      { userId: 'u-alice', agentId: null, role: 'member' },
    ],
    currentUserId: overrides.currentUserId ?? 'u-owner',
    isDesktop: overrides.isDesktop ?? false,
    workshopEnabled: overrides.workshopEnabled ?? false,
    isThreadOpen: overrides.isThreadOpen ?? false,
    composerLocation: overrides.composerLocation ?? 'channel',
    sidebarOpen: overrides.sidebarOpen ?? true,
    archivedChannelsCount: overrides.archivedChannelsCount ?? 0,
    showArchivedChannels: overrides.showArchivedChannels ?? false,
    colorMode: overrides.colorMode ?? 'light',
    colorModePreference: overrides.colorModePreference ?? 'light',
    locale: overrides.locale ?? 'en',
    invokedName: overrides.invokedName,
    actions,
    notify: (text, tone) => {
      notifications.push({ text, tone });
    },
    t: (key, defaultValue, options) => {
      const template = translations[key] ?? defaultValue;
      if (!options) return template;
      return template.replace(/\{(\w+)\}/g, (_match, token: string) =>
        token in options ? String(options[token]) : `{${token}}`,
      );
    },
  };

  return { ctx, calls, notifications };
}

describe('slash-commands parser', () => {
  it('extracts command mode for leading slash and partial command names', () => {
    expect(extractSlashQuery('/', '/')).toEqual({
      mode: 'command',
      query: '',
      fromOffset: 0,
      toOffset: 1,
    });
    expect(extractSlashQuery('/arc', '/arc')).toEqual({
      mode: 'command',
      query: 'arc',
      fromOffset: 0,
      toOffset: 4,
    });
    expect(extractSlashQuery('/new-ch', '/new-ch')).toEqual({
      mode: 'command',
      query: 'new-ch',
      fromOffset: 0,
      toOffset: 7,
    });
    expect(extractSlashQuery('/?', '/?')).toEqual({
      mode: 'command',
      query: '?',
      fromOffset: 0,
      toOffset: 2,
    });
    // Allows localized Chinese search queries after leading `/`
    expect(extractSlashQuery('/归档', '/归档')).toEqual({
      mode: 'command',
      query: '归档',
      fromOffset: 0,
      toOffset: 3,
    });
  });

  it('switches to args mode after whitespace following a command token', () => {
    expect(extractSlashQuery('/new-channel ', '/new-channel ')).toEqual({
      mode: 'args',
      commandName: 'new-channel',
      args: '',
      fromOffset: 0,
      toOffset: 13,
    });
    expect(
      extractSlashQuery('/new-channel release-ops', '/new-channel release-ops'),
    ).toEqual({
      mode: 'args',
      commandName: 'new-channel',
      args: 'release-ops',
      fromOffset: 0,
      toOffset: 24,
    });
    expect(extractSlashQuery('/TOPIC Hello world', '/TOPIC Hello world')).toEqual({
      mode: 'args',
      commandName: 'topic',
      args: 'Hello world',
      fromOffset: 0,
      toOffset: 18,
    });
  });

  it('never false-triggers on mid-message slashes, URLs, multiline non-leading text, or file paths', () => {
    expect(extractSlashQuery('请看 /api/v1', '请看 /api/v1')).toBeNull();
    expect(extractSlashQuery('https://a.com/b', 'https://a.com/b')).toBeNull();
    expect(extractSlashQuery('hello /new-channel', 'hello /new-channel')).toBeNull();
    expect(extractSlashQuery('/usr/local/bin', '/usr/local/bin')).toBeNull();
    expect(extractSlashQuery('/etc/hosts', '/etc/hosts')).toBeNull();
    expect(extractSlashQuery('//comment', '//comment')).toBeNull();
    expect(extractSlashQuery('/ hello', '/ hello')).toBeNull();
    expect(extractSlashQuery('/arc', 'hello\n/arc')).toBeNull();
    expect(extractSlashQuery('hello\n/arc', 'hello\n/arc')).toBeNull();
  });

  it('parses valid slash invocations and rejects file paths or normal text', () => {
    expect(parseSlashInvocation('/new-channel')).toEqual({
      commandName: 'new-channel',
      args: '',
    });
    expect(parseSlashInvocation('/new-channel demo')).toEqual({
      commandName: 'new-channel',
      args: 'demo',
    });
    expect(parseSlashInvocation('  /THEME   dark  ')).toEqual({
      commandName: 'theme',
      args: 'dark',
    });
    expect(parseSlashInvocation('/?')).toEqual({
      commandName: '?',
      args: '',
    });
    expect(parseSlashInvocation('/usr/local/bin')).toBeNull();
    expect(parseSlashInvocation('/etc/hosts')).toBeNull();
    expect(parseSlashInvocation('/api/v1/users')).toBeNull();
    expect(parseSlashInvocation('//comment')).toBeNull();
    expect(parseSlashInvocation('/')).toBeNull();
    expect(parseSlashInvocation('请看 /api/v1')).toBeNull();
    expect(parseSlashInvocation('https://example.com/a')).toBeNull();
  });
});

describe('SlashCommandRegistry', () => {
  it('supports modular registration, unregistration, and atomic conflict detection', () => {
    const registry = new SlashCommandRegistry();
    const unregisterMod = registry.registerModule({
      id: 'custom',
      commands: [
        {
          name: 'ping',
          category: 'workspace',
          visibility: 'featured',
          priority: 1,
          icon: 'help',
          aliases: ['p'],
          titleKey: 't.ping',
          defaultTitle: 'Ping',
          descriptionKey: 'd.ping',
          defaultDescription: 'Ping test',
          execute: () => ({ ok: true }),
        },
      ],
    });

    const { ctx } = createTestContext();
    expect(registry.resolveExact('ping', ctx)?.moduleId).toBe('custom');
    expect(registry.resolveExact('p', ctx)?.name).toBe('ping');

    // Duplicate command name throws
    expect(() =>
      registry.register({
        name: 'ping',
        moduleId: 'other',
        category: 'workspace',
        visibility: 'searchable',
        icon: 'help',
        titleKey: 't.dup',
        defaultTitle: 'Dup',
        descriptionKey: 'd.dup',
        defaultDescription: 'Dup',
        execute: () => undefined,
      }),
    ).toThrow(/already registered/i);

    // Alias conflict throws and rolls back earlier commands in the failing module
    expect(() =>
      registry.registerModule({
        id: 'conflicting',
        commands: [
          {
            name: 'temp-ok',
            category: 'workspace',
            visibility: 'searchable',
            icon: 'help',
            titleKey: 't.ok',
            defaultTitle: 'Ok',
            descriptionKey: 'd.ok',
            defaultDescription: 'Ok',
            execute: () => undefined,
          },
          {
            name: 'pong',
            category: 'workspace',
            visibility: 'searchable',
            icon: 'help',
            aliases: ['p'],
            titleKey: 't.pong',
            defaultTitle: 'Pong',
            descriptionKey: 'd.pong',
            defaultDescription: 'Pong',
            execute: () => undefined,
          },
        ],
      }),
    ).toThrow(/conflicts/i);
    // Atomic rollback verified
    expect(registry.resolveExact('temp-ok', ctx)).toBeNull();

    // Unregister cleanly removes command and aliases
    unregisterMod();
    expect(registry.resolveExact('ping', ctx)).toBeNull();
    expect(registry.resolveExact('p', ctx)).toBeNull();
  });

  it('implements featured vs searchable two-tier visibility and includeAll expansion', () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);
    const { ctx } = createTestContext();

    // Empty query returns only featured commands (8-9 high-frequency non-destructive items)
    const featured = registry.query('', ctx);
    expect(featured.showingAll).toBe(false);
    expect(featured.items.every((cmd) => cmd.visibility === 'featured')).toBe(true);
    expect(featured.items.length).toBeGreaterThanOrEqual(8);
    expect(featured.items.length).toBeLessThanOrEqual(9);
    expect(featured.hiddenCount).toBeGreaterThan(0);
    expect(featured.items.length + featured.hiddenCount).toBe(featured.totalAvailable);
    expect(featured.items.some((cmd) => cmd.name === 'archive-channel')).toBe(false);
    expect(featured.items.some((cmd) => cmd.name === 'delete-channel')).toBe(false);

    // Non-empty query recalls hidden searchable commands
    const archiveSearch = registry.query('archive', ctx);
    expect(archiveSearch.items[0]?.name).toBe('archive-channel');
    expect(archiveSearch.showingAll).toBe(true);

    // includeAll returns both featured and searchable commands sorted by category
    const all = registry.query('', ctx, { includeAll: true });
    expect(all.showingAll).toBe(true);
    expect(all.hiddenCount).toBe(0);
    expect(all.items.length).toBe(all.totalAvailable);
    expect(all.items.some((cmd) => cmd.name === 'archive-channel')).toBe(true);
    expect(all.items.some((cmd) => cmd.name === 'theme')).toBe(true);
    expect(all.items.some((cmd) => cmd.name === 'help')).toBe(true);
  });

  it('matches aliases, English keywords, Chinese keywords, and localized titles/descriptions', () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);
    const { ctx } = createTestContext({
      translations: {
        'chat:slashCommands.theme.title': '切换外观主题',
        'chat:slashCommands.archiveChannel.title': '归档当前频道',
      },
    });

    // Alias exact hits
    expect(registry.resolveExact('archive', ctx)?.name).toBe('archive-channel');
    expect(registry.resolveExact('dark', ctx)?.name).toBe('theme');
    expect(registry.resolveExact('light', ctx)?.name).toBe('theme');
    expect(registry.resolveExact('?', ctx)?.name).toBe('help');

    // Query ranking by alias
    expect(registry.query('dark', ctx).items[0]?.name).toBe('theme');
    expect(registry.query('archive', ctx).items[0]?.name).toBe('archive-channel');

    // Chinese keyword & localized title search
    expect(registry.query('归档', ctx).items.some((c) => c.name === 'archive-channel')).toBe(
      true,
    );
    expect(registry.query('暗色', ctx).items[0]?.name).toBe('theme');
    expect(registry.query('静音', ctx).items.some((c) => c.name === 'mute')).toBe(true);

    // English keyword search (workshop hidden by default unless workshopEnabled=true)
    expect(registry.query('marketplace', ctx).items.some((c) => c.name === 'workshop')).toBe(false);
    const workshopEnabledCtx = createTestContext({ workshopEnabled: true }).ctx;
    expect(registry.query('marketplace', workshopEnabledCtx).items[0]?.name).toBe('workshop');
  });

  it('filters commands strictly by context permissions and state via when(ctx)', () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    // 1. Channel Owner (active, non-archived, non-muted, web, no thread)
    const ownerCtx = createTestContext({ isDesktop: false, isThreadOpen: false }).ctx;
    expect(registry.resolveExact('archive-channel', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('delete-channel', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('channel-settings', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('topic', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('rename-channel', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('leave-channel', ownerCtx)).toBeNull();
    expect(registry.resolveExact('unarchive-channel', ownerCtx)).toBeNull();
    expect(registry.resolveExact('mute', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('unmute', ownerCtx)).toBeNull();
    expect(registry.resolveExact('star', ownerCtx)).not.toBeNull();
    expect(registry.resolveExact('unstar', ownerCtx)).toBeNull();
    expect(registry.resolveExact('close-dm', ownerCtx)).toBeNull();
    expect(registry.resolveExact('close-thread', ownerCtx)).toBeNull();
    expect(registry.resolveExact('new-local-agent', ownerCtx)).toBeNull();
    expect(registry.resolveExact('archived', ownerCtx)).toBeNull();
    expect(registry.resolveExact('workshop', ownerCtx)).toBeNull();
    expect(registry.resolveExact('plugins', ownerCtx)).toBeNull();

    const workshopCtx = createTestContext({ workshopEnabled: true }).ctx;
    expect(registry.resolveExact('workshop', workshopCtx)?.name).toBe('workshop');
    expect(registry.resolveExact('plugins', workshopCtx)?.name).toBe('workshop');

    // 2. Non-owner member of channel
    const memberCtx = createTestContext({
      currentUserId: 'u-alice',
      archivedChannelsCount: 2,
    }).ctx;
    expect(registry.resolveExact('archive-channel', memberCtx)).toBeNull();
    expect(registry.resolveExact('delete-channel', memberCtx)).toBeNull();
    expect(registry.resolveExact('channel-settings', memberCtx)).toBeNull();
    expect(registry.resolveExact('topic', memberCtx)).toBeNull();
    expect(registry.resolveExact('leave-channel', memberCtx)).not.toBeNull();
    expect(registry.resolveExact('archived', memberCtx)).not.toBeNull();

    // 3. Archived channel (owner)
    const archivedCtx = createTestContext({
      activeChannel: {
        id: 'ch-old',
        name: 'old-proj',
        topic: '',
        kind: 'channel',
        archived: true,
        createdByUserId: 'u-owner',
      },
    }).ctx;
    expect(registry.resolveExact('archive-channel', archivedCtx)).toBeNull();
    expect(registry.resolveExact('unarchive-channel', archivedCtx)).not.toBeNull();
    expect(registry.resolveExact('delete-channel', archivedCtx)).not.toBeNull();
    expect(registry.resolveExact('topic', archivedCtx)).toBeNull();
    expect(registry.resolveExact('invite', archivedCtx)).toBeNull();

    // 4. DM channel (muted + starred)
    const dmCtx = createTestContext({
      activeChannel: {
        id: 'dm-bob',
        name: 'Bob',
        topic: 'Bob',
        kind: 'dm',
        muted: true,
        starred: true,
      },
    }).ctx;
    expect(registry.resolveExact('close-dm', dmCtx)).not.toBeNull();
    expect(registry.resolveExact('invite', dmCtx)).not.toBeNull();
    expect(registry.resolveExact('unmute', dmCtx)).not.toBeNull();
    expect(registry.resolveExact('mute', dmCtx)).toBeNull();
    expect(registry.resolveExact('unstar', dmCtx)).not.toBeNull();
    expect(registry.resolveExact('star', dmCtx)).toBeNull();
    expect(registry.resolveExact('archive-channel', dmCtx)).toBeNull();
    expect(registry.resolveExact('delete-channel', dmCtx)).toBeNull();
    expect(registry.resolveExact('leave-channel', dmCtx)).toBeNull();

    // 5. Tauri Desktop + Thread open
    const desktopThreadCtx = createTestContext({
      isDesktop: true,
      isThreadOpen: true,
      composerLocation: 'thread',
    }).ctx;
    expect(registry.resolveExact('new-local-agent', desktopThreadCtx)).not.toBeNull();
    expect(registry.resolveExact('close-thread', desktopThreadCtx)).not.toBeNull();
  });
});

describe('Built-in slash command modules execution', () => {
  it('registers all 4 built-in modules cleanly with zero conflicts', () => {
    expect(BUILTIN_SLASH_COMMAND_MODULES.map((m) => m.id)).toEqual([
      'channel',
      'members',
      'navigation',
      'workspace',
    ]);
    const registry = new SlashCommandRegistry();
    expect(() => registerBuiltinSlashCommandModules(registry)).not.toThrow();
    expect(registry.getAllCommands().length).toBeGreaterThanOrEqual(35);
  });

  it('/new-channel creates directly when given a name and creates an untitled channel when empty', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    const direct = createTestContext();
    const cmd = registry.resolveExact('new-channel', direct.ctx)!;
    const directRes = await cmd.execute('release-ops', direct.ctx);
    expect(direct.calls).toEqual([{ action: 'createChannel', args: ['release-ops'] }]);
    expect(directRes).toEqual({ ok: true, clearComposer: true });

    const untitled = createTestContext();
    const untitledRes = await cmd.execute('', untitled.ctx);
    expect(untitled.calls).toEqual([{ action: 'createChannel', args: [] }]);
    expect(untitledRes).toEqual({ ok: true, clearComposer: true });

    const failed = createTestContext({
      actionOverrides: {
        createChannel: async () => false,
      },
    });
    const failedRes = await cmd.execute('', failed.ctx);
    expect(failedRes).toEqual({ ok: false, clearComposer: false });
  });

  it('/archive-channel triggers confirmation lifecycle dialog with danger tone', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);
    const { ctx, calls } = createTestContext();

    const cmd = registry.resolveExact('archive', ctx)!;
    expect(cmd.name).toBe('archive-channel');
    expect(cmd.tone).toBe('danger');
    await cmd.execute('', ctx);
    expect(calls).toEqual([
      { action: 'requestChannelLifecycle', args: ['archive', ctx.activeChannel] },
    ]);
  });

  it('/topic and /rename-channel update directly with args or open channel settings without args', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    const withArgs = createTestContext();
    await registry.resolveExact('topic', withArgs.ctx)!.execute('Q4 launch plan', withArgs.ctx);
    await registry.resolveExact('rename', withArgs.ctx)!.execute('#launch-hq', withArgs.ctx);
    expect(withArgs.calls).toEqual([
      { action: 'updateChannelTopic', args: ['ch-general', 'Q4 launch plan'] },
      { action: 'renameChannel', args: ['ch-general', 'launch-hq'] },
    ]);

    const noArgs = createTestContext();
    await registry.resolveExact('topic', noArgs.ctx)!.execute('', noArgs.ctx);
    expect(noArgs.calls).toEqual([
      { action: 'openChannelSettings', args: [noArgs.ctx.activeChannel] },
    ]);
  });

  it('/invite directly adds a unique non-member participant, falls back to dialog on ambiguous/missing/already-member, and opens DM dialog in DM', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    // Unique non-member match -> direct invite
    const unique = createTestContext();
    const inviteCmd = registry.resolveExact('invite', unique.ctx)!;
    await inviteCmd.execute('Bob', unique.ctx);
    expect(unique.calls).toEqual([
      { action: 'addChannelMember', args: ['ch-general', 'u-bob'] },
    ]);

    // Ambiguous prefix ("Charlie" matches Charlie Chen & Charlie Wang) -> opens members dialog
    const ambiguous = createTestContext();
    await inviteCmd.execute('Charlie', ambiguous.ctx);
    expect(ambiguous.calls).toEqual([{ action: 'openMembersDialog', args: [] }]);

    // Already in channel ("Alice") -> opens members dialog
    const alreadyMember = createTestContext();
    await inviteCmd.execute('Alice', alreadyMember.ctx);
    expect(alreadyMember.calls).toEqual([{ action: 'openMembersDialog', args: [] }]);

    // No arg -> opens members dialog
    const empty = createTestContext();
    await inviteCmd.execute('', empty.ctx);
    expect(empty.calls).toEqual([{ action: 'openMembersDialog', args: [] }]);

    // DM channel -> opens add DM members dialog
    const dm = createTestContext({
      activeChannel: { id: 'dm-bob', name: 'Bob', topic: 'Bob', kind: 'dm' },
    });
    await inviteCmd.execute('Codex', dm.ctx);
    expect(dm.calls).toEqual([{ action: 'openAddDmMembersDialog', args: ['dm-bob'] }]);
  });

  it('/dm opens DM directly on unique match and opens new DM dialog otherwise', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    const direct = createTestContext();
    const dmCmd = registry.resolveExact('dm', direct.ctx)!;
    await dmCmd.execute('Codex Bot', direct.ctx);
    expect(direct.calls).toEqual([{ action: 'openDm', args: ['a-codex'] }]);

    const fallback = createTestContext();
    await dmCmd.execute('', fallback.ctx);
    expect(fallback.calls).toEqual([{ action: 'openNewDmDialog', args: [] }]);
  });

  it('/search, /find, and /switch integrate cleanly with search and channel switching', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);
    const { ctx, calls } = createTestContext();

    await registry.resolveExact('search', ctx)!.execute('release notes', ctx);
    await registry.resolveExact('find', ctx)!.execute('deploy', ctx);
    await registry.resolveExact('switch', ctx)!.execute('release', ctx);
    await registry.resolveExact('switch', ctx)!.execute('', ctx);

    expect(calls).toEqual([
      { action: 'openGlobalSearch', args: ['release notes'] },
      { action: 'openChannelSearch', args: ['ch-general', 'deploy'] },
      { action: 'openChannel', args: ['ch-release'] },
      { action: 'openGlobalSearch', args: [] },
    ]);

    const untitledSwitch = createTestContext({
      channels: [
        {
          id: 'ch-untitled',
          name: 'untitled-9f8e7d6c',
          topic: '',
          kind: 'channel',
          autoTitleStatus: 'untitled',
        },
      ],
    });
    const switchCmd = registry.resolveExact('switch', untitledSwitch.ctx)!;
    // Never matches hidden placeholder slug; matches localized display name instead
    await switchCmd.execute('untitled-9f8e7d6c', untitledSwitch.ctx);
    await switchCmd.execute('Untitled channel', untitledSwitch.ctx);
    expect(untitledSwitch.calls).toEqual([
      { action: 'openGlobalSearch', args: ['untitled-9f8e7d6c'] },
      { action: 'openChannel', args: ['ch-untitled'] },
    ]);
  });

  it('/theme handles /dark alias, /light alias, /theme system, bare toggle, and invalid arg', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    // /dark -> directly switches to dark
    const darkRun = createTestContext({ colorMode: 'light', invokedName: 'dark' });
    const themeCmd = registry.resolveExact('dark', darkRun.ctx)!;
    expect(themeCmd.name).toBe('theme');
    await themeCmd.execute('', darkRun.ctx);
    expect(darkRun.calls).toEqual([{ action: 'setColorMode', args: ['dark'] }]);
    expect(darkRun.notifications[0]?.tone).toBe('success');

    // /light -> directly switches to light
    const lightRun = createTestContext({ colorMode: 'dark', invokedName: 'light' });
    await themeCmd.execute('', lightRun.ctx);
    expect(lightRun.calls).toEqual([{ action: 'setColorMode', args: ['light'] }]);

    // /theme system -> follows system
    const sysRun = createTestContext({ colorMode: 'dark', invokedName: 'theme' });
    await themeCmd.execute('system', sysRun.ctx);
    expect(sysRun.calls).toEqual([{ action: 'setColorMode', args: ['system'] }]);

    // /theme (no args) -> toggles between light and dark
    const toggleRun = createTestContext({ colorMode: 'dark', invokedName: 'theme' });
    await themeCmd.execute('', toggleRun.ctx);
    expect(toggleRun.calls).toEqual([{ action: 'setColorMode', args: ['light'] }]);

    // Invalid arg -> error toast and keeps composer open
    const badRun = createTestContext({ colorMode: 'dark', invokedName: 'theme' });
    const badRes = await themeCmd.execute('neon', badRun.ctx);
    expect(badRes?.ok).toBe(false);
    expect(badRes?.clearComposer).toBe(false);
    expect(badRun.notifications[0]?.tone).toBe('error');
  });

  it('/language switches supported locales directly and opens settings when empty', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);

    const switchRun = createTestContext();
    const langCmd = registry.resolveExact('lang', switchRun.ctx)!;
    await langCmd.execute('zh-CN', switchRun.ctx);
    expect(switchRun.calls).toEqual([{ action: 'setLocale', args: ['zh-CN'] }]);
    expect(switchRun.notifications[0]?.tone).toBe('success');

    const emptyRun = createTestContext();
    await langCmd.execute('', emptyRun.ctx);
    expect(emptyRun.calls).toEqual([{ action: 'openSettingsDialog', args: [] }]);

    const badRun = createTestContext();
    const res = await langCmd.execute('xx-INVALID', badRun.ctx);
    expect(res?.ok).toBe(false);
    expect(badRun.notifications[0]?.tone).toBe('error');
  });

  it('/help returns keepMenuOpen="all" so the menu expands all commands in place', async () => {
    const registry = new SlashCommandRegistry();
    registerBuiltinSlashCommandModules(registry);
    const { ctx } = createTestContext();

    const helpCmd = registry.resolveExact('help', ctx)!;
    const res = await helpCmd.execute('', ctx);
    expect(res).toEqual({
      ok: true,
      keepMenuOpen: 'all',
      clearComposer: false,
    });
  });
});
