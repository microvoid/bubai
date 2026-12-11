import type { ChatMessage } from '@bubai/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzBottomSheet } from './BuzzBottomSheet';
import { ReminderPicker } from './ReminderPicker';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '🔥', '👀', '🎉'] as const;

interface ActionItem {
  key: string;
  label: string;
  icon: keyof typeof Ionicons.glyphMap;
  destructive?: boolean;
  onPress: () => void;
}

const EMPTY_ACTIONS: ActionItem[] = [];

const QuickEmojiBar = React.memo(function QuickEmojiBar({
  messageId,
  surfaceColor,
  onReact,
  onClose,
}: {
  messageId: string;
  surfaceColor: string;
  onReact: (messageId: string, emoji: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={[styles.emojiBar, { backgroundColor: surfaceColor }]}>
      {QUICK_EMOJIS.map((emoji) => (
        <Pressable
          key={emoji}
          accessibilityRole="button"
          accessibilityLabel={t('common:a11y.reactWithEmoji', {
            defaultValue: 'React with {emoji}',
            emoji,
          })}
          hitSlop={4}
          onPress={() => {
            void Haptics.selectionAsync();
            onReact(messageId, emoji);
            onClose();
          }}
          style={({ pressed }) => [
            styles.emojiBtn,
            { transform: [{ scale: pressed ? 0.88 : 1 }], opacity: pressed ? 0.75 : 1 },
          ]}
        >
          <Text style={styles.emojiGlyph}>{emoji}</Text>
        </Pressable>
      ))}
    </View>
  );
});

const MessageActionRow = React.memo(function MessageActionRow({
  action,
  showDivider,
  outlineColor,
  onSurfaceColor,
  errorColor,
  pressedBgColor,
}: {
  action: ActionItem;
  showDivider: boolean;
  outlineColor: string;
  onSurfaceColor: string;
  errorColor: string;
  pressedBgColor: string;
}) {
  const handlePress = useCallback(() => {
    void Haptics.selectionAsync();
    action.onPress();
  }, [action]);

  const tintColor = action.destructive ? errorColor : onSurfaceColor;

  return (
    <Pressable
      testID={'message-action-' + action.key}
      accessibilityRole="button"
      accessibilityLabel={action.label}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.actionRow,
        showDivider && {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: outlineColor,
        },
        pressed && { backgroundColor: pressedBgColor },
      ]}
    >
      <Ionicons name={action.icon} size={18} color={tintColor} />
      <Text style={[buzzTypography.titleSmall, { color: tintColor }]}>{action.label}</Text>
    </Pressable>
  );
});

interface MessageActionSheetProps {
  message: ChatMessage | null;
  isOwn: boolean;
  inThread?: boolean;
  onClose: () => void;
  onReact: (messageId: string, emoji: string) => void;
  onReplyThread?: (message: ChatMessage) => void;
  onTogglePin?: (message: ChatMessage) => void;
  onEdit?: (message: ChatMessage) => void;
  onDelete?: (message: ChatMessage) => void;
}

export const MessageActionSheet = React.memo(function MessageActionSheet({
  message,
  isOwn,
  inThread = false,
  onClose,
  onReact,
  onReplyThread,
  onTogglePin,
  onEdit,
  onDelete,
}: MessageActionSheetProps) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const [chooseTime, setChooseTime] = useState(false);
  const lastMessageRef = useRef<ChatMessage | null>(message);
  if (message) lastMessageRef.current = message;
  const activeMessage = message ?? lastMessageRef.current;

  useEffect(() => {
    setChooseTime(false);
  }, [message?.id]);

  const handleDismissed = useCallback(() => {
    lastMessageRef.current = null;
  }, []);

  const actions = useMemo<ActionItem[]>(() => {
    if (!activeMessage) return EMPTY_ACTIONS;

    const list: ActionItem[] = [];
    if (!inThread && onReplyThread) {
      list.push({
        key: 'thread',
        label: t('chat:message.replyInThread'),
        icon: 'chatbubble-outline',
        onPress: () => {
          onClose();
          onReplyThread(activeMessage);
        },
      });
    }

    if (!inThread && onTogglePin) {
      list.push({
        key: 'pin',
        label: activeMessage.pinned ? t('chat:message.unpin') : t('chat:message.pin'),
        icon: activeMessage.pinned ? 'pin-outline' : 'pin',
        onPress: () => {
          onClose();
          onTogglePin(activeMessage);
        },
      });
    }

    list.push({
      key: 'remind',
      label: t('chat:message.remindMe', 'Remind me'),
      icon: 'time-outline',
      onPress: () => setChooseTime(true),
    });
    list.push({
      key: 'share',
      label: t('chat:message.shareOrCopyText', 'Share or copy text'),
      icon: 'copy-outline',
      onPress: () => {
        onClose();
        void Share.share({ message: activeMessage.content });
      },
    });

    if (isOwn && onEdit) {
      list.push({
        key: 'edit',
        label: t('chat:message.editMessage', 'Edit message'),
        icon: 'pencil-outline',
        onPress: () => {
          onClose();
          onEdit(activeMessage);
        },
      });
    }

    if (isOwn && onDelete) {
      list.push({
        key: 'delete',
        label: t('chat:message.deleteMessage', 'Delete message'),
        icon: 'trash-outline',
        destructive: true,
        onPress: () => {
          onClose();
          onDelete(activeMessage);
        },
      });
    }

    return list;
  }, [activeMessage, inThread, isOwn, onClose, onDelete, onEdit, onReplyThread, onTogglePin, t]);

  return (
    <BuzzBottomSheet
      visible={Boolean(message)}
      onClose={onClose}
      onDismissed={handleDismissed}
      backdropLabel={t('chat:message.closeActions', 'Close message actions')}
      dragAnywhere={!chooseTime}
      bottomPadding={10}
      sheetStyle={styles.sheet}
    >
      {activeMessage &&
        (chooseTime ? (
          <ReminderPicker
            target={{ channelId: activeMessage.channelId, messageId: activeMessage.id }}
            close={onClose}
          />
        ) : (
          <>
            <QuickEmojiBar
              messageId={activeMessage.id}
              surfaceColor={colors.surfaceContainerLow}
              onReact={onReact}
              onClose={onClose}
            />
            <View
              style={[
                styles.actionsCard,
                { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outline },
              ]}
            >
              {actions.map((act, idx) => (
                <MessageActionRow
                  key={act.key}
                  action={act}
                  showDivider={idx > 0}
                  outlineColor={colors.outline}
                  onSurfaceColor={colors.onSurface}
                  errorColor={colors.error}
                  pressedBgColor={colors.surfaceContainerHigh}
                />
              ))}
            </View>
          </>
        ))}
    </BuzzBottomSheet>
  );
});

const styles = StyleSheet.create({
  sheet: {
    borderTopLeftRadius: buzzRadii.sheet,
    borderTopRightRadius: buzzRadii.sheet,
    paddingHorizontal: buzzGrid.gutter,
    gap: 14,
  },
  emojiBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingVertical: 10,
    borderRadius: buzzRadii.card,
  },
  emojiBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emojiGlyph: {
    fontSize: 22,
  },
  actionsCard: {
    borderRadius: buzzRadii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
});
