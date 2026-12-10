import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { BubaiClient } from '@bubai/chat-client';

let mockDocumentDirectory: string | null = 'file:///var/mobile/Documents/';
let mockExistingUris: Set<string> | null = null;
let mockGetInfoCalls: string[] = [];
let mockCopyCalls: Array<{ from: string; to: string }> = [];
let mockDeleteCalls: Array<{ uri: string; options?: { idempotent?: boolean } }> = [];
let mockAlertHandler:
  | ((
      title: string,
      message?: string,
      buttons?: Array<{ text?: string; onPress?: () => void }>,
    ) => void)
  | null = null;
let mockImagePickerResult: {
  canceled: boolean;
  assets: Array<{
    uri: string;
    fileName?: string | null;
    mimeType?: string | null;
    type?: string | null;
  }>;
} = { canceled: true, assets: [] };

function installMocks() {
  mock.module('expo-localization', () => ({
    getLocales: () => [{ languageTag: 'zh-CN', languageCode: 'zh', regionCode: 'CN' }],
  }));

  mock.module('expo-sqlite/kv-store', () => ({
    default: {
      getItemSync: () => null,
      setItemSync: () => {},
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    },
  }));

  mock.module('react-native', () => ({
    Alert: {
      alert: (
        title: string,
        message?: string,
        buttons?: Array<{ text?: string; onPress?: () => void }>,
      ) => {
        mockAlertHandler?.(title, message, buttons);
      },
    },
    AppState: {
      currentState: 'active',
      addEventListener: () => ({ remove: () => {} }),
    },
    InteractionManager: {
      runAfterInteractions: (fn: () => void) => {
        fn();
        return { cancel: () => {} };
      },
    },
  }));

  mock.module('expo-document-picker', () => ({
    getDocumentAsync: async () => ({ canceled: true, assets: [] }),
  }));

  mock.module('expo-image-picker', () => ({
    VideoExportPreset: { Passthrough: 0 },
    launchImageLibraryAsync: async () => mockImagePickerResult,
  }));

  mock.module('expo-file-system', () => ({
    documentDirectory: mockDocumentDirectory,
    deleteAsync: async (uri: string, options?: { idempotent?: boolean }) => {
      mockDeleteCalls.push({ uri, options });
      mockExistingUris?.delete(uri);
    },
    getInfoAsync: async (uri: string) => {
      mockGetInfoCalls.push(uri);
      return { exists: mockExistingUris ? mockExistingUris.has(uri) : true };
    },
    makeDirectoryAsync: async () => {},
    copyAsync: async (params: { from: string; to: string }) => {
      mockCopyCalls.push(params);
      mockExistingUris?.add(params.to);
    },
  }));
}

installMocks();

const { MAX_ATTACHMENT_BYTES, resolvePickedAssetMeta, resolveStagedExtension } = await import(
  './attachmentMeta'
);
const { pickAttachments, removeStaged, safeStagedUri, stagedUri, uploadStaged } = await import(
  './pickAttachments'
);

beforeEach(() => {
  mockDocumentDirectory = 'file:///var/mobile/Documents/';
  mockExistingUris = null;
  mockGetInfoCalls = [];
  mockCopyCalls = [];
  mockDeleteCalls = [];
  mockAlertHandler = null;
  mockImagePickerResult = { canceled: true, assets: [] };
  installMocks();
});

afterEach(() => {
  mock.restore();
});

