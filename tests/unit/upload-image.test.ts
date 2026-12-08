import { describe, expect, test } from 'bun:test';
import { resolveAttachmentSource } from '../../apps/web/src/features/messages/upload-image';

describe('resolveAttachmentSource (web attachment URL protocol whitelist)', () => {
  const SERVER = 'https://chat.example.com';

  test('allows /api/uploads/ paths, https://, blob:, loopback http://, and same-origin http:// URLs', () => {
    expect(resolveAttachmentSource('/api/uploads/abc-photo.png', SERVER)).toBe(
      'https://chat.example.com/api/uploads/abc-photo.png',
    );
    expect(resolveAttachmentSource('/api/uploads/abc-photo.png', `${SERVER}/`)).toBe(
      'https://chat.example.com/api/uploads/abc-photo.png',
    );
    expect(resolveAttachmentSource('https://cdn.example.com/img.webp', SERVER)).toBe(
      'https://cdn.example.com/img.webp',
    );
    expect(resolveAttachmentSource('http://127.0.0.1:4000/img.png', SERVER)).toBe(
      'http://127.0.0.1:4000/img.png',
    );
    expect(resolveAttachmentSource('http://localhost:4000/img.png', SERVER)).toBe(
      'http://localhost:4000/img.png',
    );
    expect(
      resolveAttachmentSource('http://192.168.1.20:4000/api/uploads/a.png', 'http://192.168.1.20:4000'),
    ).toBe('http://192.168.1.20:4000/api/uploads/a.png');
    expect(resolveAttachmentSource('blob:https://chat.example.com/1234', SERVER)).toBe(
      'blob:https://chat.example.com/1234',
    );
  });

  test('rejects external plaintext http://, data:, javascript:, vbscript:, file:, protocol-relative //, and arbitrary relative paths', () => {
    const blocked = [
      'http://evil.example.com/payload.png',
      'http://192.168.1.20:4000/payload.png',
      'data:text/html,<script>alert(1)</script>',
      'data:image/svg+xml;base64,PHN2Zy8+',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example.com/payload.png',
      '/etc/passwd',
      'relative/path.png',
      '',
    ];
    for (const url of blocked) {
      expect(resolveAttachmentSource(url, SERVER)).toBe('');
    }
  });
});
