import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@bubai/design-tokens';
import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';
import { useReduceMotion } from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { ToastModalHost } from './CopyFeedback';
import { NavigationGlass } from './NavigationGlass';

export interface BuzzPageModalProps {
  visible: boolean;
  onClose: () => void;
  title: string;
  surfaceColor?: string;
  keyboardAvoiding?: boolean;
  headerBorder?: boolean;
  closePlacement?: 'left' | 'right';
  leftAction?: React.ReactNode;
  rightAction?: React.ReactNode;
  safeAreaEdges?: Edge[];
  children: React.ReactNode;
}

/**
 * Unified pageSheet modal shell with consistent header bar, safe-area insets,
 * and optional keyboard avoidance.
 */
export const BuzzPageModal = React.memo(function BuzzPageModal({
  visible,
  onClose,
  title,
  surfaceColor,
  keyboardAvoiding = false,
  headerBorder = true,
  closePlacement = 'left',
  leftAction,
  rightAction,
  safeAreaEdges = ['top', 'bottom'],
  children,
}: BuzzPageModalProps) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const reduceMotion = useReduceMotion();

  if (!visible) return null;

  const closeButton = (
    <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('common:actions.close')}
        onPress={onClose}
        style={({ pressed }) => [
          styles.closeButton,
          Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
        ]}
      >
        <Ionicons name="close" size={20} color={colors.onSurface} />
      </Pressable>
    </NavigationGlass>
  );

  const header =
    closePlacement === 'right' ? (
      <View
        style={[
          styles.header,
          headerBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.outline },
        ]}
      >
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={[buzzTypography.titleSmall, { color: colors.onSurface, flex: 1, paddingLeft: 6 }]}
        >
          {title}
        </Text>
        {rightAction ?? closeButton}
      </View>
    ) : (
      <View
        style={[
          styles.header,
          headerBorder && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.outline },
        ]}
      >
        <View style={styles.headerSideLeft}>{leftAction ?? closeButton}</View>
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          style={[styles.centerTitle, { color: colors.onSurface }]}
        >
          {title}
        </Text>
        <View style={styles.headerSideRight}>{rightAction ?? <View style={styles.barButton} />}</View>
      </View>
    );

  const body = (
    <>
      {header}
      {children}
    </>
  );

  return (
    <Modal
      visible={visible}
      animationType={reduceMotion ? 'fade' : 'slide'}
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <SafeAreaView
        accessibilityViewIsModal
        onAccessibilityEscape={onClose}
        style={[styles.root, { backgroundColor: surfaceColor ?? colors.surface }]}
        edges={safeAreaEdges}
      >
        {keyboardAvoiding ? (
          <KeyboardAvoidingView
            style={styles.root}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            {body}
          </KeyboardAvoidingView>
        ) : (
          body
        )}
        <ToastModalHost />
      </SafeAreaView>
    </Modal>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    minHeight: 52,
    gap: 8,
  },
  centerTitle: {
    flex: 1,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '600',
  },
  headerSideLeft: {
    minWidth: 44,
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  headerSideRight: {
    minWidth: 44,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  barButton: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
