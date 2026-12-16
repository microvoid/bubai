import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useToast } from '@/components/CopyFeedback';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { mobileDeviceDecision } from '@/services/auth';
import { useMediaCredentials } from '@/store/BubaiProvider';

const DeviceScreen = memo(function DeviceScreen() {
  const { t } = useTranslation();
  const { user_code = '', code: codeParam = '' } = useLocalSearchParams<{
    user_code?: string;
    code?: string;
  }>();
  const initialCode = user_code || codeParam;
  const [code, setCode] = useState(initialCode);
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);

  const { serverUrl, authToken } = useMediaCredentials();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const router = useRouter();
  const close = useCloseProfileScreen();

  useEffect(() => {
    if (initialCode) setCode(initialCode);
  }, [initialCode]);

  const trimmedCode = code.trim();
  const actionsDisabled = !trimmedCode || busy;

  const decide = useCallback(
    async (approve: boolean) => {
      if (!serverUrl || !authToken || !trimmedCode || busy) return;
      setBusy(true);
      try {
        await mobileDeviceDecision(serverUrl, authToken, code, approve);
        toast(
          approve
            ? t('auth:deviceApproval.approvedToast', 'Device authorized')
            : t('auth:deviceApproval.deniedToast', 'Authorization denied'),
        );
        router.replace('/(tabs)');
      } catch (error) {
        toast(
          t('auth:deviceApproval.failedToast', {
            defaultValue: 'Device authorization failed: {message}',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        setBusy(false);
      }
    },
    [authToken, busy, code, router, serverUrl, t, toast, trimmedCode],
  );

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handleApprove = useCallback(() => {
    void decide(true);
  }, [decide]);
  const handleDeny = useCallback(() => {
    void decide(false);
  }, [decide]);
  const handleSignIn = useCallback(() => {
    router.push('/connect?resume=1');
  }, [router]);

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      inkSecondary: { color: tokens.inkSecondary },
      dangerInk: { color: tokens.dangerInk },
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
      primaryBtn: { backgroundColor: tokens.primaryFill },
      primaryBtnText: { color: tokens.primaryInk },
      secondaryBtn: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      secondaryBtnPressed: {
        backgroundColor: tokens.rowPressedBg,
      },
    }),
    [
      focused,
      tokens.cardBg,
      tokens.cardBorder,
      tokens.dangerInk,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.inputBg,
      tokens.pageBg,
      tokens.primaryFill,
      tokens.primaryInk,
      tokens.rowPressedBg,
    ],
  );

  const signInBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.primaryBtn,
      dynamicStyles.primaryBtn,
      pressed && styles.pressedFade,
    ],
    [dynamicStyles.primaryBtn],
  );

  const approveBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.primaryBtn,
      dynamicStyles.primaryBtn,
      actionsDisabled && styles.disabled,
      pressed && !actionsDisabled && styles.pressedFade,
    ],
    [actionsDisabled, dynamicStyles.primaryBtn],
  );

  const denyBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.secondaryBtn,
      dynamicStyles.secondaryBtn,
      pressed && !actionsDisabled && dynamicStyles.secondaryBtnPressed,
      actionsDisabled && styles.disabled,
    ],
    [actionsDisabled, dynamicStyles.secondaryBtn, dynamicStyles.secondaryBtnPressed],
  );

  const actionA11yState = useMemo(
    () => ({ disabled: actionsDisabled, busy }),
    [actionsDisabled, busy],
  );

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="close"
        title={t('auth:deviceApproval.cliTitle', 'CLI Device Authorization')}
        leftTestID="workspace-back"
        onLeftPress={close}
      />

      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.body}
        >
          <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
            {t(
              'auth:deviceApproval.cliDescription',
              'Enter the device code shown in the CLI you are signing into to allow it to access your BubAI workspace.',
            )}
          </Text>

          <View style={styles.fieldGroup}>
            <Text
              style={[
                buzzTypography.sectionLabel,
                styles.fieldLabel,
                dynamicStyles.inkSecondary,
              ]}
            >
              {t('auth:deviceApproval.codeLabel', 'Device code')}
            </Text>
            <TextInput
              accessibilityLabel={t(
                'auth:deviceApproval.codeLabel',
                'Device code',
              )}
              autoCapitalize="characters"
              autoCorrect={false}
              editable={!busy}
              placeholder={t(
                'auth:deviceApproval.codePlaceholder',
                'e.g. BUB-8421',
              )}
              placeholderTextColor={tokens.inkSecondary}
              value={code}
              onChangeText={setCode}
              onFocus={handleFocus}
              onBlur={handleBlur}
              onSubmitEditing={authToken ? handleApprove : undefined}
              returnKeyType={authToken ? 'done' : 'default'}
              style={[styles.input, dynamicStyles.input]}
            />
          </View>

          {!authToken ? (
            <Pressable
              accessibilityRole="button"
              onPress={handleSignIn}
              style={signInBtnStyle}
            >
              <Text style={[buzzTypography.label, dynamicStyles.primaryBtnText]}>
                {t('auth:signIn')}
              </Text>
            </Pressable>
          ) : (
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={actionA11yState}
                disabled={actionsDisabled}
                onPress={handleApprove}
                style={approveBtnStyle}
              >
                <Text style={[buzzTypography.label, dynamicStyles.primaryBtnText]}>
                  {busy
                    ? t('common:status.processing', 'Processing...')
                    : t('auth:deviceApproval.approve')}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityState={actionA11yState}
                disabled={actionsDisabled}
                onPress={handleDeny}
                style={denyBtnStyle}
              >
                <Text style={[buzzTypography.label, dynamicStyles.dangerInk]}>
                  {t('auth:deviceApproval.deny')}
                </Text>
              </Pressable>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
});

export default DeviceScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  body: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.lg,
    gap: buzzGrid.xs,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    paddingHorizontal: buzzGrid.half,
  },
  input: {
    minHeight: 52,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.xs,
    fontSize: 19,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    letterSpacing: 1.5,
  },
  actions: {
    gap: buzzGrid.twelve,
    marginTop: buzzGrid.half,
  },
  primaryBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtn: {
    minHeight: 46,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.82,
  },
});