describe('resolvePickedAssetMeta', () => {
  test('maps iOS .mov without mimeType to video/quicktime', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///var/mobile/Containers/Data/IMG_0012.MOV',
      fileName: 'IMG_0012.MOV',
      type: 'video',
    });
    expect(result).toEqual({
      name: 'IMG_0012.MOV',
      mimeType: 'video/quicktime',
    });
  });

  test('falls back to video/mp4 and appends .mp4 for extensionless video asset', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///var/mobile/cache/clip_01',
      fileName: 'clip_01',
      mimeType: 'video',
      type: 'video',
    });
    expect(result).toEqual({
      name: 'clip_01.mp4',
      mimeType: 'video/mp4',
    });
  });

  test('preserves valid existing video/mp4 mimeType', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///tmp/demo.mp4',
      fileName: 'demo.mp4',
      mimeType: 'video/mp4',
      type: 'video',
    });
    expect(result).toEqual({
      name: 'demo.mp4',
      mimeType: 'video/mp4',
    });
  });

  test('detects .heic image mimeType from extension when mimeType is missing', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///var/mobile/Media/IMG_9999.HEIC',
      type: 'image',
    });
    expect(result).toEqual({
      name: 'IMG_9999.HEIC',
      mimeType: 'image/heic',
    });
  });

  test('falls back to image/jpeg and appends .jpg for extensionless image asset', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///tmp/photo_raw',
      fileName: 'photo_raw',
      type: 'image',
    });
    expect(result).toEqual({
      name: 'photo_raw.jpg',
      mimeType: 'image/jpeg',
    });
  });

  test('throws Chinese size limit error when fileSize or size exceeds 100MB', () => {
    expect(() =>
      resolvePickedAssetMeta({
        uri: 'file:///tmp/big.mov',
        fileName: 'big.mov',
        fileSize: MAX_ATTACHMENT_BYTES + 1,
        type: 'video',
      }),
    ).toThrow('文件“big.mov”超过 100MB 限制，请压缩后再发送。');

    expect(() =>
      resolvePickedAssetMeta({
        uri: 'file:///tmp/archive.zip',
        name: 'archive.zip',
        size: MAX_ATTACHMENT_BYTES + 1024,
      }),
    ).toThrow('文件“archive.zip”超过 100MB 限制，请压缩后再发送。');
  });

  test('allows files exactly equal to 100MB', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///tmp/exact.mp4',
      fileName: 'exact.mp4',
      fileSize: MAX_ATTACHMENT_BYTES,
      type: 'video',
    });
    expect(result).toEqual({
      name: 'exact.mp4',
      mimeType: 'video/mp4',
    });
  });

  test('falls back to application/octet-stream for unknown generic files', () => {
    const result = resolvePickedAssetMeta({
      uri: 'file:///tmp/data.bin',
      name: 'data.bin',
    });
    expect(result).toEqual({
      name: 'data.bin',
      mimeType: 'application/octet-stream',
    });
  });
});

