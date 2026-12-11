import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Animated,
  AppState,
  Easing,
  ImageBackground,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useReduceMotion } from '../theme/motion';
import { BubaiLogo } from './BubaiLogo';
import Svg, { Path } from 'react-native-svg';

// Bee shape from block/buzz at ed29172, mobile/assets/images/welcome-bee.svg (Apache-2.0).
const beeShape =
  'M128 70.3 A91.7 91.7 0 1 0 128 238.7 Z M338 70.3 A91.7 91.7 0 1 1 338 238.7 Z M162 0 H304 A34 34 0 0 1 338 34 V275 A34 34 0 0 1 304 309 H162 A34 34 0 0 1 128 275 V34 A34 34 0 0 1 162 0 Z M220.3 84.4 A27 27 0 1 1 166.3 84.4 A27 27 0 1 1 220.3 84.4 Z M303 84.4 A27 27 0 1 1 249 84.4 A27 27 0 1 1 303 84.4 Z M171.3 157.2 H298.2 A5 5 0 0 1 303.2 162.2 V190.5 A5 5 0 0 1 298.2 195.5 H171.3 A5 5 0 0 1 166.3 190.5 V162.2 A5 5 0 0 1 171.3 157.2 Z M171.9 235.1 H298.1 A5 5 0 0 1 303.1 240.1 V267.7 A5 5 0 0 1 298.1 272.7 H171.9 A5 5 0 0 1 166.9 267.7 V240.1 A5 5 0 0 1 171.9 235.1 Z';

function Bees() {
  const phase = useRef(new Animated.Value(0)).current;
  const reduceMotion = useReduceMotion();
  const [active, setActive] = useState(AppState.currentState === 'active');
  const { width, height, fontScale } = useWindowDimensions();
  useEffect(() => {
    const state = AppState.addEventListener('change', (s) =>
      setActive(s === 'active'),
    );
    return () => {
      state.remove();
    };
  }, []);
  useEffect(() => {
    if (reduceMotion || !active) return;
    const loop = Animated.loop(
      Animated.sequence(
        [1, 0].map((toValue) =>
          Animated.timing(phase, {
            toValue,
            duration: 4600,
            easing: Easing.inOut(Easing.sin),
            useNativeDriver: true,
            isInteraction: false,
          }),
        ),
      ),
    );
    loop.start();
    return () => loop.stop();
  }, [active, phase, reduceMotion]);
  if (fontScale > 1.5) return null;
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={StyleSheet.absoluteFill}
    >
      {Array.from({ length: 12 }, (_, i) => {
        const x = (0.21 + i * 0.6180339) % 1,
          y = (0.09 + i * 0.382478) % 1;
        const turn = i * 67;
        return (
          <Animated.View
            key={i}
            style={{
              position: 'absolute',
              left: x * (width - 36),
              top: y * (height - 70),
              transform: [
                {
                  translateX: phase.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, Math.sin(i + 1) * 38],
                  }),
                },
                {
                  translateY: phase.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0, Math.cos(i + 1) * 40],
                  }),
                },
                {
                  rotate: phase.interpolate({
                    inputRange: [0, 1],
                    outputRange: [turn + 'deg', turn + 28 + 'deg'],
                  }),
                },
              ],
            }}
          >
            <Svg width={40} height={28} viewBox="0 0 466 309">
              <Path
                d={beeShape}
                fillRule="evenodd"
                fill={i % 2 ? '#d7e7f5' : '#231e1e'}
              />
            </Svg>
          </Animated.View>
        );
      })}
    </View>
  );
}

