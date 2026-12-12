import { describe, expect, test } from 'bun:test';
import {
  ALL_LOCALE_RESOURCES,
  BubaiPluralRulesPolyfill,
  DEFAULT_LOCALE,
  I18N_NAMESPACES,
  LOCALE_LOADERS,
  LOCALE_META,
  SUPPORTED_LOCALES,
  createBubaiI18n,
  ensureIntlPluralRulesPolyfill,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  formatTime,
  getDesktopLabels,
  getLocaleResources,
  isSupportedLocale,
  loadLocaleResources,
  normalizeLocale,
  parseAcceptLanguage,
  resolveLocale,
  translateServer,
} from './index.js';

describe('locale constants & metadata', () => {
  test('exports 10 supported locales and 7 namespaces', () => {
    expect(SUPPORTED_LOCALES).toEqual([
      'en',
      'zh-CN',
      'zh-TW',
      'ja',
      'ko',
      'es',
      'fr',
      'de',
      'pt-BR',
      'ru',
    ]);
    expect(DEFAULT_LOCALE).toBe('en');
    expect(I18N_NAMESPACES).toEqual([
      'common',
      'auth',
      'chat',
      'agents',
      'settings',
      'desktop',
      'server',
    ]);
  });

  test('LOCALE_META covers every supported locale with fallback chain', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const meta = LOCALE_META[locale];
      expect(meta.code).toBe(locale);
      expect(meta.autonym.length).toBeGreaterThan(0);
      expect(meta.englishName.length).toBeGreaterThan(0);
      expect(meta.dir).toBe('ltr');
    }
    expect(LOCALE_META['zh-TW'].fallback).toEqual(['zh-CN', 'en']);
    expect(LOCALE_META['zh-CN'].fallback).toEqual(['en']);
    expect(LOCALE_META.ja.fallback).toEqual(['en']);
  });
});