describe('resolveStagedExtension', () => {
  test('maps whitelisted MIME types (including parameters and mixed case) to canonical extensions', () => {
    expect(resolveStagedExtension('photo', 'image/png')).toBe('.png');
    expect(resolveStagedExtension('PHOTO.PNG', 'Image/PNG; charset=utf-8')).toBe('.png');
    expect(resolveStagedExtension('camera.jpeg', 'IMAGE/JPEG; quality=90')).toBe('.jpg');
    expect(resolveStagedExtension('camera.jpg', 'image/jpg')).toBe('.jpg');
    expect(resolveStagedExtension('IMG_9999.HEIC', 'image/heic')).toBe('.heic');
    expect(resolveStagedExtension('IMG_9999.HEIF', 'IMAGE/HEIF')).toBe('.heic');
    expect(resolveStagedExtension('IMG_0012.MOV', 'video/quicktime')).toBe('.mov');
    expect(resolveStagedExtension('clip.mp4', 'video/mp4')).toBe('.mp4');
    expect(resolveStagedExtension('contract', 'application/pdf')).toBe('.pdf');
    expect(resolveStagedExtension('notes', 'text/plain; charset=utf-8')).toBe('.txt');
    expect(resolveStagedExtension('readme', 'text/markdown')).toBe('.md');
    expect(resolveStagedExtension('payload', 'application/json')).toBe('.json');
    expect(resolveStagedExtension('bundle', 'application/zip')).toBe('.zip');
    expect(resolveStagedExtension('voice', 'audio/x-m4a')).toBe('.m4a');
    expect(resolveStagedExtension('wrong.jpeg', 'image/png')).toBe('.png');
  });

  test('falls back to safe lowercased filename extension when MIME is unmapped or octet-stream', () => {
    expect(
      resolveStagedExtension(
        'Quarterly_Report.DOCX',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('.docx');
    expect(resolveStagedExtension('Archive.Tar.GZ', 'application/octet-stream')).toBe('.gz');
    expect(resolveStagedExtension('DATA.BIN', 'application/octet-stream')).toBe('.bin');
    expect(resolveStagedExtension('MixedCase.A1b2C3', 'application/x-custom')).toBe('.a1b2c3');
  });

  test('returns empty string for unknown extensionless files, overly long extensions, and traversal or special-character payloads', () => {
    expect(resolveStagedExtension('README', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('trailing.', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('.env', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('..png', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('file.toolongextension', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('', '')).toBe('');

    // Path traversal & special character payloads
    expect(resolveStagedExtension('../../../etc/passwd', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('photo.png/../../etc/passwd', 'application/octet-stream')).toBe(
      '',
    );
    expect(resolveStagedExtension('photo.png/..', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('photo.png\\..\\evil', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.p/ng', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.p\\ng', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.png?foo=1', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.png#frag', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.png;rm', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.png%00', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.png\0exe', 'application/octet-stream')).toBe('');
    expect(resolveStagedExtension('bad.a b', 'application/octet-stream')).toBe('');
  });
});

describe('safeStagedUri', () => {
  test('returns local file:// URI with extension for StagedAttachment and remains backward compatible for bare UUID strings', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(safeStagedUri(id)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}`);
    expect(stagedUri(id)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}`);

    const upper = '550E8400-E29B-41D4-A716-446655440000';
    expect(safeStagedUri(upper)).toBe(`file:///var/mobile/Documents/bubai-outbox/${upper}`);

    const pngFile = { id, name: 'screenshot.png', mimeType: 'image/png' };
    expect(stagedUri(pngFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}.png`);
    expect(safeStagedUri(pngFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}.png`);

    const movFile = { id, name: 'IMG_0012.MOV', mimeType: 'video/quicktime' };
    expect(stagedUri(movFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}.mov`);
    expect(safeStagedUri(movFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}.mov`);

    const rawFile = { id, name: 'README', mimeType: 'application/octet-stream' };
    expect(stagedUri(rawFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}`);
    expect(safeStagedUri(rawFile)).toBe(`file:///var/mobile/Documents/bubai-outbox/${id}`);
  });

  test('returns null without throwing for invalid UUIDs or path traversal attempts', () => {
    expect(safeStagedUri('')).toBeNull();
    expect(safeStagedUri('not-a-uuid')).toBeNull();
    expect(safeStagedUri('../550e8400-e29b-41d4-a716-446655440000')).toBeNull();
    expect(safeStagedUri('------------------------------------')).toBeNull();
    expect(safeStagedUri('550e8400/e29b/41d4/a716/446655440000')).toBeNull();
    expect(
      safeStagedUri({
        id: '../550e8400-e29b-41d4-a716-446655440000',
        name: 'shot.png',
        mimeType: 'image/png',
      }),
    ).toBeNull();

    expect(() => stagedUri('------------------------------------')).toThrow();
    expect(() =>
      stagedUri({
        id: '../550e8400-e29b-41d4-a716-446655440000',
        name: 'shot.png',
        mimeType: 'image/png',
      }),
    ).toThrow();
  });

  test('returns null without throwing when documentDirectory is unavailable', () => {
    mockDocumentDirectory = null;
    installMocks();
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const pngFile = { id, name: 'shot.png', mimeType: 'image/png' };
    expect(safeStagedUri(id)).toBeNull();
    expect(safeStagedUri(pngFile)).toBeNull();
    expect(() => stagedUri(id)).toThrow();
    expect(() => stagedUri(pngFile)).toThrow();
  });
});

describe('uploadStaged', () => {
  test('uploads extension-bearing staged file URI in FormData without copying when already staged with extension', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const file = { id, name: 'shot.png', mimeType: 'image/png' };
    const expectedUri = `file:///var/mobile/Documents/bubai-outbox/${id}.png`;
    mockExistingUris = new Set([expectedUri]);

    const appendSpy = spyOn(FormData.prototype, 'append');
    const controller = new AbortController();
    const uploadCalls: Array<{ data: FormData; signal?: AbortSignal }> = [];
    const client = {
      uploadFile: async (data: FormData, opts?: { signal?: AbortSignal }) => {
        uploadCalls.push({ data, signal: opts?.signal });
        return {
          id: 'att-1',
          name: 'shot.png',
          mimeType: 'image/png',
          size: 128,
          url: '/api/uploads/att-1',
        };
      },
    } as unknown as BubaiClient;

    const uploaded = await uploadStaged(client, file, 'ch-1', controller.signal);

    expect(uploaded.id).toBe('att-1');
    expect(mockCopyCalls).toEqual([]);
    expect(mockGetInfoCalls).toEqual([expectedUri]);
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0].signal).toBe(controller.signal);
    expect(appendSpy.mock.calls).toEqual([
      ['channelId', 'ch-1'],
      ['file', { uri: expectedUri, name: 'shot.png', type: 'image/png' }],
    ]);
  });

  test('migrates legacy extensionless staged file to extension-bearing URI before uploading', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const file = { id, name: 'legacy-shot.png', mimeType: 'image/png' };
    const targetUri = `file:///var/mobile/Documents/bubai-outbox/${id}.png`;
    const legacyUri = `file:///var/mobile/Documents/bubai-outbox/${id}`;
    mockExistingUris = new Set([legacyUri]);

    const appendSpy = spyOn(FormData.prototype, 'append');
    const client = {
      uploadFile: async () => ({
        id: 'att-legacy',
        name: 'legacy-shot.png',
        mimeType: 'image/png',
        size: 256,
        url: '/api/uploads/att-legacy',
      }),
    } as unknown as BubaiClient;

    await uploadStaged(client, file, 'ch-legacy');

    expect(mockGetInfoCalls).toEqual([targetUri, legacyUri]);
    expect(mockCopyCalls).toEqual([{ from: legacyUri, to: targetUri }]);
    expect(appendSpy.mock.calls).toEqual([
      ['channelId', 'ch-legacy'],
      ['file', { uri: targetUri, name: 'legacy-shot.png', type: 'image/png' }],
    ]);
  });

  test('throws localMissing error when neither extension-bearing nor legacy file exists', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const file = { id, name: 'missing.png', mimeType: 'image/png' };
    mockExistingUris = new Set();

    const client = {
      uploadFile: async () => {
        throw new Error('uploadFile should not be called');
      },
    } as unknown as BubaiClient;

    await expect(uploadStaged(client, file, 'ch-1')).rejects.toThrow();
    expect(mockGetInfoCalls).toEqual([
      `file:///var/mobile/Documents/bubai-outbox/${id}.png`,
      `file:///var/mobile/Documents/bubai-outbox/${id}`,
    ]);
    expect(mockCopyCalls).toEqual([]);
  });

  test('skips duplicate legacy lookup when attachment resolves to no extension and is missing', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const file = { id, name: 'README', mimeType: 'application/octet-stream' };
    mockExistingUris = new Set();

    const client = {
      uploadFile: async () => {
        throw new Error('uploadFile should not be called');
      },
    } as unknown as BubaiClient;

    await expect(uploadStaged(client, file, 'ch-1')).rejects.toThrow();
    expect(mockGetInfoCalls).toEqual([`file:///var/mobile/Documents/bubai-outbox/${id}`]);
  });
});

describe('pickAttachments', () => {
  test('stages picked images into extension-bearing outbox path', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    mockAlertHandler = (_title, _message, buttons) => {
      buttons?.[0]?.onPress?.();
    };
    mockImagePickerResult = {
      canceled: false,
      assets: [
        {
          uri: 'file:///var/mobile/tmp/IMG_1001.PNG',
          fileName: 'IMG_1001.PNG',
          mimeType: 'image/png',
          type: 'image',
        },
      ],
    };

    const prevExpo = (globalThis as { expo?: unknown }).expo;
    (globalThis as { expo?: unknown }).expo = { uuidv4: () => id };
    try {
      const staged = await pickAttachments();
      expect(staged).toEqual([{ id, name: 'IMG_1001.PNG', mimeType: 'image/png' }]);
      expect(mockCopyCalls).toEqual([
        {
          from: 'file:///var/mobile/tmp/IMG_1001.PNG',
          to: `file:///var/mobile/Documents/bubai-outbox/${id}.png`,
        },
      ]);
    } finally {
      (globalThis as { expo?: unknown }).expo = prevExpo;
    }
  });
});

describe('removeStaged', () => {
  test('deletes both extension-bearing and legacy extensionless paths idempotently', async () => {
    const id1 = '550e8400-e29b-41d4-a716-446655440000';
    const id2 = '660e8400-e29b-41d4-a716-446655440000';
    await removeStaged([
      { id: id1, name: 'shot.png', mimeType: 'image/png' },
      { id: id2, name: 'README', mimeType: 'application/octet-stream' },
    ]);

    expect(mockDeleteCalls).toEqual([
      {
        uri: `file:///var/mobile/Documents/bubai-outbox/${id1}.png`,
        options: { idempotent: true },
      },
      {
        uri: `file:///var/mobile/Documents/bubai-outbox/${id1}`,
        options: { idempotent: true },
      },
      {
        uri: `file:///var/mobile/Documents/bubai-outbox/${id2}`,
        options: { idempotent: true },
      },
    ]);
  });
});
