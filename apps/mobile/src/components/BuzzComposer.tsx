import {
  buildMentionCandidates,
  filterMentionCandidates,
  type Channel,
  type ChatMessage,
  type Participant,
} from '@bubai/chat-client';
import { buzzGrid, buzzRadii, buzzTypography, type BuzzColorScheme, type ThemeMode } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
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
import { safeStagedUri } from '../services/pickAttachments';
import { useBubaiActions, useBubaiParticipants } from '../store/BubaiProvider';
import { computeComposerCanSend } from '../store/messageActionsCore';
import type { StagedAttachment } from '../store/reconcileTimeline';
import { useDraft, type DraftScope } from '../store/useDraft';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { NavigationGlass } from './NavigationGlass';

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_DRAFT_SCOPE: DraftScope = [];
const EMPTY_ATTACHMENTS: readonly StagedAttachment[] = [];

type AttachmentIconName = React.ComponentProps<typeof Ionicons>['name'];

function extractFileExtension(name: string): string | null {
  const trimmed = name.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot >= trimmed.length - 1) return null;
  const ext = trimmed.slice(lastDot + 1).replace(/[^a-zA-Z0-9]/g, '');
  if (!ext || ext.length > 6) return null;
  return ext.toUpperCase();
}

function resolveFileIconName(mimeType: string): AttachmentIconName {
  const normalized = mimeType.toLowerCase();
  if (normalized.startsWith('audio/')) return 'musical-notes-outline';
  if (normalized === 'application/pdf') return 'document-text-outline';
  if (
    normalized.includes('zip') ||
    normalized.includes('tar') ||
    normalized.includes('gzip') ||
    normalized.includes('compressed') ||
    normalized.includes('rar') ||
    normalized.includes('7z')
  ) {
    return 'archive-outline';
  }
  if (
    normalized.startsWith('text/') ||
    normalized.includes('json') ||
    normalized.includes('javascript') ||
    normalized.includes('typescript') ||
    normalized.includes('xml')
  ) {
    return 'code-slash-outline';
  }
  return 'document-outline';
}

interface PendingAttachmentItemProps {
  attachment: StagedAttachment;
  isIOS: boolean;
  mode: ThemeMode;
  colors: BuzzColorScheme;
  onPreview: (attachment: StagedAttachment) => void;
  onRemove: (id: string) => void;
}

