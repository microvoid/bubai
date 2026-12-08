import {
  buildMentionCandidates,
  filterMentionCandidates,
  type Channel,
  type ChatMessage,
  type Participant,
} from '@bubai/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useBubaiActions, useBubaiParticipants } from '../store/BubaiProvider';
import { useDraft, type DraftScope } from '../store/useDraft';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_DRAFT_SCOPE: DraftScope = [];

export interface BuzzComposerProps {
  /** Isolated mode: draft storage scope `[serverUrl, activeOrgId, currentUserId, channelId, threadId?]`. */
  draftScope?: DraftScope;
  /** Isolated mode: currently edited message (composer owns the edit text internally). */
  editingMessage?: ChatMessage | null;
  /** Isolated mode: send handler returning whether sending succeeded so draft can be cleared. */
  onSendText?: (text: string) => Promise<boolean>;
  /** Lazy message snapshot read only when user types `@` for mentions. */
  messagesSnapshot?: () => ChatMessage[];
  /** Lazy thread message snapshot read only when user types `@` in a thread. */
  threadMessagesSnapshot?: () => ChatMessage[];
  /** Optional controlled mode compatibility props. */
  value?: string;
  onChangeText?: (text: string) => void;
  onSend?: () => void;
  onPickAttachment?: (currentText: string) => Promise<boolean> | void;
  uploading?: boolean;
  hasAttachments?: boolean;
  placeholder: string;
  participants?: readonly Participant[];
  channel?: Channel;
  currentUserId: string;
  messages?: ChatMessage[];
  threadMessages?: ChatMessage[];
  editingLabel?: string | null;
  onCancelEdit?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
}

function useIsolatedDraftValue(draftScope?: DraftScope): readonly [string, (next: string) => void] {
  const scope = draftScope ?? EMPTY_DRAFT_SCOPE;
  const [draft, setDraft] = useDraft(...scope);
  const setDraftText = useCallback(
    (next: string) => {
      if (!draftScope) return;
      setDraft(next);
    },
    [draftScope, setDraft],
  );
  return draftScope ? ([draft, setDraftText] as const) : (['', setDraftText] as const);
}

