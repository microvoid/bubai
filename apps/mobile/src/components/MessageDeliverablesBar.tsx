import { memo, useMemo } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import { extractMessageDeliverables, type DeliverableKind } from '@bubai/chat-client';
import { buzzTypography } from '@bubai/design-tokens';
import { useBuzzTheme } from '../theme/ThemeProvider';

const CHIP_HIT_SLOP = { top: 6, bottom: 6 } as const;

export interface MessageDeliverablesBarProps {
  content: string;
}

function kindIconName(kind: DeliverableKind): keyof typeof Ionicons.glyphMap {
  switch (kind) {
    case 'pr':
      return 'git-pull-request-outline';
    case 'ci':
      return 'play-circle-outline';
    case 'doc':
      return 'document-text-outline';
    default:
      return 'globe-outline';
  }
}

export const MessageDeliverablesBar = memo(function MessageDeliverablesBar({
  content,
}: MessageDeliverablesBarProps) {
  const { t } = useTranslation('chat');
  const { colors } = useBuzzTheme();
  const deliverables = useMemo(() => extractMessageDeliverables(content), [content]);

  if (deliverables.length === 0) {
    return null;
  }

  const kindLabel = (kind: DeliverableKind): string => {
    switch (kind) {
      case 'pr':
        return t('chat:deliverables.pr', 'PR');
      case 'ci':
        return t('chat:deliverables.ci', 'CI');
      case 'doc':
        return t('chat:deliverables.doc', 'Doc');
      default:
        return t('chat:deliverables.preview', 'Preview');
    }
  };

  return (
    <View
      testID="message-deliverables-bar"
      accessibilityLabel={t('chat:deliverables.regionLabel', 'Deliverables')}
      style={styles.bar}
    >
      {deliverables.map((item) => (
        <Pressable
          key={item.url}
          accessibilityRole="link"
          accessibilityLabel={`${kindLabel(item.kind)} ${item.label}`}
          hitSlop={CHIP_HIT_SLOP}
          onPress={() => {
            void Linking.openURL(item.url).catch(() => undefined);
          }}
          style={({ pressed }) => [
            styles.chip,
            {
              borderColor: colors.outlineVariant,
              backgroundColor: colors.surfaceContainerHigh,
              opacity: pressed ? 0.72 : 1,
            },
          ]}
        >
          <Ionicons name={kindIconName(item.kind)} size={12} color={colors.onSurfaceVariant} />
          <Text style={[buzzTypography.micro, styles.kindBadge, { color: colors.onSurface }]}>
            {kindLabel(item.kind)}
          </Text>
          <Text
            numberOfLines={1}
            style={[buzzTypography.micro, styles.label, { color: colors.onSurfaceVariant }]}
          >
            {item.label}
          </Text>
          <Ionicons name="open-outline" size={11} color={colors.onSurfaceVariant} />
        </Pressable>
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    minHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  kindBadge: {
    fontWeight: '600',
  },
  label: {
    flexShrink: 1,
  },
});
