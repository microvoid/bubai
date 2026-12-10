import {
  LOCALE_META,
  SUPPORTED_LOCALES,
  normalizeLocale,
  type SupportedLocale,
} from '@bubai/i18n';
import type { ColorModePreference } from '../../../shared/theme/service';
import type { SlashCommandModule } from '../types';

function resolveLocaleInput(raw: string): SupportedLocale | null {
  const normalized = normalizeLocale(raw);
  if (normalized) return normalized;

  const lowered = raw.trim().toLowerCase();
  for (const code of SUPPORTED_LOCALES) {
    const meta = LOCALE_META[code];
    if (
      meta.autonym.toLowerCase() === lowered ||
      meta.englishName.toLowerCase() === lowered
    ) {
      return code;
    }
  }
  return null;
}

export const workspaceSlashCommandModule: SlashCommandModule = {
  id: 'workspace',
  commands: [
    {
      name: 'theme',
      category: 'workspace',
      visibility: 'searchable',
      priority: 400,
      icon: 'theme',
      aliases: ['dark', 'light', 'appearance'],
      keywords: [
        'theme',
        'dark',
        'light',
        'system',
        'color',
        'appearance',
        '主题',
        '暗色',
        '深色',
        '浅色',
        '亮色',
        '外观',
      ],
      titleKey: 'chat:slashCommands.theme.title',
      defaultTitle: 'Switch theme',
      descriptionKey: 'chat:slashCommands.theme.description',
      defaultDescription: 'Switch between light, dark, or system appearance',
      argHintKey: 'chat:slashCommands.theme.argHint',
      defaultArgHint: '[light | dark | system]',
      acceptsArgs: true,
      execute: (args, ctx) => {
        const rawArg = args.trim().toLowerCase();
        const invoked = ctx.invokedName?.trim().toLowerCase();

        let target: ColorModePreference | null = null;
        if (rawArg === 'dark' || rawArg === 'light' || rawArg === 'system') {
          target = rawArg;
        } else if (rawArg === 'auto') {
          target = 'system';
        } else if (!rawArg && (invoked === 'dark' || invoked === 'light')) {
          target = invoked;
        } else if (!rawArg) {
          target = ctx.colorMode === 'dark' ? 'light' : 'dark';
        }

        if (!target) {
          const message = ctx.t(
            'chat:slashCommands.theme.invalidArg',
            'Use /theme light, /theme dark, or /theme system',
          );
          ctx.notify(message, 'error');
          return { ok: false, message, clearComposer: false };
        }

        ctx.actions.setColorMode(target);
        const modeLabel =
          target === 'dark'
            ? ctx.t('chat:slashCommands.theme.modeDark', 'Dark')
            : target === 'light'
              ? ctx.t('chat:slashCommands.theme.modeLight', 'Light')
              : ctx.t('chat:slashCommands.theme.modeSystem', 'System');
        const message = ctx.t(
          'chat:slashCommands.theme.switched',
          'Theme switched to {mode}',
          { mode: modeLabel },
        );
        ctx.notify(message, 'success');
        return { ok: true, message };
      },
    },
    {
      name: 'language',
      category: 'workspace',
      visibility: 'searchable',
      priority: 410,
      icon: 'language',
      aliases: ['lang', 'locale'],
      keywords: [
        'language',
        'lang',
        'locale',
        'i18n',
        'english',
        'chinese',
        '语言',
        '切换语言',
        '中文',
        '英文',
      ],
      titleKey: 'chat:slashCommands.language.title',
      defaultTitle: 'Switch language',
      descriptionKey: 'chat:slashCommands.language.description',
      defaultDescription: 'Change interface language (e.g. en, zh-CN, ja) or open settings',
      argHintKey: 'chat:slashCommands.language.argHint',
      defaultArgHint: '[code]',
      acceptsArgs: true,
      execute: async (args, ctx) => {
        const raw = args.trim();
        if (!raw) {
          ctx.actions.openSettingsDialog();
          return { ok: true };
        }

        if (raw.toLowerCase() === 'system' || raw.toLowerCase() === 'auto') {
          await ctx.actions.setLocale('system');
          const message = ctx.t(
            'chat:slashCommands.language.switchedSystem',
            'Language set to follow system',
          );
          ctx.notify(message, 'success');
          return { ok: true, message };
        }

        const matched = resolveLocaleInput(raw);
        if (!matched) {
          const message = ctx.t(
            'chat:slashCommands.language.invalidArg',
            'Unsupported language "{code}". Supported: {supported}',
            { code: raw, supported: SUPPORTED_LOCALES.join(', ') },
          );
          ctx.notify(message, 'error');
          return { ok: false, message, clearComposer: false };
        }

        await ctx.actions.setLocale(matched);
        const message = ctx.t(
          'chat:slashCommands.language.switched',
          'Language switched to {language}',
          { language: LOCALE_META[matched].autonym },
        );
        ctx.notify(message, 'success');
        return { ok: true, message };
      },
    },
    {
      name: 'settings',
      category: 'workspace',
      visibility: 'searchable',
      priority: 420,
      icon: 'preferences',
      aliases: ['preferences', 'prefs'],
      keywords: ['settings', 'preferences', 'config', 'notifications', '设置', '偏好设置'],
      titleKey: 'chat:slashCommands.settings.title',
      defaultTitle: 'Settings',
      descriptionKey: 'chat:slashCommands.settings.description',
      defaultDescription: 'Open application preferences and settings',
      execute: (_args, ctx) => {
        ctx.actions.openSettingsDialog();
        return { ok: true };
      },
    },
    {
      name: 'profile',
      category: 'workspace',
      visibility: 'searchable',
      priority: 430,
      icon: 'profile',
      aliases: ['account'],
      keywords: ['profile', 'account', 'avatar', 'user', '个人资料', '账号', '头像'],
      titleKey: 'chat:slashCommands.profile.title',
      defaultTitle: 'Profile & account',
      descriptionKey: 'chat:slashCommands.profile.description',
      defaultDescription: 'Edit your profile and account settings',
      execute: (_args, ctx) => {
        ctx.actions.openProfileDialog();
        return { ok: true };
      },
    },
    {
      name: 'new-workspace',
      category: 'workspace',
      visibility: 'searchable',
      priority: 440,
      icon: 'workspace-plus',
      aliases: ['new-community', 'new-org'],
      keywords: [
        'workspace',
        'community',
        'organization',
        'org',
        'create',
        '新建工作区',
        '新建社区',
        '创建团队',
      ],
      titleKey: 'chat:slashCommands.newWorkspace.title',
      defaultTitle: 'New workspace',
      descriptionKey: 'chat:slashCommands.newWorkspace.description',
      defaultDescription: 'Create a new workspace community',
      execute: (_args, ctx) => {
        ctx.actions.openCreateWorkspaceDialog();
        return { ok: true };
      },
    },
    {
      name: 'new-local-agent',
      category: 'workspace',
      visibility: 'searchable',
      priority: 450,
      icon: 'local-agent',
      aliases: ['add-agent', 'local-agent'],
      keywords: [
        'agent',
        'local',
        'desktop',
        'cli',
        'bot',
        '本地智能体',
        '新建智能体',
        '添加Agent',
      ],
      titleKey: 'chat:slashCommands.newLocalAgent.title',
      defaultTitle: 'New local agent',
      descriptionKey: 'chat:slashCommands.newLocalAgent.description',
      defaultDescription: 'Launch the local desktop agent setup wizard',
      when: (ctx) => ctx.isDesktop,
      execute: (_args, ctx) => {
        ctx.actions.openNewLocalAgentWizard();
        return { ok: true };
      },
    },
    {
      name: 'help',
      category: 'workspace',
      visibility: 'searchable',
      priority: 460,
      icon: 'help',
      aliases: ['?', 'commands'],
      keywords: ['help', 'commands', 'all', 'shortcuts', '帮助', '全部命令', '命令列表', '指令'],
      titleKey: 'chat:slashCommands.help.title',
      defaultTitle: 'All commands',
      descriptionKey: 'chat:slashCommands.help.description',
      defaultDescription: 'Show every available slash command in this menu',
      execute: () => ({
        ok: true,
        keepMenuOpen: 'all',
        clearComposer: false,
      }),
    },
  ],
};
