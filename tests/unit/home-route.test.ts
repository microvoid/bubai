import { describe, expect, test } from 'bun:test';
import {
  BUBAI_DOCS_ORIGIN,
  BUBAI_OFFICIAL_ORIGIN,
  buildCliInstallCommand,
  detectDesktopPlatform,
  getBubaiDocsUrl,
  isHomePathname,
  isLoginPathname,
  normalizeHomePathname,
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
});
