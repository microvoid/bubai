import { mobileI18n } from '@/i18n';
import { Alert } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system';
import type { BubaiClient } from '@bubai/chat-client';
import type { StagedAttachment } from '../store/reconcileTimeline';
import {
  MAX_ATTACHMENT_BYTES,
  resolvePickedAssetMeta,
  resolveStagedExtension,
  type PickedAssetInput,
} from './attachmentMeta';

export {
  MAX_ATTACHMENT_BYTES,
  resolvePickedAssetMeta,
  resolveStagedExtension,
  type PickedAssetInput,
};

const STAGED_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stagingDirectory() {
  if (!FileSystem.documentDirectory) {
    throw new Error(
      mobileI18n.t(
        'chat:attachments.storageUnavailable',
        'Unable to access local attachment storage',
      ),
    );
  }
  return FileSystem.documentDirectory + 'bubai-outbox/';
}

function resolveStagedFilename(fileOrId: string | StagedAttachment): string | null {
  if (typeof fileOrId === 'string') {
    return STAGED_UUID_PATTERN.test(fileOrId) ? fileOrId : null;
  }
  if (!fileOrId || typeof fileOrId.id !== 'string' || !STAGED_UUID_PATTERN.test(fileOrId.id)) {
    return null;
  }
  return fileOrId.id + resolveStagedExtension(fileOrId.name ?? '', fileOrId.mimeType ?? '');
}

export function stagedUri(fileOrId: string | StagedAttachment): string {
  const filename = resolveStagedFilename(fileOrId);
  if (!filename) {
    throw new Error(
      mobileI18n.t('chat:attachments.invalidLocal', 'Invalid local attachment'),
    );
  }
  return stagingDirectory() + filename;
}

export function safeStagedUri(fileOrId: string | StagedAttachment): string | null {
  const filename = resolveStagedFilename(fileOrId);
  if (!filename) {
    return null;
  }
  try {
    const baseDir = FileSystem.documentDirectory;
    if (!baseDir) return null;
    return baseDir + 'bubai-outbox/' + filename;
  } catch {
    return null;
  }
}

export async function removeStaged(files: readonly StagedAttachment[] = []) {
  const uris: string[] = [];
  for (const file of files) {
    const primaryUri = stagedUri(file);
    const legacyUri = stagedUri(file.id);
    uris.push(primaryUri);
    if (legacyUri !== primaryUri) {
      uris.push(legacyUri);
    }
  }
  await Promise.all(uris.map((uri) => FileSystem.deleteAsync(uri, { idempotent: true })));
}

export async function uploadStaged(
  client: BubaiClient,
  file: StagedAttachment,
  target: string,
  signal?: AbortSignal,
) {
  const targetUri = stagedUri(file);
  if (!(await FileSystem.getInfoAsync(targetUri)).exists) {
    const legacyUri = stagedUri(file.id);
    if (targetUri !== legacyUri && (await FileSystem.getInfoAsync(legacyUri)).exists) {
      await FileSystem.copyAsync({ from: legacyUri, to: targetUri });
    } else {
      throw new Error(
        mobileI18n.t(
          'chat:attachments.localMissing',
          'Local attachment is missing. Please select the file again.',
        ),
      );
    }
  }
  const nativeFile = { uri: targetUri, name: file.name, type: file.mimeType } as unknown as Blob;
  const data = new FormData();
  data.append('channelId', target);
  data.append('file', nativeFile);
  return client.uploadFile(data, { signal });
}

export async function pickAttachments() {
  const source = await new Promise<'images' | 'files' | null>((resolve) => {
    Alert.alert(
      mobileI18n.t('chat:attachments.addTitle', 'Add attachment'),
      undefined,
      [
        {
          text: mobileI18n.t('chat:attachments.photosAndVideos', 'Photos & Videos'),
          onPress: () => resolve('images'),
        },
        {
          text: mobileI18n.t('chat:attachments.files', 'Files'),
          onPress: () => resolve('files'),
        },
        {
          text: mobileI18n.t('common:actions.cancel'),
          style: 'cancel',
          onPress: () => resolve(null),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(null) },
    );
  });
  if (!source) return [];
  const picked =
    source === 'images'
      ? await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images', 'videos'],
          allowsMultipleSelection: true,
          videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
        })
      : await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
  if (picked.canceled) return [];
  await FileSystem.makeDirectoryAsync(stagingDirectory(), { intermediates: true });
  const files: StagedAttachment[] = [];
  try {
    for (const asset of picked.assets) {
      const { name, mimeType } = resolvePickedAssetMeta(asset);
      const file = {
        id: globalThis.expo.uuidv4(),
        name,
        mimeType,
      };
      files.push(file);
      await FileSystem.copyAsync({ from: asset.uri, to: stagedUri(file) });
    }
    return files;
  } catch (error) {
    await removeStaged(files);
    throw error;
  }
}