type Props = {
  editing: boolean;
  address: string;
  busy: boolean;
  error: string | null;
  canClose: boolean;
  onAddress: (value: string) => void;
  onEdit: () => void;
  onScan: () => void;
  onBack: () => void;
  onContinue: () => void;
};
export function CommunityWelcome({
  editing,
  address,
  busy,
  error,
  canClose,
  onAddress,
  onEdit,
  onScan,
  onBack,
  onContinue,
}: Props) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const ink = editing ? '#fff' : '#231e1e';
  const tagline = (
    <Text style={[styles.tagline, { color: ink }]}>
      {t(
        'auth:community.welcomeTagline',
        'Where you, agents, and projects collaborate in one place.',
      )}
    </Text>
  );
  return (
    <KeyboardAvoidingView
      style={[
        styles.root,
        { backgroundColor: editing ? '#20222d' : '#d7d72e' },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <StatusBar style={editing ? 'light' : 'dark'} />
      {editing ? (
        <ImageBackground
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no"
          source={require('../../assets/welcome/shell-gradient.png')}
          style={StyleSheet.absoluteFill}
          resizeMode="cover"
        />
      ) : (
        <Bees />
      )}
      <View
        style={[
          styles.interior,
          {
            paddingTop: insets.top + 8,
            paddingBottom: Math.max(insets.bottom, 12) + 14,
          },
        ]}
      >
        {canClose && !editing && (
          <Pressable
            onPress={onBack}
            accessibilityRole="button"
            accessibilityLabel={t('common:actions.close')}
            hitSlop={10}
            style={[styles.close, { top: insets.top + 8 }]}
          >
            <Text style={{ fontSize: 24, color: ink }}>×</Text>
          </Pressable>
        )}
        <View pointerEvents="none" style={styles.brand}>
          <BubaiLogo size={64} />
          <Text
            testID="welcome-brand"
            accessibilityLabel="Bubai"
            allowFontScaling={false}
            style={[
              styles.wordmark,
              { fontSize: Math.min(width * 0.237, 110), color: ink },
            ]}
          >
            Bubai
          </Text>
          {tagline}
        </View>
        <View style={styles.actions}>
          {editing ? (
            <>
              <TextInput
                testID="server-url"
                accessibilityLabel={t(
                  'auth:community.addressPlaceholder',
                  'Community link or address',
                )}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                returnKeyType="go"
                editable={!busy}
                value={address}
                onChangeText={onAddress}
                placeholder={t(
                  'auth:community.addressPlaceholder',
                  'Community link or address',
                )}
                placeholderTextColor="#b6b7bd"
                selectionColor="#f0f0f0"
                onSubmitEditing={onContinue}
                style={styles.input}
              />
              {error && (
                <Text accessibilityLiveRegion="polite" style={styles.error}>
                  {error}
                </Text>
              )}
              <Pressable
                testID="connect-continue"
                accessibilityRole="button"
                accessibilityState={{ disabled: busy || !address.trim(), busy }}
                disabled={busy || !address.trim()}
                onPress={onContinue}
                style={[
                  styles.button,
                  styles.darkButton,
                  { opacity: busy || !address.trim() ? 0.5 : 1 },
                ]}
              >
                <Text style={styles.lightText}>
                  {busy
                    ? t('common:status.connecting')
                    : t('common:actions.continue')}
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: busy }}
                disabled={busy}
                onPress={onBack}
                style={styles.button}
              >
                <Text style={styles.lightText}>{t('common:actions.back')}</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                testID="welcome-enter-link"
                accessibilityRole="button"
                onPress={onEdit}
                style={[styles.button, styles.pill]}
              >
                <Text style={styles.darkText}>
                  {t('auth:community.enterLink', 'Enter community link')}
                </Text>
              </Pressable>
              <Pressable
                testID="welcome-scan"
                accessibilityRole="button"
                onPress={onScan}
                style={[styles.button, styles.pill]}
              >
                <Text style={styles.darkText}>
                  {t('auth:community.scanQrCode', 'Scan QR code')}
                </Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  interior: { flex: 1, paddingHorizontal: 20 },
  brand: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  wordmark: {
    fontFamily: Platform.OS === 'ios' ? 'Helvetica Neue' : 'sans-serif-black',
    fontWeight: '900',
    letterSpacing: -6,
    includeFontPadding: false,
  },
  tagline: {
    textAlign: 'center',
    fontSize: 16,
    lineHeight: 21,
    paddingHorizontal: 12,
  },
  actions: { gap: 8, alignItems: 'center' },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 46,
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 26,
  },
  pill: {
    backgroundColor: 'rgba(255,255,255,0.53)',
    minWidth: 224,
    minHeight: 52,
  },
  darkButton: { backgroundColor: '#2d2e35', alignSelf: 'stretch' },
  lightText: { fontSize: 16, fontWeight: '600', color: '#fff' },
  darkText: { fontSize: 16, fontWeight: '600', color: '#231e1e' },
  close: { position: 'absolute', right: 18, paddingHorizontal: 10, zIndex: 1 },
  input: {
    width: '100%',
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: 13,
    color: '#fff',
    backgroundColor: '#242c33',
    borderWidth: 1,
    borderColor: '#555966',
    fontSize: 16,
  },
  error: { color: '#ffbcb7', fontSize: 14 },
});
