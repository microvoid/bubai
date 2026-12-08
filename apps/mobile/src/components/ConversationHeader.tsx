import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@bubai/design-tokens';
import type { Participant } from '@bubai/chat-client';
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { NavigationGlass } from './NavigationGlass';

export const ConversationBack = React.memo(function ConversationBack({
  onPress,
  label,
  surface,
}: {
  onPress: () => void;
  label?: string;
  surface?: string;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const resolvedLabel = label ?? t('common:actions.back');
  return (
    <NavigationGlass
      appearance={mode}
      fallbackColor={surface ?? colors.surfaceContainerLow}
      style={styles.backGlass}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={resolvedLabel}
        hitSlop={4}
        onPress={onPress}
        style={({ pressed }) => [
          styles.back,
          Platform.OS !== 'ios' && {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.outlineVariant,
            opacity: pressed ? 0.72 : 1,
          },
        ]}
      >
        <Ionicons name="chevron-back" size={22} color={colors.onSurface} />
      </Pressable>
    </NavigationGlass>
  );
});

export const ConversationHeader = React.memo(function ConversationHeader({
  title,
  peer,
  groupDm,
  onBack,
  onDetails,
  subtitle,
}: {
  title: string;
  peer?: Participant;
  groupDm?: boolean;
  onBack: () => void;
  onDetails?: () => void;
  subtitle?: string;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  return (
    <View style={[styles.header, { borderBottomColor: colors.outlineVariant }]}>
      <ConversationBack onPress={onBack} />
      {onDetails ? (
        <NavigationGlass
          appearance={mode}
          fallbackColor={colors.surfaceContainerLow}
          style={styles.pillGlass}
        >
          <Pressable
            testID="conversation-details"
            accessibilityRole="button"
            accessibilityLabel={t(
              'chat:channel.settingsAndMembers',
              'Channel settings & members',
            )}
            accessibilityHint={title}
            onPress={onDetails}
            style={({ pressed }) => [
              styles.pill,
              Platform.OS !== 'ios' && {
                backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: colors.outlineVariant,
              },
            ]}
          >
            {peer ? (
              <BuzzAvatar
                name={peer.name}
                uri={peer.avatarUrl}
                size={30}
                isAgent={peer.role === 'agent'}
              />
            ) : (
              <View
                style={[
                  styles.symbol,
                  { backgroundColor: colors.primaryContainer },
                ]}
              >
                {groupDm ? <Ionicons name="people" size={17} color={colors.primary} /> : <Text
                  style={[buzzTypography.author, { color: colors.primary }]}
                >
                  #
                </Text>}
              </View>
            )}
            <Text
              numberOfLines={1}
              style={[
                buzzTypography.titleSmall,
                styles.pillTitle,
                { color: colors.onSurface },
              ]}
            >
              {title}
            </Text>
          </Pressable>
        </NavigationGlass>
      ) : (
        <View style={styles.threadTitle}>
          <Text style={[buzzTypography.title, { color: colors.onSurface }]}>
            {title}
          </Text>
          {!!subtitle && (
            <Text
              numberOfLines={1}
              style={[
                buzzTypography.caption,
                { color: colors.onSurfaceVariant },
              ]}
            >
              {subtitle}
            </Text>
          )}
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  header: {
    minHeight: 58,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backGlass: {
    alignSelf: 'flex-start',
  },
  back: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillGlass: {
    maxWidth: '82%',
    flexShrink: 1,
  },
  pill: {
    minHeight: 42,
    borderRadius: 21,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 6,
    paddingRight: 14,
  },
  symbol: {
    width: 30,
    height: 30,
    borderRadius: 15,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pillTitle: { flexShrink: 1 },
  threadTitle: { flexShrink: 1 },
});
