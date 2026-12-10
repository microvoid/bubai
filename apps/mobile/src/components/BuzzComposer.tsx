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
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBubaiActions, useBubaiParticipants } from '../store/BubaiProvider';
import { useDraft, type DraftScope } from '../store/useDraft';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { NavigationGlass } from './NavigationGlass';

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
  /** Called only when the composer's integer layout height changes. */
  onHeightChange?: (height: number) => void;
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
  onHeightChange,
}: BuzzComposerProps) {
  const { t } = useTranslation();
  const { colors, accent, mode } = useBuzzTheme();
  const isIOS = Platform.OS === 'ios';
  const insets = useSafeAreaInsets();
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
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (!isIOS) return;
    const willShow = Keyboard.addListener('keyboardWillShow', () => setKeyboardOpen(true));
    const willHide = Keyboard.addListener('keyboardWillHide', () => setKeyboardOpen(false));
    const didShow = Keyboard.addListener('keyboardDidShow', () => setKeyboardOpen(true));
    const didHide = Keyboard.addListener('keyboardDidHide', () => setKeyboardOpen(false));
    return () => {
      willShow.remove();
      willHide.remove();
      didShow.remove();
      didHide.remove();
    };
  }, [isIOS]);
  const typingName = useMemo(
    () => (typingUserId ? participants.find((p) => p.id === typingUserId)?.name || typingUserId : ''),
    [participants, typingUserId],
  );
  const lastTyped = useRef(0);
  const lastHeightRef = useRef(0);
  const inputRef = useRef<TextInput>(null);

  const handleContainerLayout = useCallback(
    (e: LayoutChangeEvent) => {
      if (!onHeightChange) return;
      const nextHeight = Math.ceil(e.nativeEvent.layout.height);
      if (nextHeight <= 0 || nextHeight === lastHeightRef.current) return;
      lastHeightRef.current = nextHeight;
      onHeightChange(nextHeight);
    },
    [onHeightChange],
  );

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

  const handleFocus = useCallback(() => {
    if (!isIOS) setFocused(true);
  }, [isIOS]);
  const handleBlur = useCallback(() => {
    if (!isIOS) setFocused(false);
  }, [isIOS]);

  const canSend = !disabled && (Boolean(value.trim()) || hasAttachments);
  const iosBottomPadding = keyboardOpen ? 8 : Math.max(insets.bottom, 10);
  const iosDisabledSendBg =
    mode === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.07)';
  const iosDisabledSendIcon =
    mode === 'dark' ? 'rgba(244, 244, 246, 0.42)' : 'rgba(20, 20, 23, 0.36)';
  const iosChipBg = mode === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(24, 24, 27, 0.06)';
  const iosChipPressedBg =
    mode === 'dark' ? 'rgba(255, 255, 255, 0.18)' : 'rgba(24, 24, 27, 0.12)';
  const iosChipBorder =
    mode === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(24, 24, 27, 0.08)';

  const mentionList =
    mentionCandidates.length > 0 ? (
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
            style={({ pressed }) => [
              styles.mentionChip,
              isIOS
                ? {
                    backgroundColor: pressed ? iosChipPressedBg : iosChipBg,
                    borderColor: iosChipBorder,
                  }
                : {
                    backgroundColor: pressed ? colors.surfaceContainerHigh : colors.surfaceContainer,
                    borderColor: colors.outline,
                  },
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
    ) : null;

  return (
    <View
      onLayout={handleContainerLayout}
      pointerEvents={isIOS ? 'box-none' : 'auto'}
      style={[
        styles.container,
        isIOS
          ? [styles.containerIOS, { paddingBottom: iosBottomPadding }]
          : { backgroundColor: colors.surface },
      ]}
    >
      {Boolean(typingName) &&
        (isIOS ? (
          <NavigationGlass
            appearance={mode}
            interactive={false}
            fallbackColor={colors.surfaceContainerLow}
            pointerEvents="none"
            style={styles.typingGlass}
          >
            <View style={styles.typingPill}>
              <Text
                style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                numberOfLines={1}
              >
                {t('chat:composer.typing', { defaultValue: '{name} is typing...', name: typingName })}
              </Text>
            </View>
          </NavigationGlass>
        ) : (
          <Text
            style={[buzzTypography.caption, styles.typingTextAndroid, { color: colors.onSurfaceVariant }]}
            numberOfLines={1}
          >
            {t('chat:composer.typing', { defaultValue: '{name} is typing...', name: typingName })}
          </Text>
        ))}

      {/* @Mention Autocomplete Popover */}
      {mentionCandidates.length > 0 &&
        (isIOS ? (
          <NavigationGlass
            appearance={mode}
            cornerRadius={18}
            interactive={false}
            fallbackColor={colors.surfaceContainerLow}
            style={styles.mentionGlass}
          >
            <View style={styles.mentionGlassInner}>{mentionList}</View>
          </NavigationGlass>
        ) : (
          <View
            style={[
              styles.mentionTray,
              {
                backgroundColor: colors.surfaceContainerLow,
                borderColor: colors.outline,
              },
            ]}
          >
            {mentionList}
          </View>
        ))}

      {/* Editing Banner */}
      {effectiveEditingLabel &&
        (isIOS ? (
          <NavigationGlass
            appearance={mode}
            cornerRadius={18}
            interactive={false}
            fallbackColor={colors.surfaceContainerLow}
            style={styles.editBannerGlass}
          >
            <View style={styles.editBannerInner}>
              <Ionicons name="pencil" size={14} color={colors.onSurfaceVariant} />
              <Text
                style={[buzzTypography.caption, { color: colors.onSurface, flex: 1 }]}
                numberOfLines={1}
              >
                {effectiveEditingLabel}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('chat:composer.cancelEdit', 'Cancel editing')}
                onPress={onCancelEdit}
                hitSlop={10}
                style={({ pressed }) => pressed && { opacity: 0.65 }}
              >
                <Ionicons name="close-circle" size={18} color={colors.onSurfaceVariant} />
              </Pressable>
            </View>
          </NavigationGlass>
        ) : (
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
        ))}

      {/* Input Bar: iOS 26 Dual-Droplet Liquid Glass vs Android Capsule */}
      {isIOS ? (
        <NavigationGlass
          grouped
          spacing={10}
          appearance={mode}
          pointerEvents="box-none"
          style={styles.glassRow}
        >
          {onPickAttachment && !effectiveEditingLabel && (
            <NavigationGlass
              appearance={mode}
              interactive
              fallbackColor={colors.surfaceContainerLowest}
              style={styles.attachGlass}
            >
              <Pressable
                disabled={disabled || uploading}
                onPress={handleAttachPress}
                style={[
                  styles.attachBtnIOS,
                  (disabled || uploading) && styles.disabledControl,
                ]}
                accessibilityRole="button"
                accessibilityLabel={t('chat:composer.attach')}
              >
                <Ionicons
                  name={uploading ? 'hourglass-outline' : 'add'}
                  size={uploading ? 20 : 24}
                  color={colors.onSurface}
                />
              </Pressable>
            </NavigationGlass>
          )}
          <NavigationGlass
            appearance={mode}
            cornerRadius={22}
            interactive
            fallbackColor={colors.surfaceContainerLowest}
            style={styles.inputGlass}
          >
            <View style={styles.inputGlassInner}>
              <TextInput
                ref={inputRef}
                testID="message-input"
                value={value}
                onFocus={handleFocus}
                onBlur={handleBlur}
                onChangeText={handleChangeText}
                placeholder={placeholder}
                placeholderTextColor={colors.onSurfaceVariant}
                selectionColor={colors.primary}
                multiline
                maxLength={8000}
                style={[buzzTypography.body, styles.inputIOS, { color: colors.onSurface }]}
                editable={!disabled}
              />
              <Pressable
                testID="send-message"
                accessibilityRole="button"
                disabled={!canSend}
                onPress={handleSendPress}
                hitSlop={5}
                style={({ pressed }) => [
                  styles.sendBtnIOS,
                  {
                    backgroundColor: canSend ? accent.fill : iosDisabledSendBg,
                    opacity: canSend && pressed ? 0.82 : 1,
                  },
                ]}
                accessibilityLabel={t('chat:composer.send')}
              >
                <Ionicons
                  name={effectiveEditingLabel ? 'checkmark' : 'arrow-up'}
                  size={18}
                  color={canSend ? accent.foreground : iosDisabledSendIcon}
                />
              </Pressable>
            </View>
          </NavigationGlass>
        </NavigationGlass>
      ) : (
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
              accessibilityRole="button"
              disabled={disabled || uploading}
              onPress={handleAttachPress}
              style={({ pressed }) => [
                styles.attachBtn,
                {
                  backgroundColor: colors.surfaceContainerLow,
                  opacity: disabled || uploading ? 0.45 : pressed ? 0.72 : 1,
                },
              ]}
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
            selectionColor={colors.primary}
            multiline
            maxLength={8000}
            style={[buzzTypography.body, styles.input, { color: colors.onSurface }]}
            editable={!disabled}
          />
          <Pressable
            testID="send-message"
            accessibilityRole="button"
            disabled={!canSend}
            onPress={handleSendPress}
            style={({ pressed }) => [
              styles.sendBtn,
              {
                backgroundColor: canSend ? accent.fill : colors.onSurfaceVariant,
                opacity: canSend && pressed ? 0.8 : 1,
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
      )}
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
  containerIOS: {
    backgroundColor: 'transparent',
  },
  typingGlass: {
    alignSelf: 'flex-start',
  },
  typingPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  typingTextAndroid: {
    paddingHorizontal: 4,
  },
  mentionGlass: {
    width: '100%',
  },
  mentionGlassInner: {
    paddingVertical: 6,
    borderRadius: 18,
    borderCurve: 'continuous',
    overflow: 'hidden',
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
  editBannerGlass: {
    width: '100%',
  },
  editBannerInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  editBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
  glassRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 10,
  },
  attachGlass: {
    width: 44,
    height: 44,
    alignSelf: 'flex-end',
    flexShrink: 0,
  },
  attachBtnIOS: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  disabledControl: {
    opacity: 0.45,
  },
  inputGlass: {
    flex: 1,
    minHeight: 44,
  },
  inputGlassInner: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    minHeight: 44,
    paddingLeft: 16,
    paddingRight: 5,
    paddingVertical: 5,
  },
  inputIOS: {
    flex: 1,
    minHeight: 34,
    maxHeight: 120,
    paddingTop: 6,
    paddingBottom: 6,
  },
  sendBtnIOS: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignSelf: 'flex-end',
    alignItems: 'center',
    justifyContent: 'center',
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
