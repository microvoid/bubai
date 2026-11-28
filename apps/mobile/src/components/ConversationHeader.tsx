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
          backgroundColor: surface ?? colors.surfaceContainerHigh,
          opacity: pressed ? 0.7 : 1,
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
    <View style={styles.header}>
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
              backgroundColor: colors.surfaceContainerLow,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
        >
          {peer ? (
            <BuzzAvatar
              name={peer.name}
              uri={peer.avatarUrl}
              size={32}
              isAgent={peer.role === 'agent'}
            />
          ) : (
            <View
              style={[
                styles.symbol,
                { backgroundColor: colors.surfaceContainerHigh },
              ]}
            >
              {groupDm ? <Ionicons name="people" size={19} color={colors.onSurface} /> : <Text
                style={[buzzTypography.author, { color: colors.onSurface }]}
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
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 20,
  },
  back: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pill: {
    maxWidth: '80%',
    minHeight: 48,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 7,
    paddingRight: 16,
  },
  symbol: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pillTitle: { flexShrink: 1 },
  threadTitle: { flexShrink: 1 },
});
