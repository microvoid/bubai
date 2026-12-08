import * as Notifications from 'expo-notifications';
import Storage from 'expo-sqlite/kv-store';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { BubaiClient } from '@bubai/chat-client';
import { getActiveLocale, mobileI18n } from '@/i18n';

type PushDevice = { token: string; owner: string | null };
function readDevice(value: string | null): PushDevice | null {
  if (!value) return null;
  if (value.startsWith('Expo')) return { token: value, owner: null };
  try {
    const device = JSON.parse(value);
    return typeof device?.token === 'string' &&
      typeof device?.owner === 'string'
      ? device
      : null;
  } catch {
    return null;
  }
}

export function migrateLegacyDevice(storageKey: string, owner: string) {
  let raw: string | null = null;
  try {
    raw = Storage.getItemSync(storageKey);
  } catch {
    raw = null;
  }
  const device = readDevice(raw);
  if (device && device.owner === null) {
    void Storage.setItem(
      storageKey,
      JSON.stringify({ token: device.token, owner }),
    ).catch(() => {});
  }
}

export async function deviceIsRegistered(storageKey: string, owner: string) {
  const device = readDevice(await Storage.getItem(storageKey));
  if (!device || device.owner !== owner) return false;
  return (await Notifications.getPermissionsAsync()).granted;
}

export async function registerPushDevice(
  client: BubaiClient,
  storageKey: string,
  owner: string,
  locale?: string | null,
) {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') {
    throw new Error(
      mobileI18n.t(
        'settings:notifications.unsupportedPlatform',
        'Push notifications are not supported on this platform',
      ),
    );
  }
  const projectId =
    Constants.easConfig?.projectId ||
    Constants.expoConfig?.extra?.eas?.projectId;
  if (!projectId) {
    throw new Error(
      mobileI18n.t(
        'settings:notifications.missingProjectId',
        'EXPO_PUBLIC_EAS_PROJECT_ID is not configured for this build.',
      ),
    );
  }
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('messages', {
      name: mobileI18n.t('settings:notifications.channelMessages', 'Messages'),
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  }
  const permission = await Notifications.requestPermissionsAsync();
  if (!permission.granted) {
    throw new Error(
      mobileI18n.t(
        'settings:notifications.permissionRequired',
        'Please allow notifications in system settings',
      ),
    );
  }
  const device = await Notifications.getExpoPushTokenAsync({ projectId });
  const activeLocale = locale ?? getActiveLocale();
  await client.registerPushDevice({
    token: String(device.data),
    platform: Platform.OS,
    locale: activeLocale,
  });
  await Storage.setItem(
    storageKey,
    JSON.stringify({ token: String(device.data), owner }),
  );
}

export const registerDevice = registerPushDevice;

export async function syncPushDeviceLocale(
  client: BubaiClient,
  storageKey: string,
  owner: string,
  locale?: string | null,
) {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios') return;
  const device = readDevice(await Storage.getItem(storageKey));
  if (!device || device.owner !== owner) return;
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) return;
  await client.registerPushDevice({
    token: device.token,
    platform: Platform.OS,
    locale: locale ?? getActiveLocale(),
  });
}

export async function unregisterDevice(
  client: BubaiClient,
  storageKey: string,
  owner: string,
) {
  const stored = await Storage.getItem(storageKey);
  const device = readDevice(stored);
  if (!device || (device.owner && device.owner !== owner)) return;
  await client.unregisterPush(device.token);
  if ((await Storage.getItem(storageKey)) === stored)
    await Storage.removeItem(storageKey);
}
