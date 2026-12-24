import { memo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTranslation } from 'react-i18next';
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatTurnDuration,
  formatTurnUsageProviderModel,
  formatUsdCost,
  type TurnUsageSnapshot,
} from '@bubai/chat-client';
import { buzzTypography } from '@bubai/design-tokens';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzBottomSheet } from './BuzzBottomSheet';

const CHIP_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;

export interface TurnUsageChipProps {
  usage?: TurnUsageSnapshot;
}

export const TurnUsageChip = memo(function TurnUsageChip({ usage }: TurnUsageChipProps) {
  const { t } = useTranslation('chat');
  const { colors } = useBuzzTheme();
  const [open, setOpen] = useState(false);

  if (!usage || usage.totalTokens <= 0) return null;

  const compactTokens = formatCompactTokens(usage.totalTokens);
  const exactTokens = formatExactTokens(usage.totalTokens);
  const providerModel = formatTurnUsageProviderModel(usage);

  const latencyParts: string[] = [];
  if (usage.durationMs !== undefined && usage.durationMs > 0) {
    latencyParts.push(formatTurnDuration(usage.durationMs));
  }
  if (usage.outputTokensPerSec !== undefined && usage.outputTokensPerSec > 0) {
    latencyParts.push(`${usage.outputTokensPerSec} tok/s`);
  }

  const rows: Array<{ label: string; value: string }> = [];
  if (providerModel) {
    rows.push({
      label: t('chat:usage.providerModel', 'Provider / Model'),
      value: providerModel,
    });
  }
  if (usage.cacheHitRate !== undefined) {
    rows.push({
      label: t('chat:usage.cacheHit', 'Cache hit'),
      value: formatCacheHitRate(usage.cacheHitRate),
    });
  }
  if (usage.uncachedInputTokens !== undefined) {
    rows.push({
      label: t('chat:usage.uncachedInput', 'Uncached input'),
      value: t('chat:usage.tokensUnit', '{value} tok', {
        value: formatExactTokens(usage.uncachedInputTokens),
      }),
    });
  }
  if (usage.cacheReadTokens !== undefined) {
    rows.push({
      label: t('chat:usage.cacheRead', 'Cache read'),
      value: t('chat:usage.tokensUnit', '{value} tok', {
        value: formatExactTokens(usage.cacheReadTokens),
      }),
    });
  }
  if (usage.cacheWriteTokens !== undefined) {
    rows.push({
      label: t('chat:usage.cacheWrite', 'Cache write'),
      value: t('chat:usage.tokensUnit', '{value} tok', {
        value: formatExactTokens(usage.cacheWriteTokens),
      }),
    });
  }
  if (usage.outputTokens !== undefined) {
    rows.push({
      label: t('chat:usage.output', 'Output'),
      value: t('chat:usage.tokensUnit', '{value} tok', {
        value: formatExactTokens(usage.outputTokens),
      }),
    });
  }
  if (usage.reasoningTokens !== undefined && usage.reasoningTokens > 0) {
    rows.push({
      label: t('chat:usage.reasoning', 'Reasoning'),
      value: t('chat:usage.tokensUnit', '{value} tok', {
        value: formatExactTokens(usage.reasoningTokens),
      }),
    });
  }
  if (latencyParts.length > 0) {
    rows.push({
      label: t('chat:usage.durationSpeed', 'Duration / Speed'),
      value: latencyParts.join(' · '),
    });
  }
  if (usage.costUsd !== undefined && usage.costUsd > 0) {
    rows.push({
      label: t('chat:usage.estimatedCost', 'Estimated cost'),
      value: formatUsdCost(usage.costUsd),
    });
  }

  return (
    <View style={styles.bar}>
      <Pressable
        testID="turn-usage-chip"
        accessibilityRole="button"
        accessibilityLabel={t('chat:usage.chipAria', 'Turn usage {tokens} tokens', {
          tokens: exactTokens,
        })}
        hitSlop={CHIP_HIT_SLOP}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.chip,
          {
            borderColor: colors.outlineVariant,
            backgroundColor: colors.surfaceContainerHigh,
            opacity: pressed ? 0.72 : 1,
          },
        ]}
      >
        <Ionicons name="server-outline" size={12} color={colors.onSurfaceVariant} />
        <Text style={[buzzTypography.micro, styles.tabular, { color: colors.onSurfaceVariant }]}>
          {t('chat:usage.chipLabel', 'Usage {tokens} tok', { tokens: compactTokens })}
        </Text>
        {usage.costUsd !== undefined && usage.costUsd > 0 ? (
          <Text style={[buzzTypography.micro, styles.tabular, { color: colors.outline }]}>
            · {formatUsdCost(usage.costUsd)}
          </Text>
        ) : null}
      </Pressable>

      <BuzzBottomSheet
        visible={open}
        onClose={() => setOpen(false)}
        backdropLabel={t('chat:usage.popoverTitle', 'Turn usage')}
      >
        <View style={styles.sheetBody}>
          <View style={styles.sheetHeader}>
            <View style={styles.sheetHeaderLeft}>
              <Ionicons name="server-outline" size={15} color={colors.onSurfaceVariant} />
              <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                {t('chat:usage.popoverTitle', 'Turn usage')}
              </Text>
            </View>
            <Text style={[buzzTypography.label, styles.tabular, { color: colors.onSurface }]}>
              {t('chat:usage.tokensUnit', '{value} tok', { value: exactTokens })}
            </Text>
          </View>
          <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />
          {rows.map((row) => (
            <View key={row.label} style={styles.detailRow}>
              <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                {row.label}
              </Text>
              <Text
                numberOfLines={1}
                style={[
                  buzzTypography.bodySmall,
                  styles.tabular,
                  styles.detailValue,
                  { color: colors.onSurface },
                ]}
              >
                {row.value}
              </Text>
            </View>
          ))}
        </View>
      </BuzzBottomSheet>
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 28,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  sheetBody: {
    paddingHorizontal: 18,
    paddingTop: 8,
    paddingBottom: 20,
    gap: 10,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  sheetHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 16,
  },
  detailValue: {
    flexShrink: 1,
    textAlign: 'right',
  },
});
