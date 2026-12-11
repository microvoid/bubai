import { isPermissionAskFor, type BotmuxPendingAsk } from '@bubai/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@bubai/design-tokens';
import * as Haptics from 'expo-haptics';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useToast } from '@/components/CopyFeedback';
import { useBubaiActions, useBubaiAsks, useBubaiAuth } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export const ConversationAsks = React.memo(function ConversationAsks({
  channelId,
  threadId,
}: {
  channelId: string;
  threadId?: string;
}) {
  const { t } = useTranslation();
  const asks = useBubaiAsks();
  const { currentUserId } = useBubaiAuth();
  const { answerAsk } = useBubaiActions();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const visible = asks.filter(ask => isPermissionAskFor(ask, currentUserId, channelId, threadId));
  const firstLegacy = !threadId && asks.find(ask => !ask.permissionOwnerId);
  if (firstLegacy) visible.push(firstLegacy);
  if (!visible.length) return null;

  async function answer(ask: BotmuxPendingAsk, key: string) {
    setBusy(ask.askId);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    try {
      await answerAsk(ask, key);
    } catch (error) {
      toast(
        t('agents:approvals.submitFailedWithReason', {
          defaultValue: 'Failed to submit: {reason}',
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <ScrollView style={{ maxHeight: '40%', flexGrow: 0 }} keyboardShouldPersistTaps="handled">
      {visible.map(ask => {
        const q = ask.questions?.[0];
        const options = ask.permissionOwnerId
          ? (q?.options ?? [])
          : [q?.options?.[0] ?? { key: 'approve', label: t('agents:approvals.approve') }];
        return (
          <View
            key={ask.askId}
            accessibilityLiveRegion="polite"
            style={[styles.card, { backgroundColor: colors.surfaceContainerLow, borderBottomColor: colors.outline }]}
          >
            <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
              {t('agents:approvals.waitingApproval', {
                defaultValue: '{name} is waiting for approval',
                name: ask.botName || ask.larkAppId,
              })}
            </Text>
            <Text selectable numberOfLines={ask.permissionOwnerId ? undefined : 1} style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
              {q?.question || ask.prompt || ask.title || ask.askId}
            </Text>
            <View style={styles.actions}>
              {options.map(option => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy !== null, busy: busy === ask.askId }}
                  key={option.key}
                  disabled={busy !== null}
                  onPress={() => void answer(ask, option.key)}
                  style={[styles.button, { borderColor: colors.outline, opacity: busy === ask.askId ? 0.5 : 1 }]}
                >
                  <Text style={[buzzTypography.label, { color: colors.onSurface }]}>{option.label}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        );
      })}
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  card: { paddingHorizontal: buzzGrid.xs, paddingVertical: 8, gap: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14, borderRadius: buzzRadii.pill, borderWidth: 1 },
});