describe('locale normalization & resolution', () => {
  test('isSupportedLocale checks exact supported codes', () => {
    expect(isSupportedLocale('en')).toBe(true);
    expect(isSupportedLocale('zh-CN')).toBe(true);
    expect(isSupportedLocale('pt-BR')).toBe(true);
    expect(isSupportedLocale('zh-cn')).toBe(false);
    expect(isSupportedLocale('system')).toBe(false);
    expect(isSupportedLocale(null)).toBe(false);
  });

  test('normalizeLocale maps Chinese, Portuguese, and regional variants', () => {
    expect(normalizeLocale('zh-Hans')).toBe('zh-CN');
    expect(normalizeLocale('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocale('zh_CN')).toBe('zh-CN');
    expect(normalizeLocale('zh-SG')).toBe('zh-CN');
    expect(normalizeLocale('zh')).toBe('zh-CN');

    expect(normalizeLocale('zh-Hant')).toBe('zh-TW');
    expect(normalizeLocale('zh-Hant-TW')).toBe('zh-TW');
    expect(normalizeLocale('zh-HK')).toBe('zh-TW');
    expect(normalizeLocale('zh-MO')).toBe('zh-TW');

    expect(normalizeLocale('pt')).toBe('pt-BR');
    expect(normalizeLocale('pt-PT')).toBe('pt-BR');
    expect(normalizeLocale('pt_br')).toBe('pt-BR');

    expect(normalizeLocale('en-US')).toBe('en');
    expect(normalizeLocale('ja-JP')).toBe('ja');
    expect(normalizeLocale('ko-KR')).toBe('ko');
    expect(normalizeLocale('es-MX')).toBe('es');
    expect(normalizeLocale('fr-CA')).toBe('fr');
    expect(normalizeLocale('de-AT')).toBe('de');
    expect(normalizeLocale('ru-RU')).toBe('ru');

    expect(normalizeLocale('system')).toBeNull();
    expect(normalizeLocale('ar-SA')).toBeNull();
    expect(normalizeLocale('')).toBeNull();
    expect(normalizeLocale(undefined)).toBeNull();
  });

  test('parseAcceptLanguage respects q-weights and deduplicates', () => {
    expect(
      parseAcceptLanguage('fr-CH;q=0.5, zh-HK;q=0.9, en-US;q=0.8, zh-TW;q=0.7'),
    ).toEqual(['zh-TW', 'en', 'fr']);

    expect(
      parseAcceptLanguage('ar;q=1.0, de-DE;q=0.6, pt;q=0.8, ja;q=0'),
    ).toEqual(['pt-BR', 'de']);

    expect(parseAcceptLanguage('')).toEqual([]);
    expect(parseAcceptLanguage(null)).toEqual([]);
  });

  test('resolveLocale resolves strings, arrays, and preference objects', () => {
    expect(resolveLocale('zh-HK')).toBe('zh-TW');
    expect(resolveLocale('fr;q=0.4, ko-KR;q=0.9')).toBe('ko');
    expect(resolveLocale(['system', 'ar-EG', 'pt-PT'])).toBe('pt-BR');
    expect(
      resolveLocale({
        preference: 'system',
        systemLocale: 'zh-Hans-SG',
        acceptLanguage: 'ja;q=0.9',
      }),
    ).toBe('zh-CN');
    expect(
      resolveLocale({
        preference: 'de',
        systemLocale: 'zh-CN',
      }),
    ).toBe('de');
    expect(resolveLocale('unknown-XX')).toBe('en');
  });
});

describe('resources & lazy loading', () => {
  test('getLocaleResources returns all 7 namespaces synchronously', () => {
    const zh = getLocaleResources('zh-Hans');
    for (const ns of I18N_NAMESPACES) {
      expect(zh[ns]).toBeDefined();
    }
    expect(zh).toBe(ALL_LOCALE_RESOURCES['zh-CN']);
  });

  test('loadLocaleResources dynamically imports locale bundle', async () => {
    expect(Object.keys(LOCALE_LOADERS)).toHaveLength(10);
    const loadedJa = await loadLocaleResources('ja-JP');
    expect(loadedJa.desktop.tray.tooltip).toBe(
      ALL_LOCALE_RESOURCES.ja.desktop.tray.tooltip,
    );
    expect(Object.keys(loadedJa).sort()).toEqual([...I18N_NAMESPACES].sort());
  });

  test('getDesktopLabels returns structured tray & menu labels', () => {
    const enLabels = getDesktopLabels('en');
    const zhLabels = getDesktopLabels('zh-CN');
    expect(enLabels.tray.quit).toBe('Quit BubAI');
    expect(enLabels.menu.closeWindow).toBe('Close Window');
    expect(zhLabels.tray.quit).not.toBe(enLabels.tray.quit);
    expect(zhLabels.menu.edit.length).toBeGreaterThan(0);
  });
});

describe('createBubaiI18n, ICU plurals & fallback chains', () => {
  test('formats ICU plurals accurately for en, ru, and zh-CN', () => {
    const enI18n = createBubaiI18n({ locale: 'en', defaultNS: 'server' });
    expect(enI18n.t('email.link.expiry', { minutes: 1 })).toContain('1 minute.');
    expect(enI18n.t('email.link.expiry', { minutes: 5 })).toContain('5 minutes.');

    const ruI18n = createBubaiI18n({ locale: 'ru', defaultNS: 'server' });
    expect(ruI18n.t('email.link.expiry', { minutes: 1 })).toContain('1 минуту');
    expect(ruI18n.t('email.link.expiry', { minutes: 2 })).toContain('2 минуты');
    expect(ruI18n.t('email.link.expiry', { minutes: 5 })).toContain('5 минут');
    expect(ruI18n.t('email.link.expiry', { minutes: 21 })).toContain('21 минуту');

    const zhI18n = createBubaiI18n({ locale: 'zh-CN', defaultNS: 'server' });
    expect(zhI18n.t('email.link.expiry', { minutes: 1 })).toContain('1 分钟');
    expect(zhI18n.t('email.link.expiry', { minutes: 10 })).toContain('10 分钟');
  });

  test('follows zh-TW -> zh-CN -> en fallback chain', () => {
    const i18n = createBubaiI18n({
      locale: 'zh-TW',
      defaultNS: 'common',
      resources: {
        'zh-TW': { common: { onlyTw: '繁體專屬' } },
        'zh-CN': { common: { onlyCn: '简体回退' } },
        en: { common: { onlyEn: 'English fallback' } },
      },
    });

    expect(i18n.t('onlyTw')).toBe('繁體專屬');
    expect(i18n.t('onlyCn')).toBe('简体回退');
    expect(i18n.t('onlyEn')).toBe('English fallback');
  });

  test('follows non-zh-TW locale -> en fallback chain', () => {
    const i18n = createBubaiI18n({
      locale: 'ja',
      defaultNS: 'common',
      resources: {
        ja: { common: { onlyJa: '日本語のみ' } },
        'zh-CN': { common: { onlyCn: '不应命中简体' } },
        en: { common: { onlyEn: 'English fallback', onlyCn: 'English value' } },
      },
    });

    expect(i18n.t('onlyJa')).toBe('日本語のみ');
    expect(i18n.t('onlyEn')).toBe('English fallback');
    expect(i18n.t('onlyCn')).toBe('English value');
  });

  test('renders home promptDialog ICU templates cleanly across all 10 locales', () => {
    const autoParams = {
      serverUrl: 'https://bubai.app',
      permission: 'workspace-write',
      installCmd: 'curl -fsSL https://bubai.app/install.sh | bash -s -- --cwd "$PWD" --permission workspace-write --yes',
      setupCmd: 'bub setup --cwd "$PWD" --permission workspace-write --yes',
      statusCmd: 'bub status',
      docsLlmsUrl: 'https://docs.bubai.app/llms.txt',
      workspaceUrl: 'https://bubai.app/app',
    };
    const specificParams = {
      cliName: 'Claude Code',
      cliBinary: 'claude',
      ...autoParams,
      installCmd: 'curl -fsSL https://bubai.app/install.sh | bash -s -- --cli claude --cwd "$PWD" --permission read-only --yes',
      setupCmd: 'bub setup --cli claude --cwd "$PWD" --permission read-only --yes',
      permission: 'read-only',
    };

    for (const locale of SUPPORTED_LOCALES) {
      const i18n = createBubaiI18n({ locale, defaultNS: 'common' });

      const autoPrompt = i18n.t('common:home.promptDialog.promptAuto', autoParams);
      for (const value of Object.values(autoParams)) {
        expect(autoPrompt).toContain(value);
      }
      expect(autoPrompt).not.toMatch(/[{}]/);

      const specificPrompt = i18n.t('common:home.promptDialog.promptSpecific', specificParams);
      for (const value of Object.values(specificParams)) {
        expect(specificPrompt).toContain(value);
      }
      expect(specificPrompt.split('`claude`').length - 1).toBe(2);
      expect(specificPrompt).not.toMatch(/[{}]/);

      if (locale === 'fr') {
        expect(autoPrompt).toContain('l’autorisation');
        expect(autoPrompt).toContain('S’il');
        expect(autoPrompt).toContain('l’installateur');
        expect(autoPrompt).toContain('n’utilisez');
        expect(autoPrompt).toContain('l’espace de travail');
        expect(specificPrompt).toContain('l’autorisation');
        expect(specificPrompt).toContain('l’espace de travail');
      }
    }
  });

  test('renders common:a11y ICU templates cleanly across all 10 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const i18n = createBubaiI18n({ locale, defaultNS: 'common' });

      const react = i18n.t('common:a11y.reactWithEmoji', { emoji: '👍' });
      expect(react).toContain('👍');
      expect(react).not.toMatch(/[{}]/);

      for (const count of [1, 2, 5]) {
        const pill = i18n.t('common:a11y.reactionPill', { emoji: '🔥', count });
        expect(pill).toContain('🔥');
        expect(pill).toContain(String(count));
        expect(pill).not.toMatch(/[{}]/);
      }

      for (const count of [0, 1, 2, 5]) {
        const unread = i18n.t('common:a11y.unreadActivityCount', { count });
        expect(unread.length).toBeGreaterThan(0);
        if (count > 0) expect(unread).toContain(String(count));
        expect(unread).not.toMatch(/[{}]/);
      }

      const lightbox = i18n.t('common:a11y.lightboxImageOf', {
        current: 2,
        total: 5,
      });
      expect(lightbox).toContain('2');
      expect(lightbox).toContain('5');
      expect(lightbox).not.toMatch(/[{}]/);

      if (locale === 'fr') {
        expect(i18n.t('common:a11y.workspaceNavigation')).toContain('l’espace de travail');
        expect(i18n.t('common:a11y.repositionAvatar')).toContain('l’avatar');
      }
    }

    const ru = createBubaiI18n({ locale: 'ru', defaultNS: 'common' });
    expect(ru.t('common:a11y.unreadActivityCount', { count: 1 })).toBe('1 непрочитанное событие');
    expect(ru.t('common:a11y.unreadActivityCount', { count: 2 })).toBe('2 непрочитанных события');
    expect(ru.t('common:a11y.unreadActivityCount', { count: 5 })).toBe('5 непрочитанных событий');
    expect(ru.t('common:a11y.reactionPill', { emoji: '👍', count: 1 })).toBe('👍, 1 реакция');
    expect(ru.t('common:a11y.reactionPill', { emoji: '👍', count: 2 })).toBe('👍, 2 реакции');
    expect(ru.t('common:a11y.reactionPill', { emoji: '👍', count: 5 })).toBe('👍, 5 реакций');
  });

  test('renders agents:progress v2 ICU templates cleanly across all 10 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const i18n = createBubaiI18n({ locale, defaultNS: 'agents' });

      for (const count of [1, 2, 5, 21]) {
        const subtasks = i18n.t('agents:progress.trace.subtasksCount', { count });
        expect(subtasks).toContain(String(count));
        expect(subtasks).not.toMatch(/[{}]/);

        const details = i18n.t('agents:progress.trace.detailsToggle', { count });
        expect(details).toContain(String(count));
        expect(details).not.toMatch(/[{}]/);
      }

      const stepAria = i18n.t('agents:progress.trace.expandStepAria', {
        label: 'Read package.json',
      });
      expect(stepAria).toContain('Read package.json');
      expect(stepAria).not.toMatch(/[{}]/);

      const delegationAria = i18n.t('agents:progress.delegation.expandAria', {
        actor: 'dev-bot',
      });
      expect(delegationAria).toContain('dev-bot');
      expect(delegationAria).not.toMatch(/[{}]/);

      for (const key of [
        'agents:progress.trace.expandAll',
        'agents:progress.trace.collapseAll',
        'agents:progress.trace.copyDetail',
        'agents:progress.trace.copiedDetail',
        'agents:progress.trace.expandNarrativeAria',
        'agents:progress.delegation.resultLabel',
        'agents:progress.delegation.runningFallback',
      ]) {
        const val = i18n.t(key);
        expect(val.trim().length).toBeGreaterThan(0);
        expect(val).not.toMatch(/[{}]/);
      }

      if (locale === 'fr') {
        expect(i18n.t('agents:progress.trace.detailsToggle', { count: 1 })).toBe(
          'Détails d’exécution · 1 étape',
        );
        expect(i18n.t('agents:progress.trace.detailsToggle', { count: 3 })).toBe(
          'Détails d’exécution · 3 étapes',
        );
        expect(i18n.t('agents:progress.trace.subtasksCount', { count: 1 })).toBe(
          '1 sous-tâche',
        );
        expect(i18n.t('agents:progress.trace.subtasksCount', { count: 2 })).toBe(
          '2 sous-tâches',
        );
      }
    }

    const ru = createBubaiI18n({ locale: 'ru', defaultNS: 'agents' });
    expect(ru.t('agents:progress.trace.subtasksCount', { count: 1 })).toBe('1 подзадача');
    expect(ru.t('agents:progress.trace.subtasksCount', { count: 2 })).toBe('2 подзадачи');
    expect(ru.t('agents:progress.trace.subtasksCount', { count: 5 })).toBe('5 подзадач');
    expect(ru.t('agents:progress.trace.subtasksCount', { count: 21 })).toBe('21 подзадача');
    expect(ru.t('agents:progress.trace.detailsToggle', { count: 1 })).toBe(
      'Детали выполнения · 1 шаг',
    );
    expect(ru.t('agents:progress.trace.detailsToggle', { count: 2 })).toBe(
      'Детали выполнения · 2 шага',
    );
    expect(ru.t('agents:progress.trace.detailsToggle', { count: 5 })).toBe(
      'Детали выполнения · 5 шагов',
    );
    expect(ru.t('agents:progress.trace.detailsToggle', { count: 21 })).toBe(
      'Детали выполнения · 21 шаг',
    );

    const zhCN = createBubaiI18n({ locale: 'zh-CN', defaultNS: 'agents' });
    expect(zhCN.t('agents:progress.trace.subtasksCount', { count: 2 })).toBe('2 个子任务');
    expect(zhCN.t('agents:progress.trace.detailsToggle', { count: 3 })).toBe('执行细节 · 3 步');
    expect(zhCN.t('agents:progress.delegation.resultLabel')).toBe('回执');

    const zhTW = createBubaiI18n({ locale: 'zh-TW', defaultNS: 'agents' });
    expect(zhTW.t('agents:progress.trace.subtasksCount', { count: 2 })).toBe('2 個子任務');
    expect(zhTW.t('agents:progress.trace.detailsToggle', { count: 3 })).toBe('執行細節 · 3 步');
    expect(zhTW.t('agents:progress.delegation.resultLabel')).toBe('結果');
  });

  test('renders chat:message raw-thread export ICU templates cleanly across all 10 locales', () => {
    const plainKeys = [
      'chat:message.copyRawThread',
      'chat:message.copyingRawThread',
      'chat:message.rawThreadCopied',
      'chat:message.downloadRawThread',
      'chat:message.downloadingRawThread',
      'chat:message.rawThreadErrorBotOffline',
      'chat:message.rawThreadErrorSessionNotFound',
      'chat:message.rawThreadErrorUnsupportedRuntime',
      'chat:message.rawThreadErrorForbidden',
      'chat:message.rawThreadErrorCliUpgradeRequired',
      'chat:message.rawThreadErrorPayloadTooLarge',
      'chat:message.rawThreadErrorTimeout',
      'chat:message.rawThreadErrorNotAgentMessage',
      'chat:message.rawThreadErrorInvalidSession',
      'chat:message.rawThreadErrorFailed',
    ] as const;

    const filename = 'codex-thread-01a264bb.json';

    for (const locale of SUPPORTED_LOCALES) {
      const i18n = createBubaiI18n({ locale, defaultNS: 'chat' });

      for (const key of plainKeys) {
        const value = i18n.t(key);
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toMatch(/[{}]/);
        expect(value).not.toContain("'");
      }

      const downloaded = i18n.t('chat:message.rawThreadDownloaded', { filename });
      expect(downloaded).toContain(filename);
      expect(downloaded).not.toMatch(/[{}]/);

      const fallback = i18n.t('chat:message.rawThreadDownloadedFallback', { filename });
      expect(fallback).toContain(filename);
      expect(fallback).not.toMatch(/[{}]/);

      if (locale === 'fr') {
        expect(i18n.t('chat:message.rawThreadErrorBotOffline')).toContain('L’agent');
        expect(i18n.t('chat:message.rawThreadErrorForbidden')).toContain('l’espace de travail');
        expect(i18n.t('chat:message.rawThreadErrorFailed')).toContain('d’exporter');
      }
    }
  });
});

