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
  type PickedAssetInput,
} from './attachmentMeta';

export { MAX_ATTACHMENT_BYTES, resolvePickedAssetMeta, type PickedAssetInput };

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

export function stagedUri(id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    throw new Error(
      mobileI18n.t('chat:attachments.invalidLocal', 'Invalid local attachment'),
    );
  }
  return stagingDirectory() + id;
}

export async function removeStaged(files: StagedAttachment[] = []) {
  await Promise.all(files.map(file => FileSystem.deleteAsync(stagedUri(file.id), { idempotent: true })));
}

export async function uploadStaged(client: BubaiClient, file: StagedAttachment,
  target: string, signal?: AbortSignal) {
  const uri = stagedUri(file.id);
  if (!(await FileSystem.getInfoAsync(uri)).exists) {
    throw new Error(
      mobileI18n.t(
        'chat:attachments.localMissing',
        'Local attachment is missing. Please select the file again.',
      ),
    );
  }
  const nativeFile = { uri, name: file.name, type: file.mimeType } as unknown as Blob;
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
      await FileSystem.copyAsync({ from: asset.uri, to: stagedUri(file.id) });
    }
    return files;
  } catch (error) {
    await removeStaged(files);
    throw error;
  }
}
