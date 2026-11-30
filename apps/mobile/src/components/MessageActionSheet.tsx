import type { ChatMessage } from '@buzz-botmux/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzBottomSheet } from './BuzzBottomSheet';
import { ReminderPicker } from './ReminderPicker';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '🔥', '👀', '🎉'];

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

export function MessageActionSheet({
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
  const { colors } = useBuzzTheme();
  const [chooseTime, setChooseTime] = useState(false);
  const lastMessageRef = useRef<ChatMessage | null>(message);
  if (message) lastMessageRef.current = message;
  const activeMessage = message ?? lastMessageRef.current;

  useEffect(() => {
    setChooseTime(false);
  }, [message?.id]);

  const actions: Array<{
    key: string;
    label: string;
    icon: keyof typeof Ionicons.glyphMap;
    destructive?: boolean;
    onPress: () => void;
  }> = [];

  if (activeMessage) {
    if (!inThread && onReplyThread) {
      actions.push({
        key: 'thread',
        label: '在话题中回复',
        icon: 'chatbubble-outline',
        onPress: () => {
          onClose();
          onReplyThread(activeMessage);
        },
      });
    }

    if (!inThread && onTogglePin) {
      actions.push({
        key: 'pin',
        label: activeMessage.pinned ? '取消置顶' : '置顶消息',
        icon: activeMessage.pinned ? 'pin-outline' : 'pin',
        onPress: () => {
          onClose();
          onTogglePin(activeMessage);
        },
      });
    }

    actions.push({
      key: 'remind',
      label: '提醒我',
      icon: 'time-outline',
      onPress: () => setChooseTime(true),
    });
    actions.push({
      key: 'share',
      label: '分享或复制文本',
      icon: 'copy-outline',
      onPress: () => {
        onClose();
        void Share.share({ message: activeMessage.content });
      },
    });

    if (isOwn && onEdit) {
      actions.push({
        key: 'edit',
        label: '编辑消息',
        icon: 'pencil-outline',
        onPress: () => {
          onClose();
          onEdit(activeMessage);
        },
      });
    }

    if (isOwn && onDelete) {
      actions.push({
        key: 'delete',
        label: '删除消息',
        icon: 'trash-outline',
        destructive: true,
        onPress: () => {
          onClose();
          onDelete(activeMessage);
        },
      });
    }
  }

  return (
    <BuzzBottomSheet
      visible={Boolean(message)}
      onClose={onClose}
      backdropLabel="关闭消息操作"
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
            {/* Quick Emoji Reactions */}
            <View style={[styles.emojiBar, { backgroundColor: colors.surfaceContainerLow }]}>
              {QUICK_EMOJIS.map((emoji) => (
                <Pressable
                  key={emoji}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    onReact(activeMessage.id, emoji);
                    onClose();
                  }}
                  style={({ pressed }) => [
                    styles.emojiBtn,
                    { transform: [{ scale: pressed ? 0.88 : 1 }], opacity: pressed ? 0.75 : 1 },
                  ]}
                >
                  <Text style={{ fontSize: 22 }}>{emoji}</Text>
                </Pressable>
              ))}
            </View>

            {/* Action Rows */}
            <View
              style={[
                styles.actionsCard,
                { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outline },
              ]}
            >
              {actions.map((act, idx) => (
                <Pressable
                  testID={'message-action-' + act.key}
                  accessibilityRole="button"
                  accessibilityLabel={act.label}
                  key={act.key}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    act.onPress();
                  }}
                  style={({ pressed }) => [
                    styles.actionRow,
                    idx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: colors.outline,
                    },
                    pressed && { backgroundColor: colors.surfaceContainerHigh },
                  ]}
                >
                  <Ionicons
                    name={act.icon}
                    size={18}
                    color={act.destructive ? colors.error : colors.onSurface}
                  />
                  <Text
                    style={[
                      buzzTypography.titleSmall,
                      { color: act.destructive ? colors.error : colors.onSurface },
                    ]}
                  >
                    {act.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          </>
        ))}
    </BuzzBottomSheet>
  );
}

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
    padding: 6,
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
