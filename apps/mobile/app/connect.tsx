import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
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
import Animated, {
  interpolate,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  DEFAULT_SERVER_URL,
  useBubaiActions,
  useBubaiAuth,
} from '@/store/BubaiProvider';
import { useReduceMotion } from '@/theme/motion';
import { useBuzzTheme } from '@/theme/ThemeProvider';

import { BubaiLogo } from '@/components/BubaiLogo';
import { NavigationGlass } from '@/components/NavigationGlass';
import { CommunityWelcome } from '@/components/CommunityWelcome';
import { readCommunityLink } from '@/services/communityLink';

type ConnectStep =
  'welcome' | 'scan' | 'server' | 'email' | 'otp' | 'password' | 'signup';

export default function ConnectScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { resume } = useLocalSearchParams<{ resume?: string }>();
  const insets = useSafeAreaInsets();
  const { colors, mode } = useBuzzTheme();
  const { serverUrl, instance } = useBubaiAuth();
  const {
    signUpWithPassword,
    connectToServer,
    sendEmailOtp,
    signInWithOtp,
    signInWithPassword,
  } = useBubaiActions();
  const [inputUrl, setInputUrl] = useState(serverUrl || DEFAULT_SERVER_URL);
  const [invitation, setInvitation] = useState<string | null>(null);
  // QR scan and manual server URL entry points are temporarily disabled; land directly on login.
  const [step, setStep] = useState<ConnectStep>('email');
  const reduceMotion = useReduceMotion();
  const reduceMotionShared = useSharedValue(reduceMotion);
  useEffect(() => {
    reduceMotionShared.value = reduceMotion;
  }, [reduceMotion, reduceMotionShared]);
  const scanProgress = useSharedValue(0);
  const scanning = step === 'scan';
  const welcomeAnimatedStyle = useAnimatedStyle(() => {
    if (!scanning) {
      return { opacity: 1, transform: [{ scale: 1 }] };
    }
    return {
      opacity: interpolate(scanProgress.value, [0, 1], [1, 0]),
      transform: [
        {
          scale: reduceMotionShared.value
            ? 1
            : interpolate(scanProgress.value, [0, 1], [1, 0.96]),
        },
      ],
    };
  }, [scanning]);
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
      setError(
        err instanceof Error
          ? err.message
          : t('auth:connect.serverError', 'Unable to connect to BubAI server'),
      );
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
      setError(
        err instanceof Error
          ? err.message
          : t('auth:connect.sendOtpFailed', 'Failed to send verification code'),
      );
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
      setError(
        err instanceof Error
          ? err.message
          : t(
              'auth:connect.invalidOtp',
              'Verification code is invalid or expired',
            ),
      );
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
          setError(t('auth:verifyEmailPending'));
          return;
        }
      } else {
        await signInWithPassword(email, password);
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      finish();
    } catch (err) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setError(
        err instanceof Error
          ? err.message
          : t('server:errors.AUTH_INVALID_CREDENTIALS'),
      );
    } finally {
      setBusy(false);
    }
  };

  if (step === 'welcome' || step === 'server' || step === 'scan') {
    const Scanner: typeof import('@/components/CommunityScanner').default | null =
      scanning ? require('@/components/CommunityScanner').default : null;
    return (
      <View style={[styles.root, { backgroundColor: '#d7d72e' }]}>
        <Animated.View
          style={[styles.root, welcomeAnimatedStyle]}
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
              scanProgress.value = 0;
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
                setError(
                  err instanceof Error
                    ? err.message
                    : t(
                        'auth:connect.invalidCommunityLink',
                        'Invalid community link',
                      ),
                );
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
                accessibilityLabel={t('common:actions.back')}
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
                accessibilityRole="button"
                accessibilityLabel={t('common:actions.close')}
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
              {step === 'signup'
                ? t('auth:connect.createAccount', 'Create a BubAI account')
                : t('auth:title')}
            </Text>
            <Text
              style={[
                buzzTypography.body,
                { color: colors.onSurfaceVariant },
              ]}
            >
              {step === 'otp'
                ? t('auth:otpSent', { email })
                : t(
                    'auth:connect.subtitle',
                    'Sign in to sync your communities, channels, and agent collaborations.',
                  )}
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
                {t('auth:emailLabel')}
              </Text>
              <TextInput
                testID="auth-email"
                accessibilityLabel={t('auth:emailLabel')}
                value={email}
                onChangeText={setEmail}
                onFocus={() => setFocusedField('email')}
                onBlur={() => setFocusedField(f => (f === 'email' ? null : f))}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                placeholder={t('auth:emailPlaceholder')}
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
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('auth:sendCode')}
                accessibilityState={{ disabled: busy || !email.trim(), busy }}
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
                    {t('auth:sendCode')}
                  </Text>
                )}
              </Pressable>
              {instance?.emailAndPasswordEnabled && (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={{ top: 6, bottom: 6, left: 8, right: 8 }}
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
                    {t(
                      'auth:connect.signInWithPassword',
                      'Sign in with email & password',
                    )}
                  </Text>
                </Pressable>
              )}
              {instance?.emailAndPasswordEnabled && (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={{ top: 6, bottom: 6, left: 8, right: 8 }}
                  onPress={() => setStep('signup')}
                  style={styles.linkBtn}
                >
                  <Text style={{ color: colors.onSurface }}>{t('auth:signUp')}</Text>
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
                {t('auth:otpLabel')}
              </Text>
              <TextInput
                testID="auth-otp"
                accessibilityLabel={t('auth:otpLabel')}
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
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('auth:connect.verifyAndSignIn', 'Verify and sign in')}
                accessibilityState={{ disabled: busy || otp.trim().length < 6, busy }}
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
                    {t('auth:connect.verifyAndSignIn', 'Verify and sign in')}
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
                {t('auth:emailLabel')}
              </Text>
              <TextInput
                testID="auth-email"
                accessibilityLabel={t('auth:emailLabel')}
                value={email}
                onChangeText={setEmail}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                placeholder={t('auth:emailPlaceholder')}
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
                    {t('auth:connect.nameLabel', 'Name')}
                  </Text>
                  <TextInput
                    testID="auth-name"
                    accessibilityLabel={t('auth:connect.nameLabel', 'Name')}
                    placeholder={t('auth:connect.namePlaceholder', 'Name')}
                    placeholderTextColor={colors.onSurfaceVariant}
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
                {t('auth:passwordLabel')}
              </Text>
              <TextInput
                testID="auth-password"
                accessibilityLabel={t('auth:passwordLabel')}
                value={password}
                onChangeText={setPassword}
                returnKeyType="go"
                secureTextEntry
                placeholder={t('auth:passwordPlaceholder')}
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
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  style={[buzzTypography.bodySmall, { color: colors.error }]}
                >
                  {error}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={step === 'signup' ? t('auth:signUp') : t('auth:signIn')}
                accessibilityState={{ disabled: busy || !email.trim() || !password, busy }}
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
                    {step === 'signup' ? t('auth:signUp') : t('auth:signIn')}
                  </Text>
                )}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                hitSlop={{ top: 6, bottom: 6, left: 8, right: 8 }}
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
                  {t('auth:connect.backToOtp', 'Back to email code sign-in')}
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
    width: 44,
    height: 44,
    borderRadius: 22,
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
    minHeight: 50,
    borderRadius: buzzRadii.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  primaryBtn: {
    minHeight: 52,
    borderRadius: buzzRadii.md,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: buzzGrid.xxs,
  },
  linkBtn: {
    alignItems: 'center',
    paddingVertical: 8,
  },
});
