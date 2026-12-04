import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import type { Participant } from '@buzz-botmux/chat-client';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';

export function ConversationBack({
  onPress,
  label = '返回',
  surface,
}: {
  onPress: () => void;
  label?: string;
  surface?: string;
}) {
  const { colors } = useBuzzTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        styles.back,
        {
          backgroundColor: surface ?? colors.surfaceContainerLow,
          borderColor: colors.outlineVariant,
          opacity: pressed ? 0.72 : 1,
        },
      ]}
    >
      <Ionicons name="chevron-back" size={22} color={colors.onSurface} />
    </Pressable>
  );
}

export function ConversationHeader({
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
  const { colors } = useBuzzTheme();
  return (
    <View style={[styles.header, { borderBottomColor: colors.outlineVariant }]}>
      <ConversationBack onPress={onBack} />
      {onDetails ? (
        <Pressable
          testID="conversation-details"
          accessibilityRole="button"
          accessibilityLabel="频道设置与成员"
          accessibilityHint={title}
          onPress={onDetails}
          style={({ pressed }) => [
            styles.pill,
            {
              backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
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
}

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
  back: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pill: {
    maxWidth: '82%',
    minHeight: 42,
    borderRadius: 21,
    borderWidth: StyleSheet.hairlineWidth,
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
