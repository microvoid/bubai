import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { BubaiClient } from '@buzz-botmux/chat-client';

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
  const device = readDevice(SecureStore.getItem(storageKey));
  if (device && device.owner === null) {
    SecureStore.setItem(
      storageKey,
      JSON.stringify({ token: device.token, owner }),
    );
  }
}

export async function deviceIsRegistered(storageKey: string, owner: string) {
  const device = readDevice(await SecureStore.getItemAsync(storageKey));
  if (!device || device.owner !== owner) return false;
  return (await Notifications.getPermissionsAsync()).granted;
}

export async function registerDevice(
  client: BubaiClient,
  storageKey: string,
  owner: string,
) {
  if (Platform.OS !== 'android' && Platform.OS !== 'ios')
    throw new Error('此平台不支持推送');
  const projectId =
    Constants.easConfig?.projectId ||
    Constants.expoConfig?.extra?.eas?.projectId;
  if (!projectId)
    throw new Error(
      '此构建未设置 EXPO_PUBLIC_EAS_PROJECT_ID，无法启用推送通知。',
    );
  if (Platform.OS === 'android')
    await Notifications.setNotificationChannelAsync('messages', {
      name: 'Messages',
      importance: Notifications.AndroidImportance.DEFAULT,
    });
  const permission = await Notifications.requestPermissionsAsync();
  if (!permission.granted) throw new Error('请在系统设置中允许通知');
  const device = await Notifications.getExpoPushTokenAsync({ projectId });
  await client.registerPush(String(device.data), Platform.OS);
  await SecureStore.setItemAsync(
    storageKey,
    JSON.stringify({ token: String(device.data), owner }),
  );
}

export async function unregisterDevice(
  client: BubaiClient,
  storageKey: string,
  owner: string,
) {
  const stored = await SecureStore.getItemAsync(storageKey);
  const device = readDevice(stored);
  if (!device || (device.owner && device.owner !== owner)) return;
  await client.unregisterPush(device.token);
  if (SecureStore.getItem(storageKey) === stored)
    await SecureStore.deleteItemAsync(storageKey);
}
