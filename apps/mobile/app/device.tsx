import { buzzTypography } from '@buzz-botmux/design-tokens';
import { BuzzButton, BuzzInput } from '@/components/BuzzComponents';
import { useToast } from '@/components/CopyFeedback';
import { RoundClose, useCloseProfileScreen } from '@/components/ProfileSurface';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { mobileDeviceDecision } from '@/services/auth';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function Device() {
  const { user_code = '' } = useLocalSearchParams<{ user_code: string }>();
  const [code, setCode] = useState(user_code);
  const [busy, setBusy] = useState(false);
  const { serverUrl, authToken } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const router = useRouter();
  const close = useCloseProfileScreen();
  React.useEffect(() => {
    setCode(user_code);
  }, [user_code]);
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
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
      <View
        style={{
          paddingHorizontal: 16,
          minHeight: 64,
          flexDirection: 'row',
          gap: 10,
          alignItems: 'center',
        }}
      >
        <RoundClose onPress={close} />
        <Text
          accessibilityRole="header"
          style={[buzzTypography.title, { color: colors.onSurface }]}
        >
          CLI 设备授权
        </Text>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 20, gap: 12 }}
      >
        <Text style={[buzzTypography.body, { color: colors.onSurfaceVariant }]}>
          输入你正在登录的 CLI 上显示的设备码
        </Text>
        <BuzzInput
          accessibilityLabel="设备码"
          autoCapitalize="characters"
          autoCorrect={false}
          placeholder="设备码"
          value={code}
          onChangeText={setCode}
        />
        {!authToken ? (
          <BuzzButton
            title="登录"
            onPress={() => router.push('/connect?resume=1')}
          />
        ) : (
          <>
            <BuzzButton
              title="授权此设备"
              disabled={!code.trim() || busy}
              onPress={() => void decide(true)}
            />
            <BuzzButton
              title="拒绝授权"
              disabled={!code.trim() || busy}
              onPress={() => void decide(false)}
            />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
