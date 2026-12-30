import { describe, expect, test } from 'bun:test';
import {
  buildUploadPreviewFields,
  classifySingleFilePreviewKind,
  extractBundleIdFromUrl,
  extractUploadStoredNameFromUrl,
  isDownloadableUploadAttachment,
  resolveAttachmentCapabilities,
  resolveAttachmentKind,
} from './index.js';

describe('unified attachment & preview contract', () => {
  test('classifySingleFilePreviewKind enriches previewable docs/HTML/PDF while skipping inline media and archives', () => {
    expect(classifySingleFilePreviewKind('report.html', 'text/html')).toBe('static-file');
    expect(classifySingleFilePreviewKind('diagram.svg', 'image/svg+xml')).toBe('static-file');
    expect(classifySingleFilePreviewKind('spec.pdf', 'application/pdf')).toBe('static-file');
    expect(classifySingleFilePreviewKind('notes.md', 'text/markdown')).toBe('inline-doc');
    expect(classifySingleFilePreviewKind('metrics.csv', 'text/csv')).toBe('inline-doc');
    expect(classifySingleFilePreviewKind('config.json', 'application/json')).toBe('inline-doc');
    expect(classifySingleFilePreviewKind('main.ts', 'application/octet-stream')).toBe('inline-doc');

    // Counterexamples: inline media and binary archives do not get static preview endpoints
    expect(classifySingleFilePreviewKind('photo.png', 'image/png')).toBeNull();
    expect(classifySingleFilePreviewKind('clip.mp4', 'video/mp4')).toBeNull();
    expect(classifySingleFilePreviewKind('voice.mp3', 'audio/mpeg')).toBeNull();
    expect(classifySingleFilePreviewKind('release.zip', 'application/zip')).toBeNull();
    expect(classifySingleFilePreviewKind('installer.dmg', 'application/octet-stream')).toBeNull();
  });

  test('buildUploadPreviewFields returns unified kind/downloadUrl and optional previewUrl', () => {
    const htmlFields = buildUploadPreviewFields({
      storedName: 'abc-123-demo.html',
      name: 'demo.html',
      mimeType: 'text/html',
      uploadUrl: '/api/uploads/org/abc-123-demo.html',
    });
    expect(htmlFields).toEqual({
      kind: 'file',
      downloadUrl: '/api/uploads/org/abc-123-demo.html',
      previewUrl: '/api/static/upload/abc-123-demo.html',
      previewKind: 'static-file',
    });

    const pngFields = buildUploadPreviewFields({
      storedName: 'abc-123-photo.png',
      name: 'photo.png',
      mimeType: 'image/png',
      uploadUrl: '/api/uploads/org/abc-123-photo.png',
    });
    expect(pngFields).toEqual({
      kind: 'file',
      downloadUrl: '/api/uploads/org/abc-123-photo.png',
    });
  });

  test('resolveAttachmentCapabilities handles explicit unified kinds and legacy rows identically', () => {
    // 1. Unified single uploaded file
    const fileCaps = resolveAttachmentCapabilities({
      kind: 'file',
      url: '/api/uploads/org/f1-report.html',
      downloadUrl: '/api/uploads/org/f1-report.html',
      previewUrl: '/api/static/upload/f1-report.html',
      previewKind: 'static-file',
      staticMeta: { mode: 'upload' },
    });
    expect(fileCaps).toEqual({
      kind: 'file',
      uploadUrl: '/api/uploads/org/f1-report.html',
      downloadUrl: '/api/uploads/org/f1-report.html',
      previewEndpoint: '/api/static/upload/f1-report.html',
      isBotDownloadable: true,
      isLiveTunnel: false,
      isHostedBundle: false,
    });
    expect(isDownloadableUploadAttachment({
      kind: 'file',
      url: '/api/uploads/org/f1-report.html',
      downloadUrl: '/api/uploads/org/f1-report.html',
      previewUrl: '/api/static/upload/f1-report.html',
      previewKind: 'static-file',
      staticMeta: { mode: 'upload' },
    })).toBe(true);

    // 2. Legacy upload row without kind/downloadUrl/previewUrl still synthesizes upload preview endpoint
    const legacyUpload = resolveAttachmentCapabilities({
      url: '/api/uploads/organization/default/2026/u1-notes.md',
    });
    expect(legacyUpload).toEqual({
      kind: 'file',
      uploadUrl: '/api/uploads/organization/default/2026/u1-notes.md',
      downloadUrl: '/api/uploads/organization/default/2026/u1-notes.md',
      previewEndpoint: '/api/static/upload/u1-notes.md',
      isBotDownloadable: true,
      isLiveTunnel: false,
      isHostedBundle: false,
    });

    // 3. Hosted multi-file bundle: previewable + human zip downloadable, NEVER bot auto-downloadable
    const bundleAtt = {
      url: '/api/static/bundle/1676357f-aaaa-4bbb-cccc-1234567890ab/index.html',
      previewUrl: '/api/static/bundle/1676357f-aaaa-4bbb-cccc-1234567890ab/index.html',
      previewKind: 'static-site' as const,
      staticMeta: {
        bundleId: '1676357f-aaaa-4bbb-cccc-1234567890ab',
        mode: 'hosted_snapshot' as const,
      },
    };
    const bundleCaps = resolveAttachmentCapabilities(bundleAtt);
    expect(bundleCaps).toEqual({
      kind: 'bundle',
      uploadUrl: null,
      downloadUrl: '/api/static/bundle/1676357f-aaaa-4bbb-cccc-1234567890ab?format=download',
      previewEndpoint: '/api/static/bundle/1676357f-aaaa-4bbb-cccc-1234567890ab/index.html',
      isBotDownloadable: false,
      isLiveTunnel: false,
      isHostedBundle: true,
    });
    expect(isDownloadableUploadAttachment(bundleAtt)).toBe(false);

    // 4. Live tunnel mount: previewable only, not downloadable, flagged isLiveTunnel
    const tunnelAtt = {
      url: '/api/static/open/inst-1/out/demo/index.html',
      previewUrl: '/api/static/open/inst-1/out/demo/index.html',
      previewKind: 'static-site' as const,
      staticMeta: {
        installationId: 'inst-1',
        mode: 'gateway_tunnel' as const,
      },
    };
    const tunnelCaps = resolveAttachmentCapabilities(tunnelAtt);
    expect(tunnelCaps).toEqual({
      kind: 'live_mount',
      uploadUrl: null,
      downloadUrl: null,
      previewEndpoint: '/api/static/open/inst-1/out/demo/index.html',
      isBotDownloadable: false,
      isLiveTunnel: true,
      isHostedBundle: false,
    });
    expect(isDownloadableUploadAttachment(tunnelAtt)).toBe(false);

    // 5. Upstream HTTP live mount is live_mount but not gateway tunnel
    expect(
      resolveAttachmentCapabilities({
        url: '/api/static/open/inst-2/docs/index.html',
        staticMeta: { mode: 'upstream_http' },
      }),
    ).toMatchObject({
      kind: 'live_mount',
      downloadUrl: null,
      isBotDownloadable: false,
      isLiveTunnel: false,
    });
  });

  test('URL helpers reject traversal attempts and extract safe IDs', () => {
    expect(extractUploadStoredNameFromUrl('/api/uploads/org/..%2Fsecret.txt')).toBeNull();
    expect(extractUploadStoredNameFromUrl('https://bubai.app/api/uploads/abc-report.html?v=1')).toBe('abc-report.html');
    expect(extractBundleIdFromUrl('/api/static/bundle/bundle-123/index.html')).toBe('bundle-123');
    expect(resolveAttachmentKind(null)).toBe('file');
  });
});
