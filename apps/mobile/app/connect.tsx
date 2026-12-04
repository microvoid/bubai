import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Keyboard,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { DEFAULT_SERVER_URL, useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

import { BubaiLogo } from '@/components/BubaiLogo';
import { NavigationGlass } from '@/components/NavigationGlass';
import { CommunityWelcome } from '@/components/CommunityWelcome';
import { readCommunityLink } from '@/services/communityLink';

type ConnectStep =
  'welcome' | 'scan' | 'server' | 'email' | 'otp' | 'password' | 'signup';

export default function ConnectScreen() {
  const router = useRouter();
  const { resume } = useLocalSearchParams<{ resume?: string }>();
  const insets = useSafeAreaInsets();
  const { colors, mode } = useBuzzTheme();
  const {
    serverUrl,
    authRequired,
    authToken,
    instance,
    signUpWithPassword,
    connectToServer,
    sendEmailOtp,
    signInWithOtp,
    signInWithPassword,
  } = useBubai();
  const [inputUrl, setInputUrl] = useState(serverUrl || DEFAULT_SERVER_URL);
  const [invitation, setInvitation] = useState<string | null>(null);
  // QR scan and manual server URL entry points are temporarily disabled; land directly on login.
  const [step, setStep] = useState<ConnectStep>('email');
  const scanProgress = useRef(new Animated.Value(0)).current;
  const finish = (invite = invitation) => {
    if (invite) {
      setInvitation(null);
      setStep('email');
      router.push({ pathname: '/invite/[id]', params: { id: invite } });
    } else if (resume === '1' && router.canGoBack()) router.back();
    else router.replace('/(tabs)');
  };
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [otp, setOtp] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<'email' | 'otp' | 'name' | 'password' | null>(null);

  const goBack = useCallback(() => {
    if (busy) return true;
    setError(null);
    if (step === 'email' || step === 'welcome') {
      if (!router.canGoBack()) return false;
      router.back();
    } else if (step === 'server' || step === 'scan') setStep('email');
    // else if (step === 'email') setStep('server');
    else setStep('email');
    return true;
  }, [busy, router, step]);
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener(
        'hardwareBackPress',
        goBack,
      );
      return () => subscription.remove();
    }, [goBack]),
  );
  const handleConnect = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    Keyboard.dismiss();
    try {
      const link = readCommunityLink(inputUrl, serverUrl);
      const info = await connectToServer(link.server);
      setInvitation(link.invitation);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (info.authRequired && !info.signedIn) {
        setStep('email');
      } else {
        finish(link.invitation);
      }
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(err instanceof Error ? err.message : '无法连接到 Bubai 服务端');
    } finally {
      setBusy(false);
    }
  };

  const handleSendOtp = async () => {
    setBusy(true);
    setError(null);
    try {
      await sendEmailOtp(email);
      setStep('otp');
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送验证码失败');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async () => {
    setBusy(true);
    setError(null);
    try {
      await signInWithOtp(email, otp);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      finish();
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(err instanceof Error ? err.message : '验证码无效或已过期');
    } finally {
      setBusy(false);
    }
  };

  const handlePasswordSignIn = async () => {
    setBusy(true);
    setError(null);
    try {
      if (step === 'signup') {
        if (!(await signUpWithPassword(email, password, name))) {
          setPassword('');
          setStep('email');
          setError('请查收验证邮件，验证后登录。');
          return;
        }
      } else {
        await signInWithPassword(email, password);
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      finish();
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(err instanceof Error ? err.message : '邮箱或密码错误');
    } finally {
      setBusy(false);
    }
  };

  if (step === 'welcome' || step === 'server' || step === 'scan') {
    const scanning = step === 'scan';
    const Scanner: typeof import('@/components/CommunityScanner').default | null =
      scanning ? require('@/components/CommunityScanner').default : null;
    return (
      <View style={[styles.root, { backgroundColor: '#d7d72e' }]}>
        <Animated.View
          style={[styles.root, scanning && {
            opacity: scanProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
            transform: [{ scale: scanProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.96] }) }],
          }]}
          pointerEvents={scanning ? 'none' : 'auto'}
          accessibilityElementsHidden={scanning}
          importantForAccessibility={scanning ? 'no-hide-descendants' : 'auto'}
        >
          <CommunityWelcome
            editing={step === 'server'}
            address={inputUrl}
            busy={busy}
            error={error}
            canClose={router.canGoBack()}
            onAddress={(value) => {
              setInputUrl(value);
              setError(null);
            }}
            onEdit={() => setStep('server')}
            onScan={() => {
              scanProgress.setValue(0);
              setStep('scan');
            }}
            onBack={goBack}
            onContinue={() => void handleConnect()}
          />
        </Animated.View>
        {Scanner && (
          <Scanner
            progress={scanProgress}
            onBack={goBack}
            onRead={(value) => {
              setInputUrl(value);
              try {
                readCommunityLink(value, serverUrl);
                setError(null);
              } catch (err) {
                setError(err instanceof Error ? err.message : '无效的社区链接');
              }
              setStep('server');
            }}
          />
        )}
      </View>
    );
  }
  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: colors.surface,
          paddingTop: Math.max(insets.top, 12),
          paddingBottom: Math.max(insets.bottom, 16),
        },
      ]}
    >
      <KeyboardAvoidingView
        style={styles.inner}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.header}>
          {step !== 'email' ? (
            <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回"
                testID="change-server"
                onPress={goBack}
                style={({ pressed }) => [
                  styles.closeBtn,
                  Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
                ]}
              >
                <Ionicons name="arrow-back" size={20} color={colors.onSurface} />
              </Pressable>
            </NavigationGlass>
          ) : (
            <View style={styles.closeBtn} />
          )}
          {/* Server URL / QR scan switch entry temporarily hidden on login screen. */}
          {router.canGoBack() && (
            <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
              <Pressable
                accessibilityLabel="关闭"
                onPress={() => router.back()}
                style={({ pressed }) => [
                  styles.closeBtn,
                  Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
                ]}
              >
                <Ionicons name="close" size={20} color={colors.onSurface} />
              </Pressable>
            </NavigationGlass>
          )}
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: 16 }}
        >
          <View style={styles.hero}>
            <View style={[styles.brandBadge, { backgroundColor: colors.primaryContainer, borderColor: colors.outline }]}>
              <BubaiLogo size={44} />
            </View>
            <Text
              style={[buzzTypography.largeTitle, { color: colors.onSurface }]}
            >
              {step === 'signup' ? '创建 Bubai 账号' : '登录 Bubai'}
            </Text>
            <Text
              style={[
                buzzTypography.body,
                { color: colors.onSurfaceVariant },
              ]}
            >
              {step === 'otp'
                ? `已发送 6 位验证码至 ${email}`
                : '登录你的账号以同步社区、频道与智能体协作。'}
            </Text>
          </View>

          {step === 'email' && (
            <View style={styles.form}>
              <Text
                style={[
                  buzzTypography.sectionLabel,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                邮箱地址
              </Text>
              <TextInput
                testID="auth-email"
                value={email}
                onChangeText={setEmail}
                onFocus={() => setFocusedField('email')}
                onBlur={() => setFocusedField(f => (f === 'email' ? null : f))}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                placeholder="name@company.com"
                placeholderTextColor={colors.onSurfaceVariant}
                style={[
                  styles.input,
                  buzzTypography.body,
                  {
                    backgroundColor: colors.surfaceContainerLowest,
                    borderColor: error ? colors.error : focusedField === 'email' ? colors.primary : colors.outline,
                    borderWidth: focusedField === 'email' || error ? 1.5 : 1,
                    color: colors.onSurface,
                  },
                ]}
                editable={!busy}
                onSubmitEditing={() => void handleSendOtp()}
              />
              {error && (
                <Text
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                disabled={busy || !email.trim()}
                onPress={() => void handleSendOtp()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity: busy || !email.trim() ? 0.5 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {busy ? (
                  <ActivityIndicator color={colors.onPrimary} />
                ) : (
                  <Text
                    style={[
                      buzzTypography.titleSmall,
                      { color: colors.onPrimary },
                    ]}
                  >
                    发送验证码
                  </Text>
                )}
              </Pressable>
              {instance?.emailAndPasswordEnabled && (
                <Pressable
                  onPress={() => {
                    setError(null);
                    setPassword('');
                    setStep('password');
                  }}
                  style={styles.linkBtn}
                >
                  <Text
                    style={[
                      buzzTypography.bodySmall,
                      { color: colors.onSurfaceVariant },
                    ]}
                  >
                    使用邮箱密码登录
                  </Text>
                </Pressable>
              )}
              {instance?.emailAndPasswordEnabled && (
                <Pressable
                  onPress={() => setStep('signup')}
                  style={styles.linkBtn}
                >
                  <Text style={{ color: colors.onSurface }}>注册账号</Text>
                </Pressable>
              )}
            </View>
          )}

          {step === 'otp' && (
            <View style={styles.form}>
              <Text
                style={[
                  buzzTypography.caption,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                六位验证码
              </Text>
              <TextInput
                testID="auth-otp"
                value={otp}
                onChangeText={setOtp}
                keyboardType="number-pad"
                maxLength={6}
                placeholder="123456"
                placeholderTextColor={colors.onSurfaceVariant}
                style={[
                  styles.input,
                  buzzTypography.body,
                  {
                    backgroundColor: colors.surfaceContainerLow,
                    borderColor: error ? colors.error : colors.outline,
                    color: colors.onSurface,
                  },
                ]}
                editable={!busy}
                onSubmitEditing={() => void handleVerifyOtp()}
              />
              {error && (
                <Text
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                disabled={busy || otp.trim().length < 6}
                onPress={() => void handleVerifyOtp()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity:
                      busy || otp.trim().length < 6 ? 0.5 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {busy ? (
                  <ActivityIndicator color={colors.onPrimary} />
                ) : (
                  <Text
                    style={[
                      buzzTypography.titleSmall,
                      { color: colors.onPrimary },
                    ]}
                  >
                    验证并登录
                  </Text>
                )}
              </Pressable>
            </View>
          )}

          {(step === 'password' || step === 'signup') && (
            <View style={styles.form}>
              <Text
                style={[
                  buzzTypography.caption,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                邮箱
              </Text>
              <TextInput
                testID="auth-email"
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                placeholder="name@company.com"
                placeholderTextColor={colors.onSurfaceVariant}
                style={[
                  styles.input,
                  buzzTypography.body,
                  {
                    backgroundColor: colors.surfaceContainerLow,
                    borderColor: error ? colors.error : colors.outline,
                    color: colors.onSurface,
                  },
                ]}
                editable={!busy}
              />
              {step === 'signup' && (
                <>
                  <Text
                    style={[
                      buzzTypography.caption,
                      { color: colors.onSurfaceVariant },
                    ]}
                  >
                    名字
                  </Text>
                  <TextInput
                    testID="auth-name"
                    placeholder="名字"
                    value={name}
                    onChangeText={setName}
                    style={[
                      styles.input,
                      {
                        color: colors.onSurface,
                        backgroundColor: colors.surfaceContainerLow,
                        borderColor: colors.outline,
                      },
                    ]}
                  />
                </>
              )}
              <Text
                style={[
                  buzzTypography.caption,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                密码
              </Text>
              <TextInput
                testID="auth-password"
                value={password}
                onChangeText={setPassword}
                returnKeyType="go"
                secureTextEntry
                placeholder="输入密码"
                placeholderTextColor={colors.onSurfaceVariant}
                style={[
                  styles.input,
                  buzzTypography.body,
                  {
                    backgroundColor: colors.surfaceContainerLow,
                    borderColor: error ? colors.error : colors.outline,
                    color: colors.onSurface,
                  },
                ]}
                editable={!busy}
                onSubmitEditing={() => void handlePasswordSignIn()}
              />
              {error && (
                <Text
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                disabled={busy || !email.trim() || !password}
                onPress={() => void handlePasswordSignIn()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity:
                      busy || !email.trim() || !password
                        ? 0.5
                        : pressed
                          ? 0.85
                          : 1,
                  },
                ]}
              >
                {busy ? (
                  <ActivityIndicator color={colors.onPrimary} />
                ) : (
                  <Text
                    style={[
                      buzzTypography.titleSmall,
                      { color: colors.onPrimary },
                    ]}
                  >
                    {step === 'signup' ? '注册' : '登录'}
                  </Text>
                )}
              </Pressable>
              <Pressable
                onPress={() => {
                  setError(null);
                  setStep('email');
                }}
                style={styles.linkBtn}
              >
                <Text
                  style={[
                    buzzTypography.bodySmall,
                    { color: colors.onSurfaceVariant },
                  ]}
                >
                  返回邮箱验证码登录
                </Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  inner: {
    flex: 1,
    paddingHorizontal: buzzGrid.gutter,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: buzzGrid.twelve,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hero: {
    alignItems: 'flex-start',
    gap: 10,
    marginTop: buzzGrid.sm,
    marginBottom: buzzGrid.md,
  },
  brandBadge: {
    width: 60,
    height: 60,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  form: {
    gap: 12,
  },
  input: {
    height: 50,
    borderRadius: buzzRadii.md,
    borderWidth: 1,
    paddingHorizontal: 14,
  },
  primaryBtn: {
    height: 52,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: buzzGrid.xxs,
  },
  linkBtn: {
    alignItems: 'center',
    paddingVertical: 8,
  },
});
