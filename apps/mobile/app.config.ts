import type { ExpoConfig } from 'expo/config';

const variant = process.env.APP_VARIANT || 'development';
const isProd = variant === 'production';
const isPreview = variant === 'preview';
const suffix = isProd ? '' : isPreview ? '.preview' : '.dev';
const nameSuffix = isProd ? '' : isPreview ? ' Preview' : ' Dev';

const config: ExpoConfig = {
  name: `Bubai${nameSuffix}`,
  slug: 'bubai',
  ...(process.env.EXPO_PUBLIC_EAS_PROJECT_ID?.trim() && {
    extra: { eas: { projectId: process.env.EXPO_PUBLIC_EAS_PROJECT_ID.trim() } },
  }),
  scheme: 'bubai',
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  splash: {
    image: './assets/splash-icon.png',
    resizeMode: 'contain',
    backgroundColor: '#121214',
  },
  newArchEnabled: true,
  ios: {
    supportsTablet: true,
    bundleIdentifier: `com.bubai.app${suffix}`,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: !isProd,
        NSAllowsLocalNetworking: true,
      },
    },
  },
  android: {
    package: `com.bubai.app${suffix}`,
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#6846EF',
    },
    edgeToEdgeEnabled: true,
    softwareKeyboardLayoutMode: 'resize',
  },
  locales: {
    en: './locales/native/en.json',
    'zh-Hans': './locales/native/zh-Hans.json',
    'zh-Hant': './locales/native/zh-Hant.json',
    ja: './locales/native/ja.json',
    ko: './locales/native/ko.json',
    es: './locales/native/es.json',
    fr: './locales/native/fr.json',
    de: './locales/native/de.json',
    'pt-BR': './locales/native/pt-BR.json',
    ru: './locales/native/ru.json',
  },
  plugins: [
    ['expo-camera', { cameraPermission: 'Allow BubAI to use the camera to scan workspace QR codes.', recordAudioAndroid: false }],
    ['expo-image-picker', { photosPermission: 'Allow BubAI to access your photo library to send images and videos.' }],
    'expo-router',
    'expo-secure-store',
    'expo-notifications',
    ['expo-audio', { microphonePermission: 'Allow BubAI to record voice messages to send to agents.' }],
    './plugins/withXcode26FmtFix',
  ],
  experiments: {
    typedRoutes: true,
  },
};

export default config;
