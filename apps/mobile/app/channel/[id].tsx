import { groupDmLabel } from '@bubai/chat-client';
import { useTranslation } from 'react-i18next';
import { useLocale } from '@/i18n';
import { useTimeline, type LocalMessage } from '@/store/localTimeline';
import type { StagedAttachment } from '@/store/reconcileTimeline';
import { coalescedRefresh } from '@/store/coalescedRefresh';
import { createMessageUpdateBatcher } from '@/store/messageUpdateBatcher';
import {
  attachmentSource,
  openAttachment,
  resolveCachedAttachmentUri,
} from '@/services/attachments';
import { safeStagedUri } from '@/services/pickAttachments';
import { findFirstUnreadIndex, shouldShowJumpToLatest } from '@/services/timelineHelpers';
import { ConversationHeader } from '@/components/ConversationHeader';
import { useMessageActions, useMessageScroll } from '@/store/useMessageActions';
import type {
  ChatMessage,
  MessageAttachment,
} from '@bubai/chat-client';
import { buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { ConversationAsks } from '@/components/ConversationAsks';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewToken,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzComposer } from '@/components/BuzzComposer';
import {
  BuzzImageLightbox,
  type LightboxVideoItem,
} from '@/components/BuzzImageLightbox';
import { NavigationGlass } from '@/components/NavigationGlass';
import {
  BuzzMessageBubble,
  conversationPair,
  formatDayLabel,
  messagesStack,
} from '@/components/BuzzMessageBubble';
import { useToast } from '@/components/CopyFeedback';
import { MessageActionSheet } from '@/components/MessageActionSheet';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannel,
  useBubaiParticipantMap,
  useBubaiParticipants,
  useBubaiWsState,
} from '@/store/BubaiProvider';
import { useReduceMotion } from '@/theme/motion';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { useViewportWidth } from '@/theme/useViewportWidth';

const MAINTAIN_VISIBLE_CONTENT_POSITION = {
  minIndexForVisible: 0,
  autoscrollToTopThreshold: 80,
};
const LIST_CONTENT_STYLE_IOS_COMPOSER = { paddingTop: 0, paddingBottom: 12 };

interface StickyDatePillHandle {
  show: (label: string) => void;
}

const StickyDatePill = React.memo(
  forwardRef<StickyDatePillHandle>(function StickyDatePill(_props, ref) {
    const { colors, mode } = useBuzzTheme();
    const reduceMotion = useReduceMotion();
    const reduceMotionRef = useRef(reduceMotion);
    reduceMotionRef.current = reduceMotion;
    const [label, setLabel] = useState<string | null>(null);
    const labelRef = useRef<string | null>(null);
    const opacity = useRef(new Animated.Value(0)).current;
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useImperativeHandle(
      ref,
      () => ({
        show(nextLabel: string) {
          if (labelRef.current !== nextLabel) {
            labelRef.current = nextLabel;
            setLabel(nextLabel);
          }
          if (reduceMotionRef.current) {
            opacity.setValue(1);
          } else {
            Animated.timing(opacity, {
              toValue: 1,
              duration: 140,
              useNativeDriver: true,
            }).start();
          }
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            if (reduceMotionRef.current) {
              opacity.setValue(0);
            } else {
              Animated.timing(opacity, {
                toValue: 0,
                duration: 240,
                useNativeDriver: true,
              }).start();
            }
          }, 1200);
        },
      }),
      [opacity],
    );

    useEffect(() => {
      return () => {
        if (timerRef.current) clearTimeout(timerRef.current);
      };
    }, []);

    if (!label) return null;

    return (
      <Animated.View
        pointerEvents="none"
        testID="sticky-date-pill"
        style={[styles.stickyDateWrap, { opacity }]}
      >
        {Platform.OS === 'ios' ? (
          <NavigationGlass
            appearance={mode}
            interactive={false}
            fallbackColor={colors.surfaceContainerHigh}
          >
            <View style={styles.stickyDatePillIOS}>
              <Text style={[buzzTypography.micro, { color: colors.onSurface, fontWeight: '600' }]}>
                {label}
              </Text>
            </View>
          </NavigationGlass>
        ) : (
          <View
            style={[
              styles.stickyDatePill,
              {
                backgroundColor: colors.surfaceContainerHigh,
                borderColor: colors.outline,
              },
            ]}
          >
            <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant, fontWeight: '600' }]}>
              {label}
            </Text>
          </View>
        )}
      </Animated.View>
    );
  }),
);

interface JumpToLatestHandle {
  setVisible: (visible: boolean) => void;
  setBottomOffset: (offset: number) => void;
}

