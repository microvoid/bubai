import { describe, expect, test } from 'bun:test';
import { MAX_ATTACHMENT_BYTES, resolvePickedAssetMeta } from './attachmentMeta';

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
    ).toThrow('文件「big.mov」超过 100MB 限制，请压缩后再发送');

    expect(() =>
      resolvePickedAssetMeta({
        uri: 'file:///tmp/archive.zip',
        name: 'archive.zip',
        size: MAX_ATTACHMENT_BYTES + 1024,
      }),
    ).toThrow('文件「archive.zip」超过 100MB 限制，请压缩后再发送');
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