const PendingAttachmentItem = React.memo(function PendingAttachmentItem({
  attachment,
  isIOS,
  mode,
  colors,
  onPreview,
  onRemove,
}: PendingAttachmentItemProps) {
  const { t } = useTranslation();
  const isImage = attachment.mimeType.startsWith('image/');
  const isVideo = attachment.mimeType.startsWith('video/');
  const uri = useMemo(
    () => (isImage ? safeStagedUri(attachment) : null),
    [attachment, isImage],
  );
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
  }, [uri]);

  const handleThumbError = useCallback(() => {
    setThumbFailed(true);
  }, []);

  const handlePreviewPress = useCallback(() => {
    onPreview(attachment);
  }, [attachment, onPreview]);

  const handleRemovePress = useCallback(() => {
    onRemove(attachment.id);
  }, [attachment.id, onRemove]);

  const isDark = mode === 'dark';
  const cardBg = isIOS
    ? isDark
      ? 'rgba(255, 255, 255, 0.11)'
      : 'rgba(24, 24, 27, 0.055)'
    : colors.surfaceContainerLow;
  const cardBorder = isIOS
    ? isDark
      ? 'rgba(255, 255, 255, 0.15)'
      : 'rgba(24, 24, 27, 0.10)'
    : colors.outline;
  const iconBadgeBg = isIOS
    ? isDark
      ? 'rgba(255, 255, 255, 0.12)'
      : 'rgba(24, 24, 27, 0.07)'
    : colors.surfaceContainer;
  const removeBg = isDark ? 'rgba(28, 28, 32, 0.92)' : 'rgba(24, 24, 27, 0.86)';
  const removeBorder = isDark ? 'rgba(255, 255, 255, 0.26)' : 'rgba(255, 255, 255, 0.88)';
  const extLabel = useMemo(
    () => (isImage || isVideo ? null : extractFileExtension(attachment.name)),
    [attachment.name, isImage, isVideo],
  );

  return (
    <View style={styles.attachmentSlot}>
      {isImage ? (
        <Pressable
          testID={`composer-attachment-item-${attachment.id}`}
          accessibilityRole="button"
          accessibilityLabel={t('chat:composer.previewAttachment', {
            defaultValue: 'Preview {name}',
            name: attachment.name,
          })}
          onPress={handlePreviewPress}
          style={({ pressed }) => [
            styles.attachmentThumbCard,
            {
              backgroundColor: cardBg,
              borderColor: cardBorder,
              opacity: pressed ? 0.86 : 1,
              transform: [{ scale: pressed ? 0.96 : 1 }],
            },
          ]}
        >
          {uri && !thumbFailed ? (
            <ExpoImage
              source={{ uri }}
              style={styles.attachmentThumbImage}
              contentFit="cover"
              transition={100}
              onError={handleThumbError}
            />
          ) : (
            <Ionicons name="image-outline" size={24} color={colors.onSurfaceVariant} />
          )}
        </Pressable>
      ) : isVideo ? (
        <View
          testID={`composer-attachment-item-${attachment.id}`}
          accessible
          accessibilityLabel={attachment.name}
          style={[
            styles.attachmentVideoCard,
            {
              backgroundColor: cardBg,
              borderColor: cardBorder,
            },
          ]}
        >
          <Ionicons name="play-circle" size={24} color={colors.onSurface} />
          <Text
            style={[buzzTypography.micro, styles.attachmentVideoName, { color: colors.onSurfaceVariant }]}
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {attachment.name}
          </Text>
        </View>
      ) : (
        <View
          testID={`composer-attachment-item-${attachment.id}`}
          accessible
          accessibilityLabel={attachment.name}
          style={[
            styles.attachmentFileCard,
            {
              backgroundColor: cardBg,
              borderColor: cardBorder,
            },
          ]}
        >
          <View style={[styles.attachmentFileIconWrap, { backgroundColor: iconBadgeBg }]}>
            <Ionicons
              name={resolveFileIconName(attachment.mimeType)}
              size={18}
              color={colors.onSurface}
            />
          </View>
          <View style={styles.attachmentFileMeta}>
            <Text
              style={[buzzTypography.caption, styles.attachmentFileName, { color: colors.onSurface }]}
              numberOfLines={1}
              ellipsizeMode="middle"
            >
              {attachment.name}
            </Text>
            <Text
              style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}
              numberOfLines={1}
            >
              {extLabel ?? t('chat:message.attachment', 'Attachment')}
            </Text>
          </View>
        </View>
      )}
      <Pressable
        testID={`composer-attachment-remove-${attachment.id}`}
        accessibilityRole="button"
        accessibilityLabel={t('chat:composer.removeAttachment', {
          defaultValue: 'Remove {name}',
          name: attachment.name,
        })}
        hitSlop={{ top: 12, right: 12, bottom: 12, left: 12 }}
        onPress={handleRemovePress}
        style={({ pressed }) => [
          styles.attachmentRemoveBtn,
          {
            backgroundColor: removeBg,
            borderColor: removeBorder,
            opacity: pressed ? 0.78 : 1,
            transform: [{ scale: pressed ? 0.92 : 1 }],
          },
        ]}
      >
        <Ionicons name="close" size={12} color="#FFFFFF" />
      </Pressable>
    </View>
  );
});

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
  pendingAttachments?: readonly StagedAttachment[];
  onRemoveAttachment?: (id: string) => void;
  onPreviewAttachment?: (attachment: StagedAttachment) => void;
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
  pendingAttachments,
  onRemoveAttachment,
  onPreviewAttachment,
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
        } else if (
          !isControlled &&
          textToSend.trim() &&
          valueRef.current.trim() === textToSend.trim()
        ) {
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

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      void Haptics.selectionAsync();
      onRemoveAttachment?.(id);
    },
    [onRemoveAttachment],
  );

  const handlePreviewAttachment = useCallback(
    (attachment: StagedAttachment) => {
      void Haptics.selectionAsync();
      onPreviewAttachment?.(attachment);
    },
    [onPreviewAttachment],
  );

  const visiblePendingAttachments = useMemo(
    () =>
      effectiveEditingLabel || !pendingAttachments?.length
        ? EMPTY_ATTACHMENTS
        : pendingAttachments,
    [effectiveEditingLabel, pendingAttachments],
  );
  const hasPendingStrip = visiblePendingAttachments.length > 0;

  const attachmentStrip = useMemo(() => {
    if (!visiblePendingAttachments.length) return null;
    return (
      <ScrollView
        horizontal
        testID="composer-attachments"
        keyboardShouldPersistTaps="always"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.attachmentScroll}
      >
        {visiblePendingAttachments.map((att) => (
          <PendingAttachmentItem
            key={att.id}
            attachment={att}
            isIOS={isIOS}
            mode={mode}
            colors={colors}
            onPreview={handlePreviewAttachment}
            onRemove={handleRemoveAttachment}
          />
        ))}
      </ScrollView>
    );
  }, [
    colors,
    handlePreviewAttachment,
    handleRemoveAttachment,
    isIOS,
    mode,
    visiblePendingAttachments,
  ]);

  const handleFocus = useCallback(() => {
    if (!isIOS) setFocused(true);
  }, [isIOS]);
  const handleBlur = useCallback(() => {
    if (!isIOS) setFocused(false);
  }, [isIOS]);

  const canSend = computeComposerCanSend({
    disabled,
    isEditing,
    uploading,
    text: value,
    hasAttachments,
    pendingAttachmentCount: pendingAttachments?.length ?? 0,
  });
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
  const iosAttachmentDivider =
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
            hitSlop={{ top: 6, bottom: 6, left: 2, right: 2 }}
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
            <View style={styles.typingPill} accessibilityLiveRegion="polite">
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
            accessibilityLiveRegion="polite"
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
                hitSlop={13}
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
              hitSlop={13}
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
                testID="attach-button"
                disabled={disabled || uploading}
                accessibilityState={{ disabled: Boolean(disabled || uploading), busy: uploading }}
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
            <View style={styles.inputGlassColumn}>
              {attachmentStrip}
              {hasPendingStrip && (
                <View
                  style={[
                    styles.attachmentDivider,
                    { backgroundColor: iosAttachmentDivider },
                  ]}
                />
              )}
              <View style={styles.inputGlassInner}>
                <TextInput
                  ref={inputRef}
                  testID="message-input"
                  accessibilityLabel={placeholder || t('chat:composer.defaultPlaceholder')}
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
                  accessibilityState={{ disabled: !canSend }}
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
          {attachmentStrip}
          {hasPendingStrip && (
            <View
              style={[
                styles.attachmentDivider,
                { backgroundColor: colors.outlineVariant },
              ]}
            />
          )}
          <View style={styles.capsuleRow}>
            {onPickAttachment && !effectiveEditingLabel && (
              <Pressable
                testID="attach-button"
                accessibilityRole="button"
                disabled={disabled || uploading}
                accessibilityState={{ disabled: Boolean(disabled || uploading), busy: uploading }}
                hitSlop={4}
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
              accessibilityLabel={placeholder || t('chat:composer.defaultPlaceholder')}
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
              accessibilityState={{ disabled: !canSend }}
              hitSlop={4}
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
  inputGlassColumn: {
    width: '100%',
    borderRadius: 22,
    borderCurve: 'continuous',
    overflow: 'hidden',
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
  attachmentScroll: {
    paddingTop: 6,
    paddingBottom: 8,
    paddingLeft: 12,
    paddingRight: 10,
    gap: 4,
    alignItems: 'center',
  },
  attachmentDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 14,
  },
  attachmentSlot: {
    position: 'relative',
    paddingTop: 6,
    paddingRight: 6,
  },
  attachmentThumbCard: {
    width: 64,
    height: 64,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachmentThumbImage: {
    width: '100%',
    height: '100%',
  },
  attachmentVideoCard: {
    width: 64,
    height: 64,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  attachmentVideoName: {
    width: '100%',
    textAlign: 'center',
  },
  attachmentFileCard: {
    minWidth: 120,
    maxWidth: 168,
    height: 64,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  attachmentFileIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  attachmentFileMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  attachmentFileName: {
    fontWeight: '600',
  },
  attachmentRemoveBtn: {
    position: 'absolute',
    top: 0,
    right: 0,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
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
    borderRadius: 24,
    minHeight: 52,
  },
  capsuleRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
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