const JumpToLatestButton = React.memo(
  forwardRef<JumpToLatestHandle, { onPress: () => void; readOnly?: boolean }>(
    function JumpToLatestButton({ onPress, readOnly = false }, ref) {
      const { t } = useTranslation();
      const { colors, mode } = useBuzzTheme();
      const insets = useSafeAreaInsets();
      const [visible, setVisibleState] = useState(false);
      const visibleRef = useRef(false);
      const [customBottomOffset, setCustomBottomOffset] = useState<number | null>(null);
      const bottomOffsetRef = useRef<number | null>(null);

      useImperativeHandle(
        ref,
        () => ({
          setVisible(next: boolean) {
            if (visibleRef.current === next) return;
            visibleRef.current = next;
            if (next && bottomOffsetRef.current !== null) {
              setCustomBottomOffset(bottomOffsetRef.current);
            }
            setVisibleState(next);
          },
          setBottomOffset(offset: number) {
            if (bottomOffsetRef.current === offset) return;
            bottomOffsetRef.current = offset;
            if (visibleRef.current) {
              setCustomBottomOffset(offset);
            }
          },
        }),
        [],
      );

      if (!visible) return null;

      if (Platform.OS === 'ios') {
        const bottomOffset = readOnly
          ? 14
          : (customBottomOffset ?? Math.max(insets.bottom, 10) + 68);
        return (
          <View
            pointerEvents="box-none"
            style={[styles.jumpToLatestWrapIOS, { bottom: bottomOffset }]}
          >
            <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLowest}>
              <Pressable
                testID="jump-to-latest"
                accessibilityRole="button"
                accessibilityLabel={t('chat:message.jumpToLatest', 'Jump to latest messages')}
                onPress={onPress}
                style={styles.jumpToLatestBtnIOS}
              >
                <Ionicons name="chevron-down" size={20} color={colors.onSurface} />
              </Pressable>
            </NavigationGlass>
          </View>
        );
      }

      return (
        <Pressable
          testID="jump-to-latest"
          accessibilityRole="button"
          accessibilityLabel={t('chat:message.jumpToLatest', 'Jump to latest messages')}
          hitSlop={4}
          onPress={onPress}
          style={({ pressed }) => [
            styles.jumpToLatestBtn,
            {
              backgroundColor: colors.surfaceContainerHigh,
              borderColor: colors.outline,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <Ionicons name="chevron-down" size={20} color={colors.onSurface} />
        </Pressable>
      );
    },
  ),
);

interface ComposerSpacerHandle {
  setHeight: (nextHeight: number) => void;
}

const ComposerSpacer = React.memo(
  forwardRef<ComposerSpacerHandle, { initialHeight: number }>(function ComposerSpacer(
    { initialHeight },
    ref,
  ) {
    const [height, setHeightState] = useState(initialHeight);
    const heightRef = useRef(initialHeight);

    useImperativeHandle(
      ref,
      () => ({
        setHeight(nextHeight: number) {
          if (heightRef.current === nextHeight) return;
          heightRef.current = nextHeight;
          setHeightState(nextHeight);
        },
      }),
      [],
    );

    return <View pointerEvents="none" style={{ height }} />;
  }),
);

const keyExtractor = (item: LocalMessage) => item.id;

export default function ChannelScreen() {
  const { id, messageId, directory, channelName, archived } = useLocalSearchParams<{
    id: string;
    messageId?: string;
    directory?: string;
    channelName?: string;
    archived?: string;
  }>();
  const fromDirectory = directory === '1';
  const focused = useRef(false);
  const loaded = useRef(false);
  const loadVersion = useRef(0);
  const channelId = Array.isArray(id) ? id[0] : id || '';
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const { locale } = useLocale();
  const { colors } = useBuzzTheme();
  const windowWidth = useViewportWidth();
  const toast = useToast();

  const { serverUrl, authToken, activeOrgId, currentUserId } = useBubaiAuth();
  const channel = useBubaiChannel(channelId);
  const participants = useBubaiParticipants();
  const participantMap = useBubaiParticipantMap();
  const wsState = useBubaiWsState();
  const { client, subscribeWsEvents, clearChannelUnread, refreshBootstrap } = useBubaiActions();

  useEffect(() => {
    if (!channel && !fromDirectory && channelId && client) {
      void refreshBootstrap().catch(() => {});
    }
  }, [channel, channelId, client, fromDirectory, refreshBootstrap]);

  const [joining, setJoining] = useState(false);
  const [confirmed, setConfirmed] = useState('');
  const membershipKey = JSON.stringify([serverUrl, activeOrgId, currentUserId, channelId]);
  const isArchived = channel?.archived ?? (fromDirectory && archived === '1');
  const joined =
    channel?.createdByUserId === currentUserId || channel?.memberIds?.includes(currentUserId);
  const readOnly = Boolean(isArchived || (fromDirectory && !joined && confirmed !== membershipKey));

  const joinChannel = useCallback(async () => {
    if (!client || joining || isArchived) return;
    setJoining(true);
    try {
      await client.upsertChannelMember(channelId, { userId: currentUserId });
      setConfirmed(membershipKey);
      await refreshBootstrap();
    } catch {
      toast(t('chat:channel.joinFailed', 'Failed to join channel. Please try again.'));
    } finally {
      setJoining(false);
    }
  }, [channelId, client, currentUserId, isArchived, joining, membershipKey, refreshBootstrap, t, toast]);

  const dmPeer = useMemo(() => {
    if (channel?.kind !== 'dm' || !channel.dmKey) return undefined;
    const keys = channel.dmKey.split('|');
    if (keys.length > 2) return undefined;
    return participants.find(
      (p) =>
        p.id !== currentUserId &&
        keys.includes((p.role === 'agent' ? 'a:' : 'u:') + p.id),
    );
  }, [channel, currentUserId, participants]);

  const {
    rows: messages,
    update: setMessages,
    reconcile,
    snapshot,
  } = useTimeline(serverUrl, currentUserId, activeOrgId, channelId, null);

  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [nextCursorId, setNextCursorId] = useState<string>();
  const [loadingOlder, setLoadingOlder] = useState(false);

  const patchMessage = useCallback(
    (msgId: string, changes: Partial<ChatMessage>) => {
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, ...changes } : m)));
    },
    [setMessages],
  );

  const stickyDateRef = useRef<StickyDatePillHandle>(null);
  const jumpToLatestBtnRef = useRef<JumpToLatestHandle>(null);
  const composerSpacerRef = useRef<ComposerSpacerHandle>(null);
  const showJumpToLatestRef = useRef(false);
  const scrollOffsetRef = useRef(0);
  const composerHeightRef = useRef(0);
  const initialComposerSpacerHeight = Math.max(insets.bottom, 10) + 64;
  const initialComposerSpacerHeightRef = useRef(initialComposerSpacerHeight);
  initialComposerSpacerHeightRef.current = initialComposerSpacerHeight;
  const pendingScrollRafsRef = useRef<number[]>([]);

  const clearPendingScrollRafs = useCallback(() => {
    for (const rafId of pendingScrollRafsRef.current) {
      cancelAnimationFrame(rafId);
    }
    pendingScrollRafsRef.current = [];
  }, []);

  useEffect(() => clearPendingScrollRafs, [clearPendingScrollRafs]);

  const handleEnqueued = useCallback(() => {
    clearPendingScrollRafs();
    showJumpToLatestRef.current = false;
    jumpToLatestBtnRef.current?.setVisible(false);
    const frame1 = requestAnimationFrame(() => {
      const frame2 = requestAnimationFrame(() => {
        scrollRef.current.ref.current?.scrollToOffset({ offset: 0, animated: true });
        scrollOffsetRef.current = 0;
        showJumpToLatestRef.current = false;
        jumpToLatestBtnRef.current?.setVisible(false);
      });
      pendingScrollRafsRef.current.push(frame2);
    });
    pendingScrollRafsRef.current.push(frame1);
  }, [clearPendingScrollRafs]);

  const {
    draftScope,
    editingMessage,
    startEdit,
    cancelEdit,
    uploading,
    pendingAttachments,
    removePendingAttachment,
    retry,
    sendText,
    attach,
    react: handleToggleReaction,
  } = useMessageActions(
    channelId,
    null,
    setMessages,
    snapshot,
    patchMessage,
    handleEnqueued,
  );

  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;

  const [actionMessage, setActionMessage] = useState<ChatMessage | null>(null);
  const [previewGallery, setPreviewGallery] = useState<{
    sources: ImageSourcePropType[];
    index: number;
  } | null>(null);
  const [previewVideo, setPreviewVideo] = useState<LightboxVideoItem | null>(null);

  const initialUnreadRef = useRef<{ channelId: string; count: number }>({
    channelId: '',
    count: 0,
  });
  if (initialUnreadRef.current.channelId !== channelId) {
    initialUnreadRef.current = {
      channelId,
      count: channel?.unreadCount ?? 0,
    };
  }

  const handlePreviewPendingAttachment = useCallback((attachment: StagedAttachment) => {
    if (!attachment.mimeType.startsWith('image/')) return;
    const imageSources: ImageSourcePropType[] = [];
    let initialIndex = 0;
    for (const item of pendingAttachmentsRef.current) {
      if (!item.mimeType.startsWith('image/')) continue;
      const uri = safeStagedUri(item);
      if (!uri) continue;
      if (item.id === attachment.id) {
        initialIndex = imageSources.length;
      }
      imageSources.push({ uri });
    }
    if (imageSources.length) {
      setPreviewGallery({ sources: imageSources, index: initialIndex });
    }
  }, []);

  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      scrollOffsetRef.current = offset;
      const next = shouldShowJumpToLatest(offset);
      if (showJumpToLatestRef.current !== next) {
        showJumpToLatestRef.current = next;
        jumpToLatestBtnRef.current?.setVisible(next);
      }
    },
    [],
  );

  const handleComposerHeightChange = useCallback(
    (height: number) => {
      if (Platform.OS !== 'ios') return;
      const prevHeight = composerHeightRef.current;
      composerHeightRef.current = height;
      const nextSpacer = height + 12;
      composerSpacerRef.current?.setHeight(nextSpacer);
      jumpToLatestBtnRef.current?.setBottomOffset(nextSpacer);
      const grew =
        prevHeight > 0
          ? height > prevHeight
          : nextSpacer > initialComposerSpacerHeightRef.current;
      if (grew && scrollOffsetRef.current <= 80) {
        clearPendingScrollRafs();
        const frame1 = requestAnimationFrame(() => {
          scrollRef.current.ref.current?.scrollToOffset({ offset: 0, animated: false });
          scrollOffsetRef.current = 0;
          const frame2 = requestAnimationFrame(() => {
            scrollRef.current.ref.current?.scrollToOffset({ offset: 0, animated: false });
            scrollOffsetRef.current = 0;
          });
          pendingScrollRafsRef.current.push(frame2);
        });
        pendingScrollRafsRef.current.push(frame1);
      }
    },
    [clearPendingScrollRafs],
  );

  const handleSendText = sendText;

  const onViewableItemsRef = useRef(
    (info: { viewableItems: ViewToken<ChatMessage>[]; changed: ViewToken<ChatMessage>[] }) => {
      scrollRef.current.onViewableItemsChanged(info);
      const topMost = info.viewableItems[info.viewableItems.length - 1]?.item;
      if (topMost && showJumpToLatestRef.current) {
        stickyDateRef.current?.show(formatDayLabel(topMost.createdAt));
      }
    },
  );

  const loadInitial = useCallback(async () => {
    if (!client || !channelId) return;
    const version = ++loadVersion.current;
    const atRequest = snapshot();
    if (!loaded.current) setLoading(true);
    try {
      const msgRes = await client.getChannelMessages(channelId, {
        directoryPreview: fromDirectory,
        limit: 50,
        userId: currentUserId,
      });
      if (!focused.current || version !== loadVersion.current) return;
      let page = msgRes;
      let history = page.messages;
      while (
        messageId &&
        !history.some((m) => m.id === messageId) &&
        page.hasMore &&
        page.nextCursor != null
      ) {
        const older = await client.getChannelMessages(channelId, {
          directoryPreview: fromDirectory,
          userId: currentUserId,
          before: page.nextCursor,
          beforeId: page.nextCursorId,
          limit: 50,
        });
        if (!focused.current || !older.messages.length) break;
        history = [...older.messages, ...history];
        page = older;
      }
      if (!focused.current || version !== loadVersion.current) return;
      loaded.current = true;
      reconcile(history, atRequest);
      setHasMore(Boolean(page.hasMore));
      setNextCursorId(page.nextCursorId);
      setNextCursor(page.nextCursor ?? null);
      if (!readOnly) clearChannelUnread(channelId);
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [
    channelId,
    clearChannelUnread,
    client,
    currentUserId,
    messageId,
    reconcile,
    snapshot,
    fromDirectory,
    readOnly,
  ]);

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      if (!loaded.current || wsState === 'open') {
        void loadInitial().catch((error) => {
          if (!snapshot().length && (error?.status !== 401 || !authToken)) {
            toast(
              t('common:feedback.loadFailedWithReason', {
                defaultValue: 'Failed to load: {reason}',
                reason: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        });
      }
      return () => {
        focused.current = false;
      };
    }, [loadInitial, wsState, authToken, snapshot, t, toast]),
  );

  // Live WS updates for this channel with 60ms coalescing for rapid streaming updates
  useEffect(() => {
    if (!client) return;
    const previews = coalescedRefresh(
      (rootId: string) => client.getThreadPreview(channelId, rootId, currentUserId),
      (id, preview) => setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...preview } : m))),
    );
    const updateBatcher = createMessageUpdateBatcher((updates) => {
      setMessages((prev) => {
        let changed = false;
        const next = prev.map((m) => {
          const patch = updates.get(m.id);
          if (!patch) return m;
          changed = true;
          return { ...m, ...patch };
        });
        return changed ? next : prev;
      });
    }, 60);

    const unsubscribe = subscribeWsEvents((event) => {
      if (
        (event.type === 'message.created' ||
          event.type === 'message.updated' ||
          event.type === 'message.deleted') &&
        event.payload.channelId === channelId &&
        event.payload.threadId
      ) {
        const rootId = event.payload.threadId;
        if (focused.current) previews.schedule(rootId);
      }
      if (event.type === 'message.created') {
        const msg = event.payload;
        if (msg.channelId !== channelId) return;
        if (msg.threadId) return;
        updateBatcher.flush();
        setMessages((prev) =>
          prev.some((m) => m.id === msg.id)
            ? prev.map((m) => (m.id === msg.id ? msg : m))
            : [...prev, msg],
        );
        if (focused.current && !readOnly) clearChannelUnread(channelId);
      } else if (event.type === 'message.updated') {
        const msg = event.payload;
        if (msg.channelId !== channelId) return;
        updateBatcher.enqueue(msg.id, msg);
      } else if (event.type === 'message.deleted') {
        if (event.payload.channelId !== channelId) return;
        updateBatcher.flush();
        setMessages((prev) => prev.filter((m) => m.id !== event.payload.id));
      } else if (event.type === 'reaction.updated') {
        const { messageId: targetMessageId, reactions } = event.payload;
        setMessages((prev) =>
          prev.map((m) => (m.id === targetMessageId ? { ...m, reactions } : m)),
        );
      } else if (event.type === 'pins.updated') {
        if (event.payload.channelId !== channelId) return;
        const pinSet = new Set((event.payload.pins ?? []).map((p) => p.id));
        setMessages((prev) => prev.map((m) => ({ ...m, pinned: pinSet.has(m.id) })));
      }
    });
    return () => {
      unsubscribe();
      updateBatcher.close();
      previews.close();
    };
  }, [channelId, clearChannelUnread, subscribeWsEvents, client, currentUserId, readOnly, setMessages]);

  const loadOlder = useCallback(async () => {
    if (!client || !channelId || !hasMore || !nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await client.getChannelMessages(channelId, {
        directoryPreview: fromDirectory,
        before: nextCursor,
        beforeId: nextCursorId,
        userId: currentUserId,
        limit: 50,
      });
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const older = (res.messages ?? []).filter((m) => !seen.has(m.id));
        return [...older, ...prev];
      });
      setHasMore(Boolean(res.hasMore));
      setNextCursorId(res.nextCursorId);
      setNextCursor(res.nextCursor ?? null);
    } finally {
      setLoadingOlder(false);
    }
  }, [
    channelId,
    client,
    currentUserId,
    fromDirectory,
    hasMore,
    loadingOlder,
    nextCursor,
    nextCursorId,
    setMessages,
  ]);

  const handleEndReached = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);

  const handleTogglePin = useCallback(
    async (msg: ChatMessage) => {
      if (!client) return;
      try {
        if (msg.pinned) await client.unpinMessage(channelId, msg.id);
        else await client.pinMessage(channelId, msg.id, currentUserId);
        setMessages((prev) =>
          prev.map((m) => (m.id === msg.id ? { ...m, pinned: !msg.pinned } : m)),
        );
      } catch (err) {
        toast(
          t('chat:message.pinFailed', {
            defaultValue: 'Failed to update pin: {reason}',
            reason:
              err instanceof Error
                ? err.message
                : t('common:feedback.operationFailed', 'Operation failed'),
          }),
        );
      }
    },
    [channelId, client, currentUserId, setMessages, t, toast],
  );

  const handleDelete = useCallback(
    (msg: ChatMessage) => {
      Alert.alert(
        t('chat:message.deleteTitle', 'Delete message'),
        t('chat:message.deleteConfirm', 'Are you sure you want to delete this message?'),
        [
          { text: t('common:actions.cancel'), style: 'cancel' },
          {
            text: t('common:actions.delete'),
            style: 'destructive',
            onPress: async () => {
              if (!client) return;
              try {
                await client.deleteMessage(msg.id);
                setMessages((prev) => prev.filter((m) => m.id !== msg.id));
              } catch (err) {
                toast(
                  t('chat:message.deleteFailed', {
                    defaultValue: 'Failed to delete: {reason}',
                    reason:
                      err instanceof Error
                        ? err.message
                        : t('common:feedback.operationFailed', 'Operation failed'),
                  }),
                );
              }
            },
          },
        ],
      );
    },
    [client, setMessages, t, toast],
  );

  // Inverted list data: newest at index 0
  const invertedMessages = useMemo(() => [...messages].reverse(), [messages]);
  const scroll = useMessageScroll(invertedMessages, messageId);
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;

  const jumpToLatest = useCallback(() => {
    scrollRef.current.ref.current?.scrollToOffset({ offset: 0, animated: true });
    scrollOffsetRef.current = 0;
    showJumpToLatestRef.current = false;
    jumpToLatestBtnRef.current?.setVisible(false);
  }, []);

  const firstUnreadIndex = useMemo(
    () => findFirstUnreadIndex(invertedMessages.length, initialUnreadRef.current.count),
    [invertedMessages.length],
  );

  const pair = useMemo(() => conversationPair(channel), [channel]);
  const groupTitle = useMemo(
    () => groupDmLabel(channel?.dmKey, currentUserId, participants, locale),
    [channel?.dmKey, currentUserId, locale, participants],
  );
  const title =
    channel?.kind === 'dm'
      ? groupTitle || dmPeer?.name || channel.topic || channel.name
      : channel?.name || channelName || t('common:nav.channel');

  // Stable callbacks for header, list items, sheets & lightbox
  const handleBack = useCallback(() => {
    router.back();
  }, [router]);

  const handleOpenDetails = useCallback(() => {
    router.push(`/channel/details/${encodeURIComponent(channelId)}`);
  }, [channelId, router]);

  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const mediaRef = useRef({ serverUrl, authToken });
  mediaRef.current = { serverUrl, authToken };

  const handleBubbleLongPress = useCallback((msg: ChatMessage) => {
    if (!readOnlyRef.current) setActionMessage(msg);
  }, []);

  const handleBubbleToggleReaction = useCallback(
    (mid: string, emoji: string) => {
      if (!readOnlyRef.current) void handleToggleReaction(mid, emoji);
    },
    [handleToggleReaction],
  );

  const handleOpenThread = useCallback(
    (msg: ChatMessage) => {
      router.push(`/thread/${encodeURIComponent(channelId)}/${encodeURIComponent(msg.id)}`);
    },
    [channelId, router],
  );

  const handleOpenImage = useCallback((att: MessageAttachment) => {
    const { serverUrl: currentServerUrl, authToken: currentAuthToken } = mediaRef.current;
    setPreviewVideo(null);
    setPreviewGallery({
      sources: [attachmentSource(currentServerUrl!, att.url, currentAuthToken)],
      index: 0,
    });
  }, []);

  const handleOpenVideo = useCallback(
    (att: MessageAttachment) => {
      const { serverUrl: currentServerUrl, authToken: currentAuthToken } = mediaRef.current;
      if (!currentServerUrl) return;
      try {
        const resolved = attachmentSource(currentServerUrl, att.url, currentAuthToken);
        setPreviewGallery(null);
        setPreviewVideo({
          uri: resolved.uri,
          headers: resolved.headers,
          mimeType: att.mimeType,
          name: att.name,
          durationMs: att.durationMs,
          resolveLocalUri: resolved.headers
            ? () => resolveCachedAttachmentUri(currentServerUrl, att, currentAuthToken)
            : undefined,
          onShareExternal: () => {
            void openAttachment(currentServerUrl, att, currentAuthToken).catch((error) =>
              toast(
                t('chat:message.openFailed', {
                  defaultValue: 'Failed to open: {reason}',
                  reason: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
          },
        });
      } catch (error) {
        toast(
          t('chat:message.openFailed', {
            defaultValue: 'Failed to open: {reason}',
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    [t, toast],
  );

  const handleOpenGallery = useCallback((sources: ImageSourcePropType[], idx: number) => {
    setPreviewVideo(null);
    setPreviewGallery({ sources, index: idx });
  }, []);

  const handleOpenChannel = useCallback(
    (targetChannelId: string) => {
      if (targetChannelId !== channelId) {
        router.push(`/channel/${encodeURIComponent(targetChannelId)}`);
      }
    },
    [channelId, router],
  );

  const handleOpenAgentProfile = useCallback(
    (aid: string) => {
      router.push(
        `/agent/${encodeURIComponent(aid)}?channelId=${encodeURIComponent(channelId)}`,
      );
    },
    [channelId, router],
  );

  const handleOpenTerminal = useCallback(
    (sid: string, senderId?: string) => {
      router.push(
        `/terminal/${encodeURIComponent(sid)}?agentId=${encodeURIComponent(senderId ?? '')}`,
      );
    },
    [router],
  );

  const handleCloseActionSheet = useCallback(() => {
    setActionMessage(null);
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setPreviewGallery(null);
    setPreviewVideo(null);
  }, []);

  const handleSheetTogglePin = useCallback(
    (msg: ChatMessage) => {
      void handleTogglePin(msg);
    },
    [handleTogglePin],
  );

  const handleSheetReact = useCallback(
    (mid: string, emoji: string) => {
      void handleToggleReaction(mid, emoji);
    },
    [handleToggleReaction],
  );

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<LocalMessage>) => {
      // In inverted list, chronological previous is index + 1, next is index - 1
      const chronoPrev = invertedMessages[index + 1];
      const chronoNext = invertedMessages[index - 1];
      const stackPrevious = messagesStack(chronoPrev, item);
      const stackNext = messagesStack(item, chronoNext);
      const showDayDivider =
        !chronoPrev || formatDayLabel(chronoPrev.createdAt) !== formatDayLabel(item.createdAt);

      return (
        <BuzzMessageBubble
          message={item}
          onRetry={readOnly ? undefined : retry}
          sender={participantMap.get(item.senderId)}
          currentUserId={currentUserId}
          serverBaseUrl={serverUrl || ''}
          windowWidth={windowWidth}
          hideSender={!!pair?.has(currentUserId) && pair.has(item.senderId)}
          stackPrevious={stackPrevious}
          stackNext={stackNext}
          showDayDivider={showDayDivider}
          showUnreadDivider={firstUnreadIndex >= 0 && index === firstUnreadIndex}
          onLongPress={handleBubbleLongPress}
          onToggleReaction={handleBubbleToggleReaction}
          onOpenThread={readOnly ? undefined : handleOpenThread}
          onOpenImage={handleOpenImage}
          onOpenVideo={handleOpenVideo}
          onOpenGallery={handleOpenGallery}
          onOpenChannel={handleOpenChannel}
          onOpenAgentProfile={handleOpenAgentProfile}
          onOpenTerminal={handleOpenTerminal}
        />
      );
    },
    [
      invertedMessages,
      readOnly,
      retry,
      participantMap,
      currentUserId,
      serverUrl,
      windowWidth,
      pair,
      firstUnreadIndex,
      handleBubbleLongPress,
      handleBubbleToggleReaction,
      handleOpenThread,
      handleOpenImage,
      handleOpenVideo,
      handleOpenGallery,
      handleOpenChannel,
      handleOpenAgentProfile,
      handleOpenTerminal,
    ],
  );

  const listFooter = useMemo(
    () =>
      loadingOlder ? (
        <View style={{ paddingVertical: 12 }}>
          <ActivityIndicator size="small" color={colors.onSurfaceVariant} />
        </View>
      ) : null,
    [colors.onSurfaceVariant, loadingOlder],
  );

  const listEmpty = useMemo(
    () => (
      <View style={styles.emptyState}>
        <Ionicons
          name={groupTitle ? 'people-outline' : 'sparkles-outline'}
          size={28}
          color={colors.onSurfaceVariant}
        />
        <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>{title}</Text>
        <Text
          style={[
            buzzTypography.bodySmall,
            { color: colors.onSurfaceVariant, textAlign: 'center' },
          ]}
        >
          {channel?.kind === 'dm'
            ? dmPeer?.role === 'agent'
              ? t('chat:channel.emptyAgentDm', 'Send a message directly to this agent.')
              : t('chat:channel.emptyDm', 'Send the first message.')
            : t('chat:channel.emptyChannel', 'Type @ to mention an agent and start collaborating.')}
        </Text>
      </View>
    ),
    [channel?.kind, colors.onSurface, colors.onSurfaceVariant, dmPeer?.role, groupTitle, t, title],
  );

  const handleJoinPress = useCallback(() => {
    void joinChannel();
  }, [joinChannel]);

  const listMounted = !(loading && !messages.length);
  useEffect(() => {
    if (!listMounted || Platform.OS !== 'ios' || readOnly) return;
    if (composerHeightRef.current > 0) {
      const nextSpacer = composerHeightRef.current + 12;
      composerSpacerRef.current?.setHeight(nextSpacer);
      jumpToLatestBtnRef.current?.setBottomOffset(nextSpacer);
    }
  }, [listMounted, readOnly]);

  const listHeader = useMemo(
    () =>
      Platform.OS === 'ios' && !readOnly ? (
        <ComposerSpacer
          ref={composerSpacerRef}
          initialHeight={initialComposerSpacerHeight}
        />
      ) : null,
    [initialComposerSpacerHeight, readOnly],
  );

  const listContentStyle = useMemo(
    () =>
      Platform.OS === 'ios' && !readOnly
        ? LIST_CONTENT_STYLE_IOS_COMPOSER
        : styles.listContent,
    [readOnly],
  );

  const composerNode = (
    <BuzzComposer
      draftScope={draftScope}
      editingMessage={editingMessage}
      onSendText={handleSendText}
      onPickAttachment={editingMessage ? undefined : attach}
      uploading={uploading}
      pendingAttachments={pendingAttachments}
      onRemoveAttachment={removePendingAttachment}
      onPreviewAttachment={handlePreviewPendingAttachment}
      placeholder={t('chat:composer.defaultPlaceholder')}
      currentUserId={currentUserId}
      channel={channel}
      messagesSnapshot={snapshot}
      editingLabel={editingMessage ? t('chat:composer.editingMessage') : null}
      onCancelEdit={cancelEdit}
      onHeightChange={Platform.OS === 'ios' ? handleComposerHeightChange : undefined}
    />
  );

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: colors.surface,
          paddingTop: insets.top,
          paddingBottom: Platform.OS === 'ios' ? 0 : insets.bottom,
        },
      ]}
    >
      <ConversationHeader
        title={title}
        peer={dmPeer}
        groupDm={Boolean(groupTitle)}
        onBack={handleBack}
        onDetails={channel && !readOnly ? handleOpenDetails : undefined}
      />
      {!readOnly && <ConversationAsks channelId={channelId} />}

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        <View style={styles.contentStage}>
          {loading && !messages.length ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.onSurfaceVariant} />
            </View>
          ) : (
            <View style={styles.listStage}>
              <StickyDatePill ref={stickyDateRef} />
              <FlatList
                style={styles.list}
                ref={scroll.ref}
                onScrollToIndexFailed={scroll.onScrollToIndexFailed}
                onViewableItemsChanged={onViewableItemsRef.current}
                onScroll={handleListScroll}
                scrollEventThrottle={32}
                inverted
                data={invertedMessages}
                keyExtractor={keyExtractor}
                contentContainerStyle={listContentStyle}
                keyboardDismissMode="interactive"
                keyboardShouldPersistTaps="handled"
                initialNumToRender={16}
                maxToRenderPerBatch={8}
                windowSize={9}
                updateCellsBatchingPeriod={32}
                maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
                removeClippedSubviews={Platform.OS === 'android'}
                onEndReached={handleEndReached}
                onEndReachedThreshold={0.2}
                ListHeaderComponent={listHeader}
                ListFooterComponent={listFooter}
                ListEmptyComponent={listEmpty}
                renderItem={renderItem}
              />
              <JumpToLatestButton
                ref={jumpToLatestBtnRef}
                onPress={jumpToLatest}
                readOnly={readOnly}
              />
            </View>
          )}

          {readOnly ? (
            <View
              testID="directory-preview"
              style={[
                styles.readOnlyBar,
                {
                  borderColor: colors.outline,
                  backgroundColor: colors.surface,
                  paddingBottom: Platform.OS === 'ios' ? Math.max(insets.bottom, 12) : 12,
                },
              ]}
            >
              <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                {isArchived
                  ? t('chat:channel.archivedReadOnly', 'This channel is archived and read-only.')
                  : t('chat:channel.joinToSend', 'Join this channel to send messages')}
              </Text>
              {!isArchived && (
                <Pressable
                  testID="directory-join"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: joining, busy: joining }}
                  disabled={joining}
                  hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
                  onPress={handleJoinPress}
                  style={{
                    backgroundColor: colors.primary,
                    borderRadius: 18,
                    paddingVertical: 7,
                    paddingHorizontal: 16,
                  }}
                >
                  <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>
                    {joining ? t('chat:channel.joining', 'Joining...') : t('chat:channel.join', 'Join')}
                  </Text>
                </Pressable>
              )}
            </View>
          ) : Platform.OS === 'ios' ? (
            <View pointerEvents="box-none" style={styles.floatingComposer}>
              {composerNode}
            </View>
          ) : (
            composerNode
          )}
        </View>
      </KeyboardAvoidingView>

      {/* Long-Press Message Action Sheet */}
      <MessageActionSheet
        message={actionMessage}
        isOwn={Boolean(
          actionMessage &&
            actionMessage.senderRole === 'human' &&
            actionMessage.senderId === currentUserId,
        )}
        onClose={handleCloseActionSheet}
        onReact={handleSheetReact}
        onReplyThread={handleOpenThread}
        onTogglePin={handleSheetTogglePin}
        onEdit={startEdit}
        onDelete={handleDelete}
      />

      {/* Full-Screen Media Gallery & Video Lightbox */}
      <BuzzImageLightbox
        items={previewGallery?.sources ?? null}
        initialIndex={previewGallery?.index ?? 0}
        videoItem={previewVideo}
        onClose={handleCloseLightbox}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  contentStage: {
    flex: 1,
  },
  listStage: {
    flex: 1,
  },
  list: {
    flex: 1,
  },
  floatingComposer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 20,
  },
  readOnlyBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingTop: 12,
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    paddingVertical: 12,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 80,
    gap: 8,
  },
  stickyDateWrap: {
    position: 'absolute',
    top: 10,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 10,
  },
  stickyDatePillIOS: {
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  stickyDatePill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  jumpToLatestWrapIOS: {
    position: 'absolute',
    right: 16,
    zIndex: 15,
  },
  jumpToLatestBtnIOS: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  jumpToLatestBtn: {
    position: 'absolute',
    right: 16,
    bottom: 14,
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
});
