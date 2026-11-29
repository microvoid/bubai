import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo, Animated, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { islandFrame } from '@/services/islandGeometry';
import { scannerPortalTarget, scannerSpring } from '@/services/scannerPortal';

export default function CommunityScanner({ progress, onRead, onBack }: {
  progress: Animated.Value;
  onRead: (value: string) => void;
  onBack: () => void;
}) {
  const [permission, request] = useCameraPermissions();
  const [reduceMotion, setReduceMotion] = useState<boolean | null>(null);
  const [closing, setClosing] = useState(false);
  const handled = useRef(false);
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // Hiding the status bar may change the live safe area. Keep the top
  // edge captured on entry while the portal covers that part of the screen.
  const [entryTop] = useState(insets.top);
  const origin = islandFrame({ width, height, topInset: Math.max(insets.top, entryTop),
    iosPhone: Platform.OS === 'ios' && !Platform.isPad && !Platform.isTV });
  const usesIsland = origin !== null;

  useEffect(() => {
    let active = true;
    let changed = false;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      changed = true;
      setReduceMotion(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (active && !changed) setReduceMotion(value);
    }).catch(() => { if (active && !changed) setReduceMotion(true); });
    return () => { active = false; subscription.remove(); };
  }, []);

  useEffect(() => {
    if (!usesIsland || reduceMotion === true) {
      progress.setValue(closing ? 0 : 1);
      if (closing) onBack();
      return;
    }
    if (reduceMotion === null) return;
    const transition = Animated.spring(progress, {
      ...scannerSpring(closing), toValue: closing ? 0 : 1, useNativeDriver: false,
    });
    transition.start(({ finished }) => { if (closing && finished) onBack(); });
    return () => transition.stop();
  }, [closing, onBack, progress, reduceMotion, usesIsland]);

  const close = useCallback(() => {
    if (handled.current) return;
    handled.current = true;
    setClosing(true);
  }, []);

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
        ? <Text pointerEvents="none" style={styles.guide}>扫描二维码</Text>
        : <View pointerEvents="none" style={styles.frame} />}
    </>
  ) : (
    <ScrollView testID="scanner-permission" contentContainerStyle={styles.request} style={styles.permissionScroll}>
      <Text style={styles.heading}>扫描社区二维码</Text>
      <Text style={styles.help}>允许 Bubai 使用相机，然后将社区二维码放入取景框。</Text>
      {permission && (
        <Pressable accessibilityRole="button" style={styles.button}
          onPress={() => permission.canAskAgain ? void request() : void Linking.openSettings()}>
          <Text style={styles.action}>{permission.canAskAgain ? '允许使用相机' : '打开系统设置'}</Text>
        </Pressable>
      )}
    </ScrollView>
  );

  if (!origin) return (
    <View style={[styles.fullscreen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <View style={styles.fullscreenCamera}>
        {camera}
        <Pressable accessibilityRole="button" onPress={close} style={styles.back}>
          <Text style={styles.action}>返回</Text>
        </Pressable>
      </View>
    </View>
  );

  const target = scannerPortalTarget(width, height, origin);
  const tween = (from: number, to: number) => progress.interpolate({
    inputRange: [0, 1], outputRange: [from, to], extrapolate: 'clamp',
  });
  return (
    <View style={StyleSheet.absoluteFill} accessibilityViewIsModal onAccessibilityEscape={close}>
      <StatusBar hidden />
      <Pressable testID="scanner-dismiss" accessibilityRole="button" accessibilityLabel="返回"
        onPress={close} style={StyleSheet.absoluteFill}>
        <Animated.View pointerEvents="none" style={[styles.scrim, { opacity: tween(0, 0.12) }]} />
      </Pressable>
      <Animated.View testID="scanner-island" style={[styles.portal, {
        left: tween(origin.x, target.x), top: origin.y,
        width: tween(origin.width, target.width), height: tween(origin.height, target.height),
        borderRadius: tween(origin.height / 2, target.cornerRadius),
      }]}>
        <Animated.View style={[styles.camera, { width: target.width, height: target.height,
          opacity: progress.interpolate({inputRange: [0.18, 1], outputRange: [0, 1], extrapolate: 'clamp'}),
        }]}>
          {camera}
        </Animated.View>
      </Animated.View>
    </View>
  );
}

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
