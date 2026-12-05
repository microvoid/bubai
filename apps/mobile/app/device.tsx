import { Ionicons } from '@expo/vector-icons';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { useToast } from '@/components/CopyFeedback';
import { RoundClose, useCloseProfileScreen } from '@/components/ProfileSurface';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { mobileDeviceDecision } from '@/services/auth';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function Device() {
  const { user_code = '', code: codeParam = '' } = useLocalSearchParams<{
    user_code?: string;
    code?: string;
  }>();
  const initialCode = user_code || codeParam;
  const [code, setCode] = useState(initialCode);
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const { serverUrl, authToken } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const router = useRouter();
  const close = useCloseProfileScreen();

  React.useEffect(() => {
    if (initialCode) setCode(initialCode);
  }, [initialCode]);

  async function decide(approve: boolean) {
    if (!serverUrl || !authToken || !code.trim() || busy) return;
    setBusy(true);
    try {
      await mobileDeviceDecision(serverUrl, authToken, code, approve);
      toast(approve ? '设备已授权' : '已拒绝授权');
      router.replace('/(tabs)');
    } catch (error) {
      toast(`设备授权失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]}>
      <View style={styles.topBar}>
        <RoundClose onPress={close} />
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.body}
      >
        <View style={[styles.badge, { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outlineVariant }]}>
          <Ionicons name="terminal-outline" size={24} color={colors.onSurface} />
        </View>
        <Text
          accessibilityRole="header"
          style={[buzzTypography.title, styles.title, { color: colors.onSurface }]}
        >
          CLI 设备授权
        </Text>
        <Text style={[buzzTypography.body, { color: colors.onSurfaceVariant }]}>
          核对并输入终端 CLI 显示的设备码，以允许该设备访问你的 Bubai 工作区。
        </Text>

        <View style={styles.fieldGroup}>
          <Text style={[buzzTypography.caption, styles.label, { color: colors.onSurfaceVariant }]}>
            设备码
          </Text>
          <TextInput
            accessibilityLabel="设备码"
            autoCapitalize="characters"
            autoCorrect={false}
            placeholder="例如 BUB-8421"
            placeholderTextColor={colors.onSurfaceVariant}
            value={code}
            onChangeText={setCode}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={[
              styles.input,
              {
                color: colors.onSurface,
                backgroundColor: colors.surfaceContainerLowest,
                borderColor: focused ? colors.primary : colors.outlineVariant,
                borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
              },
            ]}
          />
        </View>

        {!authToken ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/connect?resume=1')}
            style={({ pressed }) => [
              styles.primaryBtn,
              { backgroundColor: colors.primary, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>登录账号</Text>
          </Pressable>
        ) : (
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              disabled={!code.trim() || busy}
              onPress={() => void decide(true)}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: colors.primary,
                  opacity: !code.trim() || busy ? 0.45 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>
                {busy ? '正在处理…' : '授权此设备'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!code.trim() || busy}
              onPress={() => void decide(false)}
              style={({ pressed }) => [
                styles.secondaryBtn,
                {
                  backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                  borderColor: colors.outlineVariant,
                  opacity: !code.trim() || busy ? 0.45 : 1,
                },
              ]}
            >
              <Text style={[buzzTypography.label, { color: colors.error }]}>拒绝授权</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    paddingHorizontal: 16,
    minHeight: 54,
    justifyContent: 'center',
  },
  body: {
    paddingHorizontal: 22,
    paddingTop: 12,
    paddingBottom: 32,
    gap: 12,
  },
  badge: {
    width: 52,
    height: 52,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  title: {
    fontWeight: '700',
  },
  fieldGroup: {
    marginTop: 8,
    gap: 6,
  },
  label: {
    fontWeight: '600',
  },
  input: {
    minHeight: 50,
    borderRadius: buzzRadii.md,
    paddingHorizontal: 14,
    fontSize: 17,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    letterSpacing: 1.2,
  },
  actions: {
    gap: 10,
    marginTop: 8,
  },
  primaryBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  secondaryBtn: {
    minHeight: 46,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
