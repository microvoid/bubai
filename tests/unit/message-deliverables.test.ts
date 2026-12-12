import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { extractMessageDeliverables } from '../../apps/web/src/features/messages/deliverables';
import { MessageDeliverablesBar } from '../../apps/web/src/features/messages/MessageDeliverablesBar';
import {
  I18nProvider,
  getLocalePreference,
  setLocalePreference,
} from '../../apps/web/src/shared/i18n';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const React = webRequire('react') as typeof import('../../apps/web/node_modules/@types/react');
const { renderToStaticMarkup } = webRequire(
  'react-dom/server',
) as typeof import('../../apps/web/node_modules/@types/react-dom/server');

describe('extractMessageDeliverables', () => {
  it('extracts preview URLs, PR/MR links, CI workflow runs, and Feishu docs while capping at 4 chips', () => {
    const markdown = [
      '部署完成：',
      '- 开发机预览：http://10.37.112.91:4000',
      '- PR：https://github.com/microvoid/bubai/pull/248',
      '- 发布流水线：https://github.com/microvoid/bubai/actions/runs/48828709838',
      '- [产品方案](https://bytedance.feishu.cn/docx/AbCdEf123456)',
      '- 第五个链接会被截断：https://bubai.app/healthz',
    ].join('\n');

    const items = extractMessageDeliverables(markdown);
    assert.equal(items.length, 4);
    assert.deepEqual(
      items.map((i) => ({ kind: i.kind, label: i.label })),
      [
        { kind: 'doc', label: '产品方案' },
        { kind: 'preview', label: '10.37.112.91:4000' },
        { kind: 'pr', label: '#248' },
        { kind: 'ci', label: '#…709838' },
      ],
    );
  });

  it('counter-examples: rejects unsafe protocols, external plain http, uploads, code fences, inline code spans, and generic non-deliverable links', () => {
    const maliciousAndNoisy = [
      '[click](javascript:alert(1))',
      '[data](data:text/html,<script>alert(1)</script>)',
      '[file](file:///etc/passwd)',
      'http://evil.example.com/phish',
      'https://user:pass@bubai.app/secret',
      'https://bubai.app/api/uploads/foo.png',
      'https://example.com/regular-blog-post',
      'Checked `https://bubai.app/healthz` and `http://10.37.112.91:4000/healthz` via curl.',
      '```bash\ncurl http://127.0.0.1:4000/healthz\n```',
    ].join('\n');

    assert.deepEqual(extractMessageDeliverables(maliciousAndNoisy), []);
  });
});

describe('MessageDeliverablesBar SSR rendering', () => {
  it('renders nothing when no concrete deliverables exist and renders compact localized chips when present', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const emptyHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(MessageDeliverablesBar, {
            content: 'Just a regular text reply with no links.',
          }),
        ),
      );
      assert.equal(emptyHtml, '');

      const enHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(MessageDeliverablesBar, {
            content: 'Live at https://bubai.app and PR https://github.com/microvoid/bubai/pull/99',
          }),
        ),
      );
      assert.ok(enHtml.includes('data-testid="message-deliverables-bar"'));
      assert.ok(enHtml.includes('aria-label="Deliverables"'));
      assert.ok(enHtml.includes('data-deliverable-kind="preview"'));
      assert.ok(enHtml.includes('data-deliverable-kind="pr"'));
      assert.ok(enHtml.includes('rel="noopener noreferrer"'));

      await setLocalePreference('zh-CN');
      const zhHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(MessageDeliverablesBar, {
            content: '预览：http://127.0.0.1:4018',
          }),
        ),
      );
      assert.ok(zhHtml.includes('aria-label="交付物"'));
      assert.ok(zhHtml.includes('>预览<'));
      assert.ok(zhHtml.includes('127.0.0.1:4018'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});
