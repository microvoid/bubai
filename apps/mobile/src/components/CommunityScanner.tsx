import { CameraView, useCameraPermissions } from 'expo-camera';
import React, { useRef } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

export default function CommunityScanner({
  onRead,
  onBack,
}: {
  onRead: (value: string) => void;
  onBack: () => void;
}) {
  const [permission, request] = useCameraPermissions();
  const consumed = useRef(false);
  return (
    <View style={styles.root}>
      {permission?.granted ? (
        <>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => {
              if (consumed.current || !data) return;
              consumed.current = true;
              onRead(data);
            }}
          />
          <View pointerEvents="none" style={styles.frame} />
        </>
      ) : (
        <View style={styles.request}>
          <Text style={styles.heading}>扫描社区二维码</Text>
          <Text style={styles.help}>
            允许 Bubai 使用相机，然后将社区二维码放入取景框。
          </Text>
          {permission && (
            <Pressable
              accessibilityRole="button"
              style={styles.button}
              onPress={() =>
                permission.canAskAgain
                  ? void request()
                  : void Linking.openSettings()
              }
            >
              <Text style={styles.action}>
                {permission.canAskAgain ? '允许使用相机' : '打开系统设置'}
              </Text>
            </Pressable>
          )}
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        onPress={onBack}
        style={styles.back}
      >
        <Text style={styles.action}>返回</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#151519',
  },
  request: { padding: 24, gap: 16, alignItems: 'center' },
  heading: { fontSize: 22, fontWeight: '700', color: '#fff' },
  help: { fontSize: 16, textAlign: 'center', color: '#ddd' },
  button: {
    paddingVertical: 13,
    paddingHorizontal: 26,
    borderRadius: 30,
    backgroundColor: '#414149',
  },
  frame: {
    width: '72%',
    aspectRatio: 1,
    borderRadius: 24,
    borderColor: '#fff',
    borderWidth: 2,
  },
  action: { fontSize: 16, color: '#fff', fontWeight: '600' },
  back: {
    position: 'absolute',
    bottom: 20,
    borderRadius: 28,
    paddingHorizontal: 24,
    paddingVertical: 14,
    backgroundColor: '#29292c',
  },
});
