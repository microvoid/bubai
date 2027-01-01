import { describe, expect, test } from 'bun:test';
import {
  BUILTIN_WORKSHOP_PLUGINS,
  DEFAULT_SITE_DB_POLICY,
  evaluateSiteSecurityWarnings,
  formatSiteSecurityWarning,
  isSitePluginAllowedForBot,
  normalizeSiteDbPolicy,
  normalizeSitePluginConfig,
  pluginRequiresEndpointUrl,
  resolveBotTemplateStatus,
  resolveRemoteBotStatus,
  resolveSiteTableRule,
  validateWorkshopManifest,
  type WorkshopRuntimeConnectionStatus,
  type WorkshopStatusInstallation,
} from './index.js';
import { proactivePostInstructions } from '../runtimes/cli/attachments.js';

function makeInstallation(
  overrides: Partial<WorkshopStatusInstallation> = {},
): WorkshopStatusInstallation {
  return {
    id: 'inst_1',
    name: '即梦创作助手',
    kind: 'bot-template',
    botId: null,
    endpointUrl: null,
    transportMode: 'cli',
    status: 'active',
    lastError: null,
    lastTestedAt: null,
    ...overrides,
  };
}

describe('Workshop manifest validation & builtins', () => {
  test('all builtin plugins pass validateWorkshopManifest and declare icon glyph/tone', () => {
    expect(BUILTIN_WORKSHOP_PLUGINS.length).toBeGreaterThan(0);
    for (const plugin of BUILTIN_WORKSHOP_PLUGINS) {
      const result = validateWorkshopManifest(plugin);
      expect(result.ok).toBe(true);
      expect(plugin.icon?.glyph).toBeDefined();
      expect(plugin.icon?.tone).toBeDefined();
    }
  });

  test('validateWorkshopManifest preserves valid onboarding examples and strips empty ones', () => {
    const res = validateWorkshopManifest({
      id: 'community.demo',
      version: '1.0.0',
      kind: 'bot-template',
      name: 'Demo Bot',
      tagline: 'Demo',
      onboarding: {
        examples: [
          { label: '  Say hi  ', prompt: '  Hello world  ' },
          { label: '', prompt: 'missing label' },
          { label: 'missing prompt', prompt: '   ' },
        ],
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest.onboarding?.examples).toEqual([
        { label: 'Say hi', prompt: 'Hello world' },
      ]);
    }
  });

  test('feishu bridge explicitly declares requiresEndpointUrl: false and long_connection schema fields', () => {
    const feishu = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.feishu-bridge');
    expect(feishu).toBeDefined();
    expect(pluginRequiresEndpointUrl(feishu?.spec)).toBe(false);
    expect(feishu?.tagline).toContain('长连接');
    expect(feishu?.description).toContain('Webhook');

    const props = feishu?.configSchema.properties;
    expect(props?.connectionMode).toMatchObject({
      type: 'string',
      enum: ['long_connection', 'webhook'],
      default: 'long_connection',
      'x-enum-labels': {
        long_connection: '长连接 (WebSocket · 内网推荐)',
        webhook: 'Webhook 回调 (需公网 HTTPS)',
      },
    });
    expect(props?.targetChannelId).toMatchObject({
      type: 'string',
      'x-group': 'advanced',
    });
    expect(props?.targetChannelId?.description).toContain('留空则隔离在插件内管理（推荐）');
    expect(props?.allowNewChatsByDefault).toMatchObject({
      type: 'boolean',
      default: true,
      'x-group': 'advanced',
    });
    expect(props?.groupTrigger).toMatchObject({
      type: 'string',
      enum: ['mention', 'thread_no_mention', 'all'],
      default: 'mention',
      'x-group': 'advanced',
    });
    expect(props?.replyMode).toMatchObject({
      type: 'string',
      enum: ['interactive_card', 'plain_text'],
      default: 'interactive_card',
      'x-group': 'advanced',
    });
    expect(props?.replyTarget).toMatchObject({
      type: 'string',
      enum: ['thread', 'reply_quote', 'chat'],
      default: 'thread',
      'x-group': 'advanced',
    });
    expect(props?.contextHistoryLimit).toMatchObject({
      type: 'integer',
      default: 15,
      'x-group': 'advanced',
    });
    expect(props?.threadIsolation).toMatchObject({
      type: 'string',
      enum: ['auto', 'channel'],
      default: 'auto',
      'x-group': 'advanced',
    });
    expect(props?.verificationToken?.['x-group']).toBe('advanced');
    expect(props?.verificationToken?.description).toContain('Webhook');
    expect(props?.encryptKey?.['x-group']).toBe('advanced');
    expect(props?.encryptKey?.description).toContain('Webhook');
  });

  test('dreamina-cli and libtv-cli omit fixed timeoutMs and include async polling guidance', () => {
    for (const id of ['bub.dreamina-cli', 'bub.libtv-cli']) {
      const plugin = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === id);
      expect(plugin).toBeDefined();
      expect(plugin?.kind).toBe('bot-template');
      const defaults = plugin?.spec.defaults as { timeoutMs?: number } | undefined;
      const hydration = plugin?.spec.hydration as { instructionsTemplate?: string } | undefined;
      expect(defaults?.timeoutMs).toBeUndefined();
      const instructions = hydration?.instructionsTemplate ?? '';
      expect(instructions).toContain('bub schedule add');
      expect(instructions).toContain('bub schedule remove');
      expect(instructions).toContain('bub chat post');
    }
  });
});