export const BuzzComposer = React.memo(function BuzzComposer({
  draftScope,
  editingMessage = null,
  onSendText,
  messagesSnapshot,
  threadMessagesSnapshot,
  value: controlledValue,
  onChangeText: controlledOnChangeText,
  onSend: controlledOnSend,
  onPickAttachment,
  uploading = false,
  hasAttachments = false,
  placeholder,
  participants: participantsProp,
  channel,
  currentUserId,
  messages: staticMessages,
  threadMessages: staticThreadMessages,
  editingLabel,
  onCancelEdit,
  disabled = false,
  autoFocus = false,
}: BuzzComposerProps) {
  const { t } = useTranslation();
  const { colors, accent } = useBuzzTheme();
  const { sendTyping, subscribeWsEvents } = useBubaiActions();
  const storeParticipants = useBubaiParticipants();
  const participants = participantsProp ?? storeParticipants;

  const [isolatedDraft, setIsolatedDraft] = useIsolatedDraftValue(draftScope);
  const [editText, setEditText] = useState('');
  const editingIdRef = useRef<string | null>(null);

  useEffect(() => {
    const nextId = editingMessage?.id ?? null;
    if (nextId !== editingIdRef.current) {
      editingIdRef.current = nextId;
      setEditText(editingMessage ? editingMessage.content : '');
    }
  }, [editingMessage]);

  const isControlled = controlledValue !== undefined && draftScope === undefined;
  const isEditing = Boolean(editingMessage);
  const value = isControlled ? controlledValue : isEditing ? editText : isolatedDraft;

  const effectiveEditingLabel =
    editingLabel !== undefined
      ? editingLabel
      : editingMessage
        ? t('chat:composer.editingMessage')
        : null;

  const [typingUserId, setTypingUserId] = useState('');
  const [focused, setFocused] = useState(false);
  const typingName = useMemo(
    () => (typingUserId ? participants.find((p) => p.id === typingUserId)?.name || typingUserId : ''),
    [participants, typingUserId],
  );
  const lastTyped = useRef(0);
  const inputRef = useRef<TextInput>(null);

  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (!autoFocus) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [autoFocus]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    setTypingUserId('');
    const unsubscribe = subscribeWsEvents((event) => {
      if (
        event.type !== 'typing.updated' ||
        event.payload.channelId !== channel?.id ||
        event.payload.userId === currentUserId
      ) {
        return;
      }
      const { userId } = event.payload;
      clearTimeout(timer);
      setTypingUserId(event.payload.typing ? userId : '');
      if (event.payload.typing) timer = setTimeout(() => setTypingUserId(''), 2500);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [channel?.id, currentUserId, subscribeWsEvents]);

  const updateText = useCallback(
    (next: string) => {
      if (isControlled) {
        controlledOnChangeText?.(next);
      } else if (isEditing) {
        setEditText(next);
      } else {
        setIsolatedDraft(next);
      }
    },
    [controlledOnChangeText, isControlled, isEditing, setIsolatedDraft],
  );

  // Detect active @mention query at the end of draft
  const mentionMatch = useMemo(() => {
    const match = value.match(/(?:^|\s)@([^\s@]*)$/);
    return match ? match[1].toLowerCase() : null;
  }, [value]);

  const mentionCandidates = useMemo(() => {
    if (mentionMatch === null) return [];
    const channelMessages = messagesSnapshot
      ? messagesSnapshot()
      : (staticMessages ?? EMPTY_MESSAGES);
    const resolvedThreadMessages = threadMessagesSnapshot
      ? threadMessagesSnapshot()
      : staticThreadMessages;
    const candidates = buildMentionCandidates({
      participants,
      currentUserId,
      channelKind: channel?.kind,
      dmKey: channel?.dmKey,
      channelMemberIds: new Set(channel?.memberIds),
      channelMessages,
      threadMessages: resolvedThreadMessages,
    });
    return filterMentionCandidates(candidates, mentionMatch);
  }, [
    mentionMatch,
    participants,
    currentUserId,
    channel,
    messagesSnapshot,
    threadMessagesSnapshot,
    staticMessages,
    staticThreadMessages,
  ]);

  const handlePickMention = useCallback(
    (participant: Participant) => {
      void Haptics.selectionAsync();
      const replaced = valueRef.current.replace(/(^|\s)@([^\s@]*)$/, `$1@${participant.name} `);
      updateText(replaced);
    },
    [updateText],
  );

  const handleChangeText = useCallback(
    (text: string) => {
      updateText(text);
      if (channel && text && Date.now() - lastTyped.current > 1000) {
        lastTyped.current = Date.now();
        sendTyping(channel.id);
      }
    },
    [channel, sendTyping, updateText],
  );

  const handleSendPress = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (onSendText) {
      const textToSend = valueRef.current;
      void onSendText(textToSend).then((ok) => {
        if (!ok) return;
        if (isEditing) {
          setEditText('');
        } else if (!isControlled && valueRef.current.trim() === textToSend.trim()) {
          setIsolatedDraft('');
        }
      });
      return;
    }
    controlledOnSend?.();
  }, [controlledOnSend, isControlled, isEditing, onSendText, setIsolatedDraft]);

  const handleAttachPress = useCallback(() => {
    void Haptics.selectionAsync();
    void onPickAttachment?.(valueRef.current);
  }, [onPickAttachment]);

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const canSend = !disabled && (Boolean(value.trim()) || hasAttachments);

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.surface,
        },
      ]}
    >
      {Boolean(typingName) && (
        <Text style={{ color: colors.onSurfaceVariant }}>
          {t('chat:composer.typing', { defaultValue: '{name} is typing...', name: typingName })}
        </Text>
      )}
      {/* @Mention Autocomplete Popover */}
      {mentionCandidates.length > 0 && (
        <View
          style={[
            styles.mentionTray,
            {
              backgroundColor: colors.surfaceContainerLow,
              borderColor: colors.outline,
            },
          ]}
        >
          <ScrollView
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.mentionScroll}
          >
            {mentionCandidates.map((p) => (
              <Pressable
                key={p.id}
                accessibilityRole="button"
                accessibilityLabel={
                  (p.inChannel ? '' : t('chat:composer.outsideChannelPrefix', 'Outside channel · ')) +
                  '@' +
                  p.name
                }
                onPress={() => handlePickMention(p)}
                style={[
                  styles.mentionChip,
                  { backgroundColor: colors.surfaceContainer, borderColor: colors.outline },
                ]}
              >
                <BuzzAvatar
                  name={p.name}
                  uri={p.avatarUrl}
                  size={22}
                  isAgent={p.role === 'agent'}
                />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                  {p.inChannel ? '' : t('chat:composer.outsideChannelPrefix', 'Outside channel · ')}@{p.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}

      {/* Editing Banner */}
      {effectiveEditingLabel && (
        <View
          style={[
            styles.editBanner,
            { backgroundColor: colors.surfaceContainerLow },
          ]}
        >
          <Ionicons name="pencil" size={13} color={colors.onSurfaceVariant} />
          <Text
            style={[buzzTypography.caption, { color: colors.onSurfaceVariant, flex: 1 }]}
            numberOfLines={1}
          >
            {effectiveEditingLabel}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat:composer.cancelEdit', 'Cancel editing')}
            onPress={onCancelEdit}
            hitSlop={8}
          >
            <Ionicons name="close-circle" size={18} color={colors.onSurfaceVariant} />
          </Pressable>
        </View>
      )}

      {/* Capsule Input Bar */}
      <View
        style={[
          styles.capsule,
          {
            backgroundColor: colors.surfaceContainerLowest,
            borderColor: focused ? colors.primary : colors.outline,
            borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
          },
        ]}
      >
        {onPickAttachment && !effectiveEditingLabel && (
          <Pressable
            disabled={disabled || uploading}
            onPress={handleAttachPress}
            style={[styles.attachBtn, { backgroundColor: colors.surfaceContainerLow }]}
            accessibilityLabel={t('chat:composer.attach')}
          >
            <Ionicons
              name={uploading ? 'hourglass-outline' : 'add'}
              size={21}
              color={colors.onSurface}
            />
          </Pressable>
        )}
        <TextInput
          ref={inputRef}
          testID="message-input"
          value={value}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onChangeText={handleChangeText}
          placeholder={placeholder}
          placeholderTextColor={colors.onSurfaceVariant}
          multiline
          maxLength={8000}
          style={[buzzTypography.body, styles.input, { color: colors.onSurface }]}
          editable={!disabled}
        />
        <Pressable
          testID="send-message"
          disabled={!canSend}
          onPress={handleSendPress}
          style={[
            styles.sendBtn,
            {
              backgroundColor: canSend ? accent.fill : colors.onSurfaceVariant,
            },
          ]}
          accessibilityLabel={t('chat:composer.send')}
        >
          <Ionicons
            name={effectiveEditingLabel ? 'checkmark' : 'arrow-up'}
            size={18}
            color={canSend ? accent.foreground : colors.surface}
          />
        </Pressable>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: 6,
    paddingBottom: 6,
    gap: 8,
  },
  mentionTray: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
  },
  mentionScroll: {
    paddingHorizontal: 8,
    gap: 8,
  },
  mentionChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  editBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
  capsule: {
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    borderRadius: 24,
    paddingHorizontal: 8,
    paddingVertical: 8,
    minHeight: 52,
  },
  input: {
    flex: 1,
    maxHeight: 120,
    paddingTop: 6,
    paddingBottom: 6,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
