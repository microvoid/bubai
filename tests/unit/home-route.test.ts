import { describe, expect, test } from 'bun:test';
import {
  BUBAI_DOCS_ORIGIN,
  BUBAI_OFFICIAL_ORIGIN,
  buildCliInstallCommand,
  buildCliSetupPromptPlan,
  CLI_PROMPT_PERMISSIONS,
  CLI_PROMPT_TARGETS,
  type CliPromptPermissionMode,
  type CliPromptTargetId,
  detectDesktopPlatform,
  getBubaiDocsLlmsUrl,
  getBubaiDocsUrl,
  isHomeEnabledByEnv,
  isHomePathname,
  isLoginPathname,
  normalizeHomePathname,
  resolveBubaiServerOrigin,
  shouldRenderHomePage,
  WORKSPACE_ENTRY_PATH,
} from '../../apps/web/src/features/home/home-route';
import { parseWorkspaceRoute } from '../../apps/web/src/features/channel-navigation/workspace-route';

describe('home-route', () => {
  test('identifies root home path', () => {
    expect(isHomePathname('/')).toBe(true);
    expect(isHomePathname('///')).toBe(true);
    expect(isHomePathname('')).toBe(true);
    expect(isHomePathname('/channel/general')).toBe(false);
    expect(isHomePathname('/login')).toBe(false);
    expect(isHomePathname('/app')).toBe(false);
  });

  test('identifies login path', () => {
    expect(isLoginPathname('/login')).toBe(true);
    expect(isLoginPathname('/login/')).toBe(true);
    expect(isLoginPathname('/')).toBe(false);
    expect(isLoginPathname('/channel/login')).toBe(false);
  });

  test('normalizes pathnames and maps /app into workspace message entry', () => {
    expect(normalizeHomePathname('/app/')).toBe(WORKSPACE_ENTRY_PATH);
    expect(normalizeHomePathname('/')).toBe('/');
    expect(normalizeHomePathname('')).toBe('/');
    expect(parseWorkspaceRoute({ pathname: WORKSPACE_ENTRY_PATH, search: '' })).toEqual({
      page: 'messages',
      channelId: null,
      messageId: null,
      agentId: null,
    });
  });

  test('resolves official BubAI docs URL by locale', () => {
    expect(BUBAI_DOCS_ORIGIN).toBe('https://docs.bubai.app');

    // Chinese locales route to /zh/
    expect(getBubaiDocsUrl('zh')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh-CN')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh-TW')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh_CN')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh_TW')).toBe('https://docs.bubai.app/zh/');

    // Case & whitespace boundaries
    expect(getBubaiDocsUrl('  ZH  ')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('  ZH-cn\t')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('\nZh_tw  ')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('  EN  ')).toBe('https://docs.bubai.app/');

    // Non-Chinese and empty locales route to /
    expect(getBubaiDocsUrl('en')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('ja')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('de')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('zhx')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl(undefined)).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl(null)).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('   ')).toBe('https://docs.bubai.app/');
  });

  test('resolves BubAI docs URL with normalized slugs across English and Chinese locales', () => {
    // Standard slugs for English & Chinese locales
    expect(getBubaiDocsUrl('en', 'self-host')).toBe('https://docs.bubai.app/self-host/');
    expect(getBubaiDocsUrl('ja', 'self-host')).toBe('https://docs.bubai.app/self-host/');
    expect(getBubaiDocsUrl(undefined, 'self-host')).toBe('https://docs.bubai.app/self-host/');
    expect(getBubaiDocsUrl(null, 'quickstart')).toBe('https://docs.bubai.app/quickstart/');
    expect(getBubaiDocsUrl('zh', 'self-host')).toBe('https://docs.bubai.app/zh/self-host/');
    expect(getBubaiDocsUrl('zh-CN', 'self-host')).toBe('https://docs.bubai.app/zh/self-host/');
    expect(getBubaiDocsUrl('zh-TW', 'workshop')).toBe('https://docs.bubai.app/zh/workshop/');
    expect(getBubaiDocsUrl('  ZH_cn ', 'multi-agent')).toBe('https://docs.bubai.app/zh/multi-agent/');

    // Leading/trailing slashes and surrounding whitespace are stripped
    expect(getBubaiDocsUrl('en', '/self-host/')).toBe('https://docs.bubai.app/self-host/');
    expect(getBubaiDocsUrl('en', '  ///self-host///  ')).toBe('https://docs.bubai.app/self-host/');
    expect(getBubaiDocsUrl('zh-CN', '/self-host')).toBe('https://docs.bubai.app/zh/self-host/');
    expect(getBubaiDocsUrl('zh-CN', 'self-host///')).toBe('https://docs.bubai.app/zh/self-host/');
    expect(getBubaiDocsUrl('en', '/guides/self-host/')).toBe('https://docs.bubai.app/guides/self-host/');
    expect(getBubaiDocsUrl('zh', '/guides/self-host/')).toBe('https://docs.bubai.app/zh/guides/self-host/');

    // Empty / slash-only / nullish slugs preserve root docs URL behavior
    expect(getBubaiDocsUrl('en', '')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('en', '   ')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('en', '/')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('en', ' /// ')).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('en', null)).toBe('https://docs.bubai.app/');
    expect(getBubaiDocsUrl('zh-CN', '')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh-CN', '///')).toBe('https://docs.bubai.app/zh/');
    expect(getBubaiDocsUrl('zh-CN', undefined)).toBe('https://docs.bubai.app/zh/');
  });

  test('detects desktop platforms accurately and treats mobile/tablet as unknown', () => {
    // macOS
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'MacIntel',
      ),
    ).toBe('macos');
    expect(detectDesktopPlatform('', 'macOS')).toBe('macos');
    expect(detectDesktopPlatform(undefined, 'MacIntel')).toBe('macos');

    // Windows
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Win32',
      ),
    ).toBe('windows');
    expect(detectDesktopPlatform(null, 'Windows')).toBe('windows');

    // Linux
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Linux x86_64',
      ),
    ).toBe('linux');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
      ),
    ).toBe('linux');
    expect(detectDesktopPlatform('', 'Linux')).toBe('linux');

    // Mobile & tablet -> unknown
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        'iPhone',
      ),
    ).toBe('unknown');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        'iPad',
      ),
    ).toBe('unknown');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
        'iPad',
      ),
    ).toBe('unknown');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        'Linux armv8l',
      ),
    ).toBe('unknown');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('unknown');

    // Empty / unrecognized
    expect(detectDesktopPlatform()).toBe('unknown');
    expect(detectDesktopPlatform(null, null)).toBe('unknown');
    expect(detectDesktopPlatform('', '')).toBe('unknown');
    expect(
      detectDesktopPlatform(
        'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toBe('unknown');
  });

  test('builds one-line CLI install commands for official and custom origins', () => {
    expect(BUBAI_OFFICIAL_ORIGIN).toBe('https://bubai.app');

    // Empty / official origin -> clean command without --server
    expect(buildCliInstallCommand()).toBe('curl -fsSL https://bubai.app/install.sh | bash');
    expect(buildCliInstallCommand(null)).toBe('curl -fsSL https://bubai.app/install.sh | bash');
    expect(buildCliInstallCommand('')).toBe('curl -fsSL https://bubai.app/install.sh | bash');
    expect(buildCliInstallCommand('   ')).toBe('curl -fsSL https://bubai.app/install.sh | bash');
    expect(buildCliInstallCommand('https://bubai.app')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );
    expect(buildCliInstallCommand('https://bubai.app/')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );
    expect(buildCliInstallCommand('HTTPS://BUBAI.APP:443/app')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );

    // Custom HTTP/HTTPS origins -> include --server <origin>
    expect(buildCliInstallCommand('http://localhost:4000')).toBe(
      'curl -fsSL http://localhost:4000/install.sh | bash -s -- --server http://localhost:4000',
    );
    expect(buildCliInstallCommand('http://localhost:4000/')).toBe(
      'curl -fsSL http://localhost:4000/install.sh | bash -s -- --server http://localhost:4000',
    );
    expect(buildCliInstallCommand('https://bubai.company.com')).toBe(
      'curl -fsSL https://bubai.company.com/install.sh | bash -s -- --server https://bubai.company.com',
    );
    expect(buildCliInstallCommand('https://bubai.company.com/some/path?x=1')).toBe(
      'curl -fsSL https://bubai.company.com/install.sh | bash -s -- --server https://bubai.company.com',
    );

    // Invalid or non-http(s) origins fall back safely to official origin
    expect(buildCliInstallCommand('not-a-url')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );
    expect(buildCliInstallCommand('javascript:alert(1)')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );
    expect(buildCliInstallCommand('tauri://localhost')).toBe(
      'curl -fsSL https://bubai.app/install.sh | bash',
    );
  });

  test('resolves BubAI docs llms.txt URL by locale', () => {
    // Chinese locales -> /zh/llms.txt
    expect(getBubaiDocsLlmsUrl('zh')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('zh-CN')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('zh-TW')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('zh_CN')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('zh_TW')).toBe('https://docs.bubai.app/zh/llms.txt');

    // Case & whitespace boundaries
    expect(getBubaiDocsLlmsUrl('  ZH  ')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('  ZH-cn\t')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('\nZh_tw  ')).toBe('https://docs.bubai.app/zh/llms.txt');
    expect(getBubaiDocsLlmsUrl('  EN  ')).toBe('https://docs.bubai.app/llms.txt');

    // Non-Chinese and empty locales -> /llms.txt
    expect(getBubaiDocsLlmsUrl('en')).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl('de')).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl('ja')).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl('zhx')).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl(undefined)).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl(null)).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl('')).toBe('https://docs.bubai.app/llms.txt');
    expect(getBubaiDocsLlmsUrl('   ')).toBe('https://docs.bubai.app/llms.txt');
  });

  test('resolves server origin safely for official, custom, and invalid inputs', () => {
    // Empty / official origin -> official with isCustomServer: false
    expect(resolveBubaiServerOrigin()).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin(null)).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin('')).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin('   ')).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin('https://bubai.app')).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin('https://bubai.app/')).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });
    expect(resolveBubaiServerOrigin('  HTTPS://BUBAI.APP:443/app?tab=cli  ')).toEqual({
      serverUrl: BUBAI_OFFICIAL_ORIGIN,
      isCustomServer: false,
    });

    // Valid custom http/https origins -> normalized origin with isCustomServer: true
    expect(resolveBubaiServerOrigin('http://localhost:4000')).toEqual({
      serverUrl: 'http://localhost:4000',
      isCustomServer: true,
    });
    expect(resolveBubaiServerOrigin('http://localhost:4000/app/')).toEqual({
      serverUrl: 'http://localhost:4000',
      isCustomServer: true,
    });
    expect(resolveBubaiServerOrigin('https://bubai.company.com')).toEqual({
      serverUrl: 'https://bubai.company.com',
      isCustomServer: true,
    });
    expect(resolveBubaiServerOrigin('https://bubai.company.com:8443/some/path?x=1#hash')).toEqual({
      serverUrl: 'https://bubai.company.com:8443',
      isCustomServer: true,
    });

    // Invalid URLs or non-http(s) protocols fall back safely to official origin
    for (const invalid of [
      'not-a-url',
      'javascript:alert(1)',
      'tauri://localhost',
      'file:///etc/passwd',
      'ftp://bubai.company.com',
      'data:text/html,<h1>hi</h1>',
      'http://',
    ]) {
      expect(resolveBubaiServerOrigin(invalid)).toEqual({
        serverUrl: BUBAI_OFFICIAL_ORIGIN,
        isCustomServer: false,
      });
    }
  });

  test('exports expected CLI prompt target specs and permission modes', () => {
    expect(CLI_PROMPT_TARGETS).toEqual([
      { id: 'auto', cliId: null, binary: null, defaultLabel: 'Auto-detect' },
      { id: 'claude', cliId: 'claude', binary: 'claude', defaultLabel: 'Claude Code' },
      { id: 'codex-app', cliId: 'codex-app', binary: 'codex', defaultLabel: 'Codex' },
      { id: 'antigravity', cliId: 'antigravity', binary: 'agy', defaultLabel: 'Antigravity' },
      { id: 'cursor', cliId: 'cursor', binary: 'cursor-agent', defaultLabel: 'Cursor Agent' },
      { id: 'opencode', cliId: 'opencode', binary: 'opencode', defaultLabel: 'OpenCode' },
    ]);
    expect(CLI_PROMPT_PERMISSIONS).toEqual(['workspace-write', 'read-only', 'full-access']);
  });

  test('builds CLI setup prompt plans with default options and safe fallbacks', () => {
    const defaultPlan = buildCliSetupPromptPlan();
    expect(defaultPlan).toEqual({
      target: { id: 'auto', cliId: null, binary: null, defaultLabel: 'Auto-detect' },
      permission: 'workspace-write',
      serverUrl: 'https://bubai.app',
      isCustomServer: false,
      workspaceUrl: 'https://bubai.app/app',
      docsLlmsUrl: 'https://docs.bubai.app/llms.txt',
      installCmd:
        'curl -fsSL https://bubai.app/install.sh | bash -s -- --cwd "$PWD" --permission workspace-write --yes',
      setupCmd: 'bub setup --cwd "$PWD" --permission workspace-write --yes',
      statusCmd: 'bub status',
    });

    // Invalid target, permission, and origin safely fall back to defaults
    const fallbackPlan = buildCliSetupPromptPlan({
      origin: 'tauri://localhost',
      locale: 'zh-CN',
      target: 'unknown-cli' as CliPromptTargetId,
      permission: 'super-admin' as CliPromptPermissionMode,
    });
    expect(fallbackPlan).toEqual({
      target: { id: 'auto', cliId: null, binary: null, defaultLabel: 'Auto-detect' },
      permission: 'workspace-write',
      serverUrl: 'https://bubai.app',
      isCustomServer: false,
      workspaceUrl: 'https://bubai.app/app',
      docsLlmsUrl: 'https://docs.bubai.app/zh/llms.txt',
      installCmd:
        'curl -fsSL https://bubai.app/install.sh | bash -s -- --cwd "$PWD" --permission workspace-write --yes',
      setupCmd: 'bub setup --cwd "$PWD" --permission workspace-write --yes',
      statusCmd: 'bub status',
    });
  });

  test('builds CLI setup prompt plans across all CLI targets, permissions, and official vs self-hosted origins', () => {
    // Official origin with every target and permission mode
    for (const targetSpec of CLI_PROMPT_TARGETS) {
      for (const permission of CLI_PROMPT_PERMISSIONS) {
        const plan = buildCliSetupPromptPlan({
          origin: 'https://bubai.app/app',
          locale: 'en',
          target: targetSpec.id,
          permission,
        });
        const expectedFlags = targetSpec.cliId
          ? `--cli ${targetSpec.cliId} --cwd "$PWD" --permission ${permission} --yes`
          : `--cwd "$PWD" --permission ${permission} --yes`;

        expect(plan.target).toEqual(targetSpec);
        expect(plan.permission).toBe(permission);
        expect(plan.serverUrl).toBe('https://bubai.app');
        expect(plan.isCustomServer).toBe(false);
        expect(plan.workspaceUrl).toBe('https://bubai.app/app');
        expect(plan.docsLlmsUrl).toBe('https://docs.bubai.app/llms.txt');
        expect(plan.installCmd).toBe(
          `curl -fsSL https://bubai.app/install.sh | bash -s -- ${expectedFlags}`,
        );
        expect(plan.setupCmd).toBe(`bub setup ${expectedFlags}`);
        expect(plan.statusCmd).toBe('bub status');
      }
    }

    // Self-hosted origin preserves strict flag ordering: --server -> --cli -> --cwd -> --permission -> --yes
    const selfHostedWithCli = buildCliSetupPromptPlan({
      origin: 'https://bubai.company.com/login?next=/app',
      locale: 'zh-TW',
      target: 'codex-app',
      permission: 'full-access',
    });
    expect(selfHostedWithCli).toEqual({
      target: { id: 'codex-app', cliId: 'codex-app', binary: 'codex', defaultLabel: 'Codex' },
      permission: 'full-access',
      serverUrl: 'https://bubai.company.com',
      isCustomServer: true,
      workspaceUrl: 'https://bubai.company.com/app',
      docsLlmsUrl: 'https://docs.bubai.app/zh/llms.txt',
      installCmd:
        'curl -fsSL https://bubai.company.com/install.sh | bash -s -- --server https://bubai.company.com --cli codex-app --cwd "$PWD" --permission full-access --yes',
      setupCmd:
        'bub setup --server https://bubai.company.com --cli codex-app --cwd "$PWD" --permission full-access --yes',
      statusCmd: 'bub status --server https://bubai.company.com',
    });

    // Self-hosted http localhost origin with auto-detect (omits --cli) and read-only permission
    const selfHostedAuto = buildCliSetupPromptPlan({
      origin: 'http://localhost:4000/',
      locale: 'ja',
      target: 'auto',
      permission: 'read-only',
    });
    expect(selfHostedAuto).toEqual({
      target: { id: 'auto', cliId: null, binary: null, defaultLabel: 'Auto-detect' },
      permission: 'read-only',
      serverUrl: 'http://localhost:4000',
      isCustomServer: true,
      workspaceUrl: 'http://localhost:4000/app',
      docsLlmsUrl: 'https://docs.bubai.app/llms.txt',
      installCmd:
        'curl -fsSL http://localhost:4000/install.sh | bash -s -- --server http://localhost:4000 --cwd "$PWD" --permission read-only --yes',
      setupCmd:
        'bub setup --server http://localhost:4000 --cwd "$PWD" --permission read-only --yes',
      statusCmd: 'bub status --server http://localhost:4000',
    });
  });

  test('parses build-time home toggle env values cleanly', () => {
    expect(isHomeEnabledByEnv()).toBe(true);
    expect(isHomeEnabledByEnv(undefined)).toBe(true);
    expect(isHomeEnabledByEnv(null)).toBe(true);
    expect(isHomeEnabledByEnv('')).toBe(true);
    expect(isHomeEnabledByEnv('   ')).toBe(true);
    expect(isHomeEnabledByEnv('true')).toBe(true);
    expect(isHomeEnabledByEnv('TRUE')).toBe(true);
    expect(isHomeEnabledByEnv(' true ')).toBe(true);
    expect(isHomeEnabledByEnv('1')).toBe(true);
    expect(isHomeEnabledByEnv('0')).toBe(true);
    expect(isHomeEnabledByEnv('falsehood')).toBe(true);

    expect(isHomeEnabledByEnv('false')).toBe(false);
    expect(isHomeEnabledByEnv('FALSE')).toBe(false);
    expect(isHomeEnabledByEnv('False')).toBe(false);
    expect(isHomeEnabledByEnv('  false  ')).toBe(false);
    expect(isHomeEnabledByEnv('\tFALSE\n')).toBe(false);
  });

  test('decides whether to render HomePage across env, instance, anti-flash, and route guards', () => {
    const base = {
      isDesktop: false,
      pathname: '/',
      deviceRouteActive: false,
      inviteId: null,
      signingOut: false,
      buildHomeEnabled: true,
      instanceHomeEnabled: true as boolean | null | undefined,
    };

    // Normal enabled root paths render HomePage
    expect(shouldRenderHomePage(base)).toBe(true);
    expect(shouldRenderHomePage({ ...base, pathname: '' })).toBe(true);
    expect(shouldRenderHomePage({ ...base, pathname: '///' })).toBe(true);

    // Build-time disable overrides even when instance reports true
    expect(shouldRenderHomePage({ ...base, buildHomeEnabled: false })).toBe(false);

    // Instance-level disable prevents rendering HomePage
    expect(shouldRenderHomePage({ ...base, instanceHomeEnabled: false })).toBe(false);

    // Unresolved /api/instance (undefined or null) prevents initial HomePage flash
    expect(shouldRenderHomePage({ ...base, instanceHomeEnabled: undefined })).toBe(false);
    expect(shouldRenderHomePage({ ...base, instanceHomeEnabled: null })).toBe(false);

    // Existing route / desktop / auth flow exclusions still apply
    expect(shouldRenderHomePage({ ...base, isDesktop: true })).toBe(false);
    expect(shouldRenderHomePage({ ...base, pathname: '/app' })).toBe(false);
    expect(shouldRenderHomePage({ ...base, pathname: '/login' })).toBe(false);
    expect(shouldRenderHomePage({ ...base, pathname: '/channel/general' })).toBe(false);
    expect(shouldRenderHomePage({ ...base, deviceRouteActive: true })).toBe(false);
    expect(shouldRenderHomePage({ ...base, inviteId: 'inv-123' })).toBe(false);
    expect(shouldRenderHomePage({ ...base, signingOut: true })).toBe(false);
  });
});
