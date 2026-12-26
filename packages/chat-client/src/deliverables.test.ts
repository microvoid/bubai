import { describe, expect, test } from 'bun:test';
import { extractMessageDeliverables } from './deliverables.js';

describe('extractMessageDeliverables static serve recognition', () => {
  test('recognizes /api/static/open/..., static.bubai.app, and localhost static preview URLs as preview or doc', () => {
    const content = [
      '- [Interactive Report](https://bubai.app/api/static/open/inst-1/out/report/index.html)',
      '- [Architecture Doc](/api/static/open/inst-1/workspace/docs/spec.md)',
      '- [Hosted Snapshot](/api/static/bundle/bundle-1/index.html)',
      '- https://static.bubai.app/s/inst-1/out/dashboard/index.html',
    ].join('\n');

    const items = extractMessageDeliverables(content);
    expect(items).toHaveLength(4);
    expect(items.map((i) => ({ kind: i.kind, label: i.label, url: i.url }))).toEqual([
      {
        kind: 'preview',
        label: 'Interactive Report',
        url: 'https://bubai.app/api/static/open/inst-1/out/report/index.html',
      },
      {
        kind: 'doc',
        label: 'Architecture Doc',
        url: '/api/static/open/inst-1/workspace/docs/spec.md',
      },
      {
        kind: 'preview',
        label: 'Hosted Snapshot',
        url: '/api/static/bundle/bundle-1/index.html',
      },
      {
        kind: 'preview',
        label: 'dashboard',
        url: 'https://static.bubai.app/s/inst-1/out/dashboard/index.html',
      },
    ]);
  });

  test('ignores traversal static paths, uploads, and static JS/CSS sub-assets', () => {
    const content = [
      'https://bubai.app/api/uploads/abc-report.html',
      '[/api/static/open/inst-1/out/../../etc/passwd](/api/static/open/inst-1/out/../../etc/passwd)',
      'https://static.bubai.app/s/inst-1/out/report/app.js',
      'https://static.bubai.app/s/inst-1/out/report/style.css',
    ].join('\n');

    expect(extractMessageDeliverables(content)).toEqual([]);
  });
});
