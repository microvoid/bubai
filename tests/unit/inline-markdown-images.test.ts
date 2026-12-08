import { describe, expect, test } from 'bun:test';
import {
  isUnresolvedLocalImageUrl,
  resolveInlineMarkdownImages,
  UNRESOLVED_LOCAL_IMAGE_PREFIX,
} from '../../apps/web/src/features/messages/inline-markdown-images';
import type { UploadedAttachment } from '../../apps/web/src/features/messages/ProseMirrorComposer';

const SERVER = 'https://bubai.example.com';

function makeImageAttachment(overrides: Partial<UploadedAttachment> & { id: string; name: string; url: string }): UploadedAttachment {
  return {
    mimeType: 'image/png',
    size: 1024,
    ...overrides,
  };
}

describe('resolveInlineMarkdownImages', () => {
  test('maps historical local paths, file:// URLs, and relative filenames to attachment URLs with deduplication', () => {
    const attachments: UploadedAttachment[] = [
      makeImageAttachment({ id: 'att-1', name: 'shot.png', url: '/api/uploads/att-1-shot.png' }),
      makeImageAttachment({ id: 'att-2', name: 'chart view.png', url: '/api/uploads/att-2-chart.png' }),
      makeImageAttachment({ id: 'att-3', name: 'unreferenced.png', url: '/api/uploads/att-3.png' }),
    ];

    const content = [
      '1. ![首页](/var/folders/xx/yy/shot.png "Preview")',
      '2. ![协议](file:///tmp/out/shot.png)',
      '3. ![空格](</Users/dev/out/chart view.png>)',
      '4. ![相对](./SHOT.PNG)',
    ].join('\n');

    const res = resolveInlineMarkdownImages(content, attachments, SERVER);

    expect(res.content).toBe(
      [
        `1. ![首页](${SERVER}/api/uploads/att-1-shot.png "Preview")`,
        `2. ![协议](${SERVER}/api/uploads/att-1-shot.png)`,
        `3. ![空格](${SERVER}/api/uploads/att-2-chart.png)`,
        `4. ![相对](${SERVER}/api/uploads/att-1-shot.png)`,
      ].join('\n'),
    );
    expect([...res.embeddedAttachmentIds].sort()).toEqual(['att-1', 'att-2']);
    expect(res.urlToAttachmentId.get(`${SERVER}/api/uploads/att-1-shot.png`)).toBe('att-1');
    expect(res.urlToAttachmentId.get(`${SERVER}/api/uploads/att-2-chart.png`)).toBe('att-2');
    expect(res.unresolvedLocalTargets.size).toBe(0);
  });

  test('resolves already-rewritten /api/uploads/ URLs with serverHttp and deduplicates matching attachments', () => {
    const attachments: UploadedAttachment[] = [
      makeImageAttachment({ id: 'att-10', name: 'demo.png', url: '/api/uploads/att-10' }),
    ];
    const content = 'Here:\n![Demo](/api/uploads/att-10)\nAnd cross-msg: ![Other](/api/uploads/att-99)';
    const res = resolveInlineMarkdownImages(content, attachments, SERVER);

    expect(res.content).toBe(
      `Here:\n![Demo](${SERVER}/api/uploads/att-10)\nAnd cross-msg: ![Other](${SERVER}/api/uploads/att-99)`,
    );
    expect(res.embeddedAttachmentIds.has('att-10')).toBe(true);
    expect(res.urlToAttachmentId.get(`${SERVER}/api/uploads/att-10`)).toBe('att-10');
    expect(res.unresolvedLocalTargets.size).toBe(0);
  });

  test('rewrites unmatched local paths to safe #bubai-unresolved-image/ sentinels without 404 requests', () => {
    const content = [
      'A: ![missing1](file:///var/folders/ab/missing-a.png)',
      'B: ![missing2](/Users/dev/Desktop/missing-b.png)',
      'C: ![missing3](./relative-c.png)',
      'D: ![ext](https://cdn.example.com/ok.png)',
    ].join('\n');

    const res = resolveInlineMarkdownImages(content, [], SERVER);
    expect(res.content).toContain(`A: ![missing1](${UNRESOLVED_LOCAL_IMAGE_PREFIX}0)`);
    expect(res.content).toContain(`B: ![missing2](${UNRESOLVED_LOCAL_IMAGE_PREFIX}1)`);
    expect(res.content).toContain(`C: ![missing3](${UNRESOLVED_LOCAL_IMAGE_PREFIX}2)`);
    expect(res.content).toContain('D: ![ext](https://cdn.example.com/ok.png)');

    expect(isUnresolvedLocalImageUrl(`${UNRESOLVED_LOCAL_IMAGE_PREFIX}0`)).toBe(true);
    expect(res.unresolvedLocalTargets.get(`${UNRESOLVED_LOCAL_IMAGE_PREFIX}0`)).toBe('missing-a.png');
    expect(res.unresolvedLocalTargets.get(`${UNRESOLVED_LOCAL_IMAGE_PREFIX}1`)).toBe('missing-b.png');
    expect(res.unresolvedLocalTargets.get(`${UNRESOLVED_LOCAL_IMAGE_PREFIX}2`)).toBe('relative-c.png');
  });

  test('never modifies image syntax inside fenced code blocks, indented code lines, or inline code', () => {
    const attachments: UploadedAttachment[] = [
      makeImageAttachment({ id: 'att-1', name: 'shot.png', url: '/api/uploads/att-1' }),
    ];
    const content = [
      '```markdown',
      '![code-fence](/tmp/shot.png)',
      '```',
      '    ![indented](/tmp/shot.png)',
      'Inline `![inline](/tmp/shot.png)` example.',
      'Real: ![real](/tmp/shot.png)',
    ].join('\n');

    const res = resolveInlineMarkdownImages(content, attachments, SERVER);
    expect(res.content).toContain('![code-fence](/tmp/shot.png)');
    expect(res.content).toContain('    ![indented](/tmp/shot.png)');
    expect(res.content).toContain('`![inline](/tmp/shot.png)`');
    expect(res.content).toContain(`Real: ![real](${SERVER}/api/uploads/att-1)`);
    expect(res.embeddedAttachmentIds.has('att-1')).toBe(true);
  });
});