describe('Workshop status resolution', () => {
  test('bot-template returns pending when no matching agent exists', () => {
    const res = resolveBotTemplateStatus(makeInstallation(), []);
    expect(res.state).toBe('pending');
    expect(res.label).toBe('Needs Desktop');
    expect(res.detail).toBe('Open in BubAI Desktop to activate');
    expect(res.matchedAgent).toBeNull();
  });

  test('bot-template returns active when matched agent is online', () => {
    const res = resolveBotTemplateStatus(makeInstallation({ botId: 'bot_1' }), [
      { id: 'bot_1', name: '即梦创作助手', status: 'online' },
    ]);
    expect(res.state).toBe('active');
    expect(res.matchedAgent?.id).toBe('bot_1');
  });

  test('bot-template returns offline when matched agent is offline', () => {
    const res = resolveBotTemplateStatus(makeInstallation(), [
      { id: 'bot_1', name: '即梦创作助手', status: 'offline' },
    ]);
    expect(res.state).toBe('offline');
    expect(res.label).toBe('Offline');
    expect(res.detail).toBe('Open BubAI Desktop to reconnect');
    expect(res.matchedAgent?.id).toBe('bot_1');
  });

  test('remote-bot returns pending when outbound endpointUrl is required and missing', () => {
    const res = resolveRemoteBotStatus(
      makeInstallation({ kind: 'remote-bot', transportMode: 'webhook', endpointUrl: null }),
      { spec: { transport: 'webhook' } },
    );
    expect(res.state).toBe('pending');
    expect(res.label).toBe('Needs endpoint');
  });

  test('inbound-only remote-bot returns pending until tested or delivery arrives', () => {
    const inst = makeInstallation({
      kind: 'remote-bot',
      transportMode: 'webhook',
      endpointUrl: null,
      lastTestedAt: null,
    });
    const spec = { spec: { transport: 'webhook', requiresEndpointUrl: false } };

    expect(resolveRemoteBotStatus(inst, spec, { deliveryCount: 0 }).state).toBe('pending');
    expect(resolveRemoteBotStatus({ ...inst, deliveryCount: 2 }, spec).state).toBe('active');
    expect(resolveRemoteBotStatus(inst, spec, { deliveryCount: 1 }).state).toBe('active');
    expect(
      resolveRemoteBotStatus({ ...inst, lastTestedAt: '2026-12-06T00:00:00Z' }, spec).state,
    ).toBe('active');
  });

  test('remote-bot returns degraded when status is degraded', () => {
    const res = resolveRemoteBotStatus(
      makeInstallation({
        kind: 'remote-bot',
        status: 'degraded',
        lastError: 'HTTP 502',
      }),
      { spec: { transport: 'webhook' } },
    );
    expect(res.state).toBe('degraded');
    expect(res.detail).toBe('HTTP 502');
  });

  test('feishu_ws transport resolves status from enabled flag and runtimeConnection', () => {
    const base = makeInstallation({
      kind: 'remote-bot',
      transportMode: 'feishu_ws',
      endpointUrl: null,
      enabled: true,
    });
    const spec = { spec: { transport: 'webhook', requiresEndpointUrl: false } };

    expect(resolveRemoteBotStatus({ ...base, enabled: false }, spec)).toEqual({
      state: 'offline',
      label: 'Disabled',
      detail: 'Long connection paused',
    });

    const connected: WorkshopRuntimeConnectionStatus = {
      mode: 'long_connection',
      state: 'connected',
      connectedAt: '2026-12-08T00:00:00Z',
    };
    expect(resolveRemoteBotStatus({ ...base, runtimeConnection: connected }, spec)).toEqual({
      state: 'active',
      label: 'Connected',
      detail: 'Feishu WebSocket long connection active',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          runtimeConnection: { mode: 'long_connection', state: 'connecting' },
        },
        spec,
      ),
    ).toEqual({
      state: 'pending',
      label: 'Connecting',
      detail: 'Connecting to Feishu WebSocket…',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          runtimeConnection: {
            mode: 'long_connection',
            state: 'reconnecting',
            lastError: 'Temporary disconnect',
          },
        },
        spec,
      ),
    ).toEqual({
      state: 'pending',
      label: 'Connecting',
      detail: 'Temporary disconnect',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          runtimeConnection: {
            mode: 'long_connection',
            state: 'error',
            lastError: 'Invalid app secret',
          },
        },
        spec,
      ),
    ).toEqual({
      state: 'degraded',
      label: 'Degraded',
      detail: 'Invalid app secret',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          status: 'degraded',
          lastError: 'Last test failed',
          runtimeConnection: null,
        },
        spec,
      ),
    ).toEqual({
      state: 'degraded',
      label: 'Degraded',
      detail: 'Last test failed',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          runtimeConnection: null,
        },
        spec,
      ),
    ).toEqual({
      state: 'pending',
      label: 'Connecting',
      detail: 'Starting Feishu WebSocket long connection…',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          config: {},
          secrets: [],
          runtimeConnection: null,
        },
        spec,
      ),
    ).toEqual({
      state: 'pending',
      label: 'Needs setup',
      detail: 'Add Feishu App ID & App Secret to connect',
    });

    expect(
      resolveRemoteBotStatus(
        {
          ...base,
          config: { appId: 'cli_a123' },
          secrets: [{ key: 'appSecret' }],
          runtimeConnection: {
            mode: 'long_connection',
            state: 'disconnected',
          },
        },
        spec,
      ),
    ).toEqual({
      state: 'offline',
      label: 'Disconnected',
      detail: 'Feishu WebSocket long connection is disconnected',
    });
  });

  test('bub.site builtin plugin normalizes config, bot scopes, and strips unsafe sqlite_* table policies', () => {
    const manifest = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.site');
    expect(manifest).toBeDefined();
    expect(manifest?.supportTier).toBe('tier1');
    expect(manifest?.spec.singletonWorkspaceScope).toBe(true);
    expect(manifest?.spec.consumesMemberSeat).toBe(false);

    const cfg = normalizeSitePluginConfig({
      scope: 'selected_bots',
      botIds: ['bot-a', 'bot-a', ''],
      defaultVisibility: 'link',
      maxSites: 999,
      maxDbSizeMb: 0,
    });
    expect(cfg).toEqual({
      scope: 'selected_bots',
      botIds: ['bot-a'],
      defaultVisibility: 'link',
      maxSites: 200,
      maxDbSizeMb: 1,
    });
    expect(normalizeSitePluginConfig({ defaultVisibility: 'public' }).defaultVisibility).toBe('public');
    expect(manifest?.configSchema.properties?.defaultVisibility?.enum).toEqual([
      'private',
      'workspace',
      'link',
      'public',
    ]);
    expect(isSitePluginAllowedForBot(cfg, 'bot-a')).toBe(true);
    expect(isSitePluginAllowedForBot(cfg, 'bot-b')).toBe(false);

    const dbPolicy = normalizeSiteDbPolicy({
      defaultRead: true,
      tables: {
        items: ['read', 'insert', 'drop' as never],
        sqlite_master: ['read', 'delete'],
        'bad;table': ['read'],
      },
      queries: {
        top_items: 'SELECT * FROM items LIMIT 10',
        'bad name': 'SELECT 1',
      },
    });
    expect(dbPolicy.tables).toEqual({ items: ['read', 'insert'] });
    expect(dbPolicy.queries).toEqual({
      top_items: { sql: 'SELECT * FROM items LIMIT 10', readonly: true },
    });

    const rlsPolicy = normalizeSiteDbPolicy({
      defaultRead: false,
      tables: {
        ideas: {
          ownerColumn: 'owner_id',
          read: 'all',
          insert: 'member',
          update: 'owner',
          delete: 'owner',
          writableColumns: ['title', 'detail', 'sqlite_bad', 'bad;col', 'title'],
        },
        bad_owner: {
          ownerColumn: 'sqlite_master',
          read: 'none',
        },
      },
      queries: {
        upvote: {
          sql: 'INSERT OR IGNORE INTO votes (idea_id, user_id) VALUES (?, $auth.uid)',
          readonly: false,
          allow: 'member',
        },
      },
    });
    expect(rlsPolicy.tables).toEqual({
      ideas: {
        ownerColumn: 'owner_id',
        read: 'all',
        insert: 'member',
        update: 'owner',
        delete: 'owner',
        writableColumns: ['title', 'detail'],
      },
      bad_owner: {
        read: 'none',
      },
    });
    expect(rlsPolicy.queries.upvote).toEqual({
      sql: 'INSERT OR IGNORE INTO votes (idea_id, user_id) VALUES (?, $auth.uid)',
      readonly: false,
      allow: 'member',
    });

    // Secure-by-default: omitted defaultRead is ALWAYS false (deny-by-default)
    expect(DEFAULT_SITE_DB_POLICY.defaultRead).toBe(false);
    expect(normalizeSiteDbPolicy(null).defaultRead).toBe(false);
    expect(normalizeSiteDbPolicy('{}').defaultRead).toBe(false);
    const writeOnlyFormPolicy = normalizeSiteDbPolicy({
      tables: {
        submissions: {
          ownerColumn: 'owner_id',
          insert: 'all',
          writableColumns: ['name', 'email'],
        },
      },
    });
    expect(writeOnlyFormPolicy.defaultRead).toBe(false);
    expect(resolveSiteTableRule(writeOnlyFormPolicy, 'submissions').read).toBe('none');
    expect(resolveSiteTableRule(writeOnlyFormPolicy, 'undeclared').read).toBe('none');

    // Safe public form & workspace/private sites emit 0 security warnings
    expect(evaluateSiteSecurityWarnings('public', writeOnlyFormPolicy)).toEqual([]);
    expect(evaluateSiteSecurityWarnings('link', writeOnlyFormPolicy)).toEqual([]);
    expect(evaluateSiteSecurityWarnings('workspace', dbPolicy)).toEqual([]);
    expect(evaluateSiteSecurityWarnings('private', dbPolicy)).toEqual([]);

    // Risky public/link policies emit exact high/medium warnings
    const riskyPolicy = normalizeSiteDbPolicy({
      defaultRead: true,
      tables: {
        submissions: ['read', 'insert'],
        ideas: ['read', 'insert', 'update', 'delete'],
        catalog: { read: 'all' },
      },
    });
    const warnings = evaluateSiteSecurityWarnings('public', riskyPolicy);
    expect(warnings.map((w) => [w.code, w.severity, w.targets])).toEqual([
      ['EXTERNAL_DEFAULT_READ', 'high', []],
      ['EXTERNAL_PUBLIC_FORM_READ', 'high', ['ideas', 'submissions']],
      ['EXTERNAL_ANON_MUTATION', 'high', ['ideas']],
      ['EXTERNAL_PUBLIC_TABLE_READ', 'medium', ['catalog']],
      ['EXTERNAL_ANON_UNRESTRICTED_INSERT', 'medium', ['ideas', 'submissions']],
    ]);
    expect(formatSiteSecurityWarning(warnings[0]!)).toContain('defaultRead');

    // Built-in Bot prompt carries secure-by-default bub site rules
    expect(proactivePostInstructions).toContain('`db.defaultRead` is `false`');
    expect(proactivePostInstructions).toContain('writableColumns');
    expect(proactivePostInstructions).toContain('innerHTML');
  });
});