describe('translateServer', () => {
  test('uses server namespace by default and supports ns:key syntax', () => {
    expect(
      translateServer('en', 'email.otp.signIn.subject', { otp: '123456' }),
    ).toBe('123456 is your BubAI sign-in code');

    expect(
      translateServer('zh-Hans', 'email.otp.signIn.subject', { otp: '654321' }),
    ).toBe('654321 是你的 BubAI 登录验证码');

    expect(translateServer('en', 'desktop:tray.quit')).toBe('Quit BubAI');
    expect(translateServer('ru', 'errors.UNAUTHORIZED')).toBe(
      ALL_LOCALE_RESOURCES.ru.server.errors.UNAUTHORIZED,
    );
  });
});

describe('Intl formatters', () => {
  const sampleDate = new Date('2026-06-15T14:30:00.000Z');

  test('formatDateTime and formatTime respect locale and handle invalid dates', () => {
    const enDt = formatDateTime('en', sampleDate, {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    const zhDt = formatDateTime('zh-CN', sampleDate, {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    expect(enDt).toContain('2026');
    expect(zhDt).toContain('2026');
    expect(enDt).not.toBe(zhDt);

    const enTime = formatTime('en', sampleDate, {
      timeZone: 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    expect(enTime).toBe('14:30');

    expect(formatDateTime('en', 'not-a-date')).toBe('');
    expect(formatTime('en', Number.NaN)).toBe('');
  });

  test('formatRelativeTime supports timestamps and explicit units', () => {
    const now = new Date('2026-06-15T14:30:00.000Z');
    const fiveMinAgo = new Date('2026-06-15T14:25:00.000Z');
    expect(formatRelativeTime('en', fiveMinAgo, { now })).toBe('5 minutes ago');
    expect(formatRelativeTime('zh-CN', fiveMinAgo, { now })).toBe('5分钟前');
    expect(formatRelativeTime('en', -2, { unit: 'day' })).toBe('2 days ago');
    expect(formatRelativeTime('en', 'invalid')).toBe('');
  });

  test('formatNumber formats numbers according to locale', () => {
    expect(formatNumber('en', 1234567.89)).toBe('1,234,567.89');
    expect(formatNumber('de', 1234567.89)).toBe('1.234.567,89');
  });
});

describe('Intl.PluralRules polyfill (Hermes fallback)', () => {
  test('covers CLDR cardinal plural rules and resolvedOptions across all 10 locales', () => {
    for (const loc of ['zh-CN', 'zh-TW', 'ja', 'ko']) {
      const pr = new BubaiPluralRulesPolyfill(loc);
      expect(pr.select(0)).toBe('other');
      expect(pr.select(1)).toBe('other');
      expect(pr.select(4)).toBe('other');
      expect(pr.resolvedOptions().locale).toBe(loc);
      expect(pr.resolvedOptions().pluralCategories).toEqual(['other']);
    }

    for (const loc of ['en', 'de', 'es', 'pt-BR']) {
      const pr = new BubaiPluralRulesPolyfill(loc);
      expect(pr.select(0)).toBe('other');
      expect(pr.select(1)).toBe('one');
      expect(pr.select(4)).toBe('other');
      expect(pr.resolvedOptions().pluralCategories).toEqual(['one', 'other']);
    }

    const fr = new BubaiPluralRulesPolyfill('fr');
    expect(fr.select(0)).toBe('one');
    expect(fr.select(1)).toBe('one');
    expect(fr.select(1.5)).toBe('one');
    expect(fr.select(2)).toBe('other');

    const ru = new BubaiPluralRulesPolyfill('ru');
    expect(ru.select(1)).toBe('one');
    expect(ru.select(21)).toBe('one');
    expect(ru.select(2)).toBe('few');
    expect(ru.select(24)).toBe('few');
    expect(ru.select(0)).toBe('many');
    expect(ru.select(5)).toBe('many');
    expect(ru.select(11)).toBe('many');
    expect(ru.select(14)).toBe('many');
    expect(ru.select(1.5)).toBe('other');
    expect(ru.resolvedOptions().pluralCategories).toEqual([
      'one',
      'few',
      'many',
      'other',
    ]);
  });

  test('renders ICU plural strings cleanly when native Intl.PluralRules is absent', () => {
    const intlObj = Intl as unknown as { PluralRules?: unknown };
    const originalPluralRules = intlObj.PluralRules;
    try {
      delete intlObj.PluralRules;
      expect(typeof intlObj.PluralRules).toBe('undefined');

      const installed = ensureIntlPluralRulesPolyfill();
      expect(installed).toBe(true);
      expect(intlObj.PluralRules).toBe(BubaiPluralRulesPolyfill);

      const zhI18n = createBubaiI18n({ locale: 'zh-CN', defaultNS: 'chat' });
      expect(zhI18n.t('chat:channel.membersCount', { count: 4 })).toBe('4 位成员');
      expect(zhI18n.t('chat:channel.membersCount', { count: 0 })).toBe('暂无成员');

      const enI18n = createBubaiI18n({ locale: 'en', defaultNS: 'chat' });
      expect(enI18n.t('chat:channel.membersCount', { count: 4 })).toBe('4 members');
      expect(enI18n.t('chat:channel.membersCount', { count: 1 })).toBe('1 member');
      expect(enI18n.t('chat:channel.membersCount', { count: 0 })).toBe('No members');

      const ruI18n = createBubaiI18n({ locale: 'ru', defaultNS: 'server' });
      expect(ruI18n.t('email.link.expiry', { minutes: 1 })).toContain('1 минуту');
      expect(ruI18n.t('email.link.expiry', { minutes: 2 })).toContain('2 минуты');
      expect(ruI18n.t('email.link.expiry', { minutes: 5 })).toContain('5 минут');
    } finally {
      intlObj.PluralRules = originalPluralRules;
    }
  });
});

describe('@bubai/i18n/browser lazy entry', () => {
  test('bundles only en client namespaces (excluding server) and lazy-loads other locales on demand', async () => {
    const browserMod = await import('./browser.js');

    expect(Object.keys(browserMod.EN_CLIENT_RESOURCES).sort()).toEqual(
      [...browserMod.CLIENT_I18N_NAMESPACES].sort(),
    );
    expect('server' in browserMod.EN_CLIENT_RESOURCES).toBe(false);
    expect(Object.keys(browserMod.CLIENT_LOCALE_LOADERS)).toHaveLength(10);

    const instance = browserMod.createBrowserBubaiI18n({
      locale: 'en',
      defaultNS: 'common',
    });
    expect(instance.hasResourceBundle('en', 'common')).toBe(true);
    expect(instance.hasResourceBundle('en', 'server')).toBe(false);

    const zhResources = await browserMod.ensureBrowserLocaleLoaded(instance, 'zh-CN');
    expect(Object.keys(zhResources).sort()).toEqual(
      [...browserMod.CLIENT_I18N_NAMESPACES].sort(),
    );
    expect('server' in zhResources).toBe(false);
    expect(instance.hasResourceBundle('zh-CN', 'chat')).toBe(true);
    expect(instance.hasResourceBundle('zh-CN', 'server')).toBe(false);

    await instance.changeLanguage('zh-CN');
    expect(instance.t('chat:channel.membersCount', { count: 4 })).toBe('4 位成员');
    expect(browserMod.getDesktopLabels('zh-CN').tray.quit).toBe(
      ALL_LOCALE_RESOURCES['zh-CN'].desktop.tray.quit,
    );
    expect(browserMod.translateServer('zh-CN', 'agents:schedule.weekdays.separator')).toBe(
      ALL_LOCALE_RESOURCES['zh-CN'].agents.schedule.weekdays.separator,
    );
  });

  test('preserves zh-TW -> zh-CN -> en fallback chain, ICU plurals, and server exclusion across all 10 locales', async () => {
    const browserMod = await import('./browser.js');
    const instance = browserMod.createBrowserBubaiI18n({
      locale: 'en',
      defaultNS: 'common',
    });

    // Unloaded locale gracefully falls back to en in translateServer before load
    expect(browserMod.isClientLocaleLoaded('de')).toBe(false);
    expect(
      browserMod.translateServer('de', 'agents:schedule.interval.minutes', { count: 2 }),
    ).toBe('Every 2 minutes');

    // zh-TW falls back to zh-CN before en when zh-CN is loaded and zh-TW is not yet loaded
    await browserMod.ensureBrowserLocaleLoaded(instance, 'zh-CN');
    expect(browserMod.getDesktopLabels('zh-TW').tray.quit).toBe(
      ALL_LOCALE_RESOURCES['zh-CN'].desktop.tray.quit,
    );

    // Loading zh-TW populates zh-TW and preserves zh-TW -> zh-CN -> en missing-key fallback
    await browserMod.ensureBrowserLocaleLoaded(instance, 'zh-TW');
    await instance.changeLanguage('zh-TW');
    expect(browserMod.getDesktopLabels('zh-TW').tray.quit).toBe(
      ALL_LOCALE_RESOURCES['zh-TW'].desktop.tray.quit,
    );
    instance.addResource('zh-CN', 'common', '__browserZhFallbackOnly', '来自简体兜底');
    instance.addResource('en', 'common', '__browserZhFallbackOnly', 'From English');
    instance.addResource('en', 'common', '__browserEnFallbackOnly', 'English fallback');
    expect(instance.t('common:__browserZhFallbackOnly')).toBe('来自简体兜底');
    expect(instance.t('common:__browserEnFallbackOnly')).toBe('English fallback');

    // Verify all 10 locales load dynamically, exclude server namespace, and format ICU search shortcut
    for (const locale of SUPPORTED_LOCALES) {
      const resources = await browserMod.ensureBrowserLocaleLoaded(instance, locale);
      expect(Object.keys(resources).sort()).toEqual(
        [...browserMod.CLIENT_I18N_NAMESPACES].sort(),
      );
      expect('server' in resources).toBe(false);
      expect(instance.hasResourceBundle(locale, 'server')).toBe(false);
      await instance.changeLanguage(locale);
      expect(instance.t('chat:search.triggerLabel')).toContain('BubAI');
      expect(instance.t('chat:search.triggerTitle', { shortcut: '⌘K' })).toContain('⌘K');
    }

    // Verify Slavic ICU pluralization via browser translateServer (one/few/many)
    for (const count of [0, 1, 2, 5, 21]) {
      expect(
        browserMod.translateServer('ru', 'agents:schedule.interval.minutes', { count }),
      ).toBe(translateServer('ru', 'agents:schedule.interval.minutes', { count }));
    }

    // Verify previously unloaded locale (de) now renders localized ICU output
    expect(
      browserMod.translateServer('de', 'agents:schedule.interval.minutes', { count: 2 }),
    ).toBe(translateServer('de', 'agents:schedule.interval.minutes', { count: 2 }));
  });
});
