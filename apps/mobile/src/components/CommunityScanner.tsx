import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Linking, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View,
} from 'react-native';
import Animated, {
  Extrapolation,
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { islandFrame } from '@/services/islandGeometry';
import { scannerPortalTarget, scannerSpring } from '@/services/scannerPortal';
import { useReduceMotion } from '@/theme/motion';

const CommunityScanner = React.memo(function CommunityScanner({ progress, onRead, onBack }: {
  progress: SharedValue<number>;
  onRead: (value: string) => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const [permission, request] = useCameraPermissions();
  const reduceMotion = useReduceMotion();
  const [closing, setClosing] = useState(false);
  const handled = useRef(false);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Hiding the status bar may change the live safe area. Keep the top
  // edge captured on entry while the portal covers that part of the screen.
  const [entryTop] = useState(insets.top);
  const origin = islandFrame({ width, height, topInset: Math.max(insets.top, entryTop),
    iosPhone: Platform.OS === 'ios' && !Platform.isPad && !Platform.isTV });
  const usesIsland = origin !== null;

  const notifyBack = useCallback(() => {
    onBackRef.current();
  }, []);

  useEffect(() => {
    cancelAnimation(progress);
    if (!usesIsland || reduceMotion) {
      progress.value = closing ? 0 : 1;
      if (closing) onBackRef.current();
      return;
    }
    progress.value = withSpring(
      closing ? 0 : 1,
      scannerSpring(closing),
      (finished) => {
        if (closing && finished) {
          runOnJS(notifyBack)();
        }
      },
    );
    return () => cancelAnimation(progress);
  }, [closing, notifyBack, progress, reduceMotion, usesIsland]);

  const close = useCallback(() => {
    if (handled.current) return;
    handled.current = true;
    setClosing(true);
  }, []);

  const target = origin ? scannerPortalTarget(width, height, origin) : null;
  const originX = origin?.x ?? 0;
  const originY = origin?.y ?? 0;
  const originW = origin?.width ?? 0;
  const originH = origin?.height ?? 0;
  const targetX = target?.x ?? 0;
  const targetW = target?.width ?? 0;
  const targetH = target?.height ?? 0;
  const targetR = target?.cornerRadius ?? 40;

  const scrimAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 1], [0, 0.12], Extrapolation.CLAMP),
  }));

  const portalAnimatedStyle = useAnimatedStyle(
    () => ({
      left: interpolate(progress.value, [0, 1], [originX, targetX], Extrapolation.CLAMP),
      top: originY,
      width: interpolate(progress.value, [0, 1], [originW, targetW], Extrapolation.CLAMP),
      height: interpolate(progress.value, [0, 1], [originH, targetH], Extrapolation.CLAMP),
      borderRadius: interpolate(progress.value, [0, 1], [originH / 2, targetR], Extrapolation.CLAMP),
    }),
    [originH, originW, originX, originY, targetH, targetR, targetW, targetX],
  );

  const cameraAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.18, 1], [0, 1], Extrapolation.CLAMP),
  }));

  const camera = permission?.granted ? (
    <>
      <CameraView
        testID="scanner-camera"
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={({ data }) => {
          if (!data || handled.current) return;
          handled.current = true;
          if (usesIsland) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          onRead(data);
        }}
      />
      {usesIsland
        ? <Text pointerEvents="none" style={styles.guide}>{t('auth:community.scanQrCode', 'Scan QR code')}</Text>
        : <View pointerEvents="none" style={styles.frame} />}
    </>
  ) : (
    <ScrollView testID="scanner-permission" contentContainerStyle={styles.request} style={styles.permissionScroll}>
      <Text style={styles.heading}>{t('auth:community.scanCommunityQr', 'Scan community QR code')}</Text>
      <Text style={styles.help}>{t('auth:community.cameraPermissionHelp', 'Allow BubAI to access your camera, then align the community QR code inside the frame.')}</Text>
      {permission && (
        <Pressable accessibilityRole="button" style={styles.button}
          onPress={() => permission.canAskAgain ? void request() : void Linking.openSettings()}>
          <Text style={styles.action}>{permission.canAskAgain ? t('auth:community.allowCamera', 'Allow camera access') : t('auth:community.openSystemSettings', 'Open system settings')}</Text>
        </Pressable>
      )}
    </ScrollView>
  );

  if (!origin || !target) return (
    <View
      accessibilityViewIsModal
      onAccessibilityEscape={close}
      style={[styles.fullscreen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
    >
      <View style={styles.fullscreenCamera}>
        {camera}
        <Pressable accessibilityRole="button" onPress={close} style={styles.back}>
          <Text style={styles.action}>{t('common:actions.back')}</Text>
        </Pressable>
      </View>
    </View>
  );

  return (
    <View style={StyleSheet.absoluteFill} accessibilityViewIsModal onAccessibilityEscape={close}>
      <StatusBar hidden />
      <Pressable testID="scanner-dismiss" accessibilityRole="button" accessibilityLabel={t('common:actions.back')}
        onPress={close} style={StyleSheet.absoluteFill}>
        <Animated.View pointerEvents="none" style={[styles.scrim, scrimAnimatedStyle]} />
      </Pressable>
      <Animated.View testID="scanner-island" style={[styles.portal, portalAnimatedStyle]}>
        <Animated.View
          style={[styles.camera, { width: target.width, height: target.height }, cameraAnimatedStyle]}
        >
          {camera}
        </Animated.View>
      </Animated.View>
    </View>
  );
});

export default CommunityScanner;

const styles = StyleSheet.create({
  fullscreen: { ...StyleSheet.absoluteFillObject, backgroundColor: '#151519' },
  fullscreenCamera: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  portal: {
    position: 'absolute', overflow: 'hidden', alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#000', borderCurve: 'continuous',
  },
  camera: { alignItems: 'center', justifyContent: 'center' },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: '#000' },
  guide: { fontSize: 16, fontWeight: '600', color: '#fff' },
  permissionScroll: { alignSelf: 'stretch' },
  request: { flexGrow: 1, justifyContent: 'center', padding: 24, gap: 16, alignItems: 'center' },
  heading: { fontSize: 22, fontWeight: '700', color: '#fff' },
  help: { fontSize: 16, textAlign: 'center', color: '#ddd' },
  button: {
    paddingVertical: 13, paddingHorizontal: 26, borderRadius: 30, backgroundColor: '#414149',
  },
  frame: { width: '72%', aspectRatio: 1, borderRadius: 24, borderColor: '#fff', borderWidth: 2 },
  action: { fontSize: 16, color: '#fff', fontWeight: '600' },
  back: {
    position: 'absolute', bottom: 20, borderRadius: 28, paddingHorizontal: 24, paddingVertical: 14,
    backgroundColor: '#29292c',
  },
});
