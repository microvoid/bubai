import type { LocalMessage } from '../store/localTimeline';
import { VoiceMessage, formatMediaDuration } from './VoiceMessage';
import { SwipeReply } from './SwipeReply';
import {
  attachmentSource,
  openAttachment,
  type ResolvedMediaSource,
} from '../services/attachments';
import {
  isMessageEdited,
  isPlainTextMessage,
  parseFileLink,
  preprocessInlineTokens,
  splitMessageSegments,
  stripMarkdownPreview,
  type MessageSegment,
} from '../services/messageContent';
import { useBubaiStoreApi, useMediaCredentials } from '../store/BubaiProvider';
import type { Channel, ChatMessage, MessageAttachment, Participant } from '@bubai/chat-client';
import { buzzMessageLayout, buzzRadii, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mobileI18n } from '../i18n';
import {
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type ImageSourcePropType,
} from 'react-native';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import { useSharedValue } from 'react-native-reanimated';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { useViewportWidth } from '../theme/useViewportWidth';
import { AgentProgressCard } from './AgentProgressCard';
import { hasStructuredProgress } from './progressNarrative';
import { MessageDeliverablesBar } from './MessageDeliverablesBar';
import { TurnUsageChip } from './TurnUsageChip';
import Markdown, { MarkdownIt, type RenderRules } from 'react-native-markdown-display';
import { BuzzAvatar } from './BuzzAvatar';
import { useCopyFeedback, useToast } from './CopyFeedback';

const MONO_FONT = Platform.select({
  ios: 'Menlo',
  android: 'monospace',
  default: 'monospace',
});

const messageMarkdownIt = MarkdownIt({ typographer: true, linkify: true });
const defaultValidateLink = messageMarkdownIt.validateLink.bind(messageMarkdownIt);
messageMarkdownIt.validateLink = (url: string) =>
  /^file:\/\//i.test(url.trim()) || defaultValidateLink(url);

function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatDayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const msgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - msgDay) / 86_400_000);
  if (diffDays === 0) return mobileI18n.t('common:time.today');
  if (diffDays === 1) return mobileI18n.t('common:time.yesterday');
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function messagesStack(first?: ChatMessage, next?: ChatMessage): boolean {
  if (!first || !next || first.attachments?.length || next.attachments?.length) return false;
  return (
    first.senderId === next.senderId &&
    first.senderRole === next.senderRole &&
    Math.abs(next.createdAt - first.createdAt) <= 5 * 60 * 1000 &&
    new Date(first.createdAt).toDateString() === new Date(next.createdAt).toDateString()
  );
}

/** Hide redundant author furniture only for the two confirmed members of a conversation. */
export function conversationPair(channel: Channel | undefined): ReadonlySet<string> | undefined {
  const metadata =
    channel?.kind === 'dm' && channel.dmKey
      ? channel.dmKey.split('|').map((key) => key.replace(/^[ua]:/, ''))
      : undefined;
  const roster = new Set(channel?.memberIds?.length ? channel.memberIds : metadata);
  if (roster.size !== 2 || (metadata && (metadata.length !== 2 || metadata.some((id) => !roster.has(id))))) {
    return;
  }
  return roster;
}

const MOBILE_FILMSTRIP_HEIGHT = 156;
const MOBILE_FILMSTRIP_DEFAULT_WIDTH = 180;
const MOBILE_FILMSTRIP_MIN_RATIO = 0.58;
const MOBILE_FILMSTRIP_MAX_RATIO = 1.75;

function resolveFilmstripThumbSize(
  imgWidth?: number,
  imgHeight?: number,
): { width: number; height: number } {
  if (
    !imgWidth ||
    !imgHeight ||
    !Number.isFinite(imgWidth) ||
    !Number.isFinite(imgHeight) ||
    imgWidth <= 0 ||
    imgHeight <= 0
  ) {
    return { width: MOBILE_FILMSTRIP_DEFAULT_WIDTH, height: MOBILE_FILMSTRIP_HEIGHT };
  }
  const clampedRatio = Math.min(
    MOBILE_FILMSTRIP_MAX_RATIO,
    Math.max(MOBILE_FILMSTRIP_MIN_RATIO, imgWidth / imgHeight),
  );
  return {
    width: Math.round(MOBILE_FILMSTRIP_HEIGHT * clampedRatio),
    height: MOBILE_FILMSTRIP_HEIGHT,
  };
}

function resolveSingleImageThumbSize(
  imgWidth?: number,
  imgHeight?: number,
  maxWidth = 224,
  maxHeight = 260,
): { width: number; height: number } {
  const safeMaxWidth = Math.max(120, Math.floor(maxWidth));
  if (!imgWidth || !imgHeight || imgWidth <= 0 || imgHeight <= 0) {
    return { width: Math.min(204, safeMaxWidth), height: 156 };
  }
  const ratio = imgWidth / imgHeight;
  let w: number;
  let h: number;
  if (ratio >= 1) {
    w = safeMaxWidth;
    h = Math.round(w / ratio);
    if (h > maxHeight) {
      h = maxHeight;
      w = Math.round(h * ratio);
    }
    if (h < 96) h = 96;
  } else {
    h = maxHeight;
    w = Math.round(h * ratio);
    if (w > safeMaxWidth) {
      w = safeMaxWidth;
      h = Math.round(w / ratio);
    }
    if (w < 112) w = 112;
  }
  return { width: Math.min(w, safeMaxWidth), height: Math.min(h, maxHeight) };
}

const FILE_CHIP_HIT_SLOP = { top: 7, bottom: 7 } as const;

function resolveVideoFormatBadge(att: Pick<MessageAttachment, 'name' | 'mimeType'>): string {
  const extMatch = att.name?.match(/\.([A-Za-z0-9]{2,5})$/);
  if (extMatch) return extMatch[1].toUpperCase();
  const sub = att.mimeType.split('/')[1]?.split(';')[0]?.trim();
  if (sub && sub.length <= 6) return sub.toUpperCase();
  return 'VIDEO';
}

const EMPTY_ATTACHMENTS: MessageAttachment[] = [];
const EMPTY_GROUPED_ATTACHMENTS = {
  imageAttachments: EMPTY_ATTACHMENTS,
  videoAttachments: EMPTY_ATTACHMENTS,
  audioAttachments: EMPTY_ATTACHMENTS,
  fileAttachments: EMPTY_ATTACHMENTS,
};
const EMPTY_SEGMENTS: MessageSegment[] = [];
const EMPTY_GROUPED_SEGMENTS = {
  markdownSegments: EMPTY_SEGMENTS,
  inlineImageSegments: EMPTY_SEGMENTS,
};

const MessageThumbImage = React.memo(function MessageThumbImage({
  source,
  width,
  height,
  placeholderBg,
  iconColor,
  contentPosition = 'center',
}: {
  source: ResolvedMediaSource;
  width: number;
  height: number;
  placeholderBg: string;
  iconColor: string;
  contentPosition?: 'top' | 'center';
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const handleLoad = useCallback(() => {
    setStatus((prev) => (prev === 'error' ? 'error' : 'loaded'));
  }, []);
  const handleError = useCallback(() => {
    setStatus('error');
  }, []);

  return (
    <View style={{ width, height, backgroundColor: placeholderBg, alignItems: 'center', justifyContent: 'center' }}>
      {status !== 'error' && (
        <ExpoImage
          source={source}
          cachePolicy="memory-disk"
          recyclingKey={source.uri}
          contentFit="cover"
          contentPosition={contentPosition}
          transition={100}
          style={[StyleSheet.absoluteFill, { width, height }]}
          onLoad={handleLoad}
          onError={handleError}
        />
      )}
      {status === 'loading' && (
        <Ionicons name="image-outline" size={22} color={iconColor} style={{ opacity: 0.45 }} />
      )}
      {status === 'error' && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <Ionicons name="alert-circle-outline" size={20} color={iconColor} />
          <Text style={[buzzTypography.micro, { color: iconColor }]}>
            {t('chat:message.imageLoadFailed', 'Failed to load image')}
          </Text>
        </View>
      )}
    </View>
  );
});

interface MessageContentProps {
  content: string;
  textColor: string;
  mutedColor: string;
  codeBg: string;
  codeBorderColor: string;
  tokenPillBg: string;
  tokenPillFg: string;
  filePillFg: string;
  linkColor: string;
  onOpenChannel?: (channelId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onLongPress?: () => void;
  onTableTouchChange?: (active: boolean) => void;
}

const MarkdownMessageContent = React.memo(function MarkdownMessageContent({
  content,
  textColor,
  mutedColor,
  codeBg,
  codeBorderColor,
  tokenPillBg,
  tokenPillFg,
  filePillFg,
  linkColor,
  onOpenChannel,
  onOpenAgentProfile,
  onLongPress,
  onTableTouchChange,
}: MessageContentProps) {
  const { t } = useTranslation();
  const storeApi = useBubaiStoreApi();
  const toast = useToast();
  const copyFeedback = useCopyFeedback();

  const handlersRef = useRef({
    onOpenChannel,
    onOpenAgentProfile,
    onLongPress,
    onTableTouchChange,
    copyFeedback,
    toast,
    t,
  });
  handlersRef.current = {
    onOpenChannel,
    onOpenAgentProfile,
    onLongPress,
    onTableTouchChange,
    copyFeedback,
    toast,
    t,
  };

  const processed = useMemo(() => {
    if (!content.includes('@') && !content.includes('#')) return content;
    const { participants, channels } = storeApi.getSnapshot();
    return preprocessInlineTokens(content, { participants, channels });
  }, [content, storeApi]);

  const rules = useMemo<RenderRules>(
    () => ({
      fence: (node) => {
        const raw = typeof node.content === 'string' ? node.content.replace(/\n$/, '') : '';
        const lang = String((node as { sourceInfo?: string }).sourceInfo ?? '').trim().split(/\s+/)[0] || '';
        return (
          <View
            key={node.key}
            style={[
              styles.codeBlockContainer,
              { backgroundColor: codeBg, borderColor: codeBorderColor },
            ]}
          >
            <View style={[styles.codeBlockHeader, { borderBottomColor: codeBorderColor }]}>
              <Text style={[styles.codeBlockLang, { color: mutedColor }]}>
                {lang || 'code'}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('chat:message.copyCodeBlock', 'Copy code block')}
                hitSlop={8}
                onPress={() =>
                  handlersRef.current.copyFeedback(
                    raw,
                    handlersRef.current.t('chat:message.codeCopied', 'Code copied'),
                  )
                }
                style={styles.codeBlockCopyBtn}
              >
                <Ionicons name="copy-outline" size={13} color={mutedColor} />
                <Text style={[styles.codeBlockCopyLabel, { color: mutedColor }]}>
                  {t('common:actions.copy')}
                </Text>
              </Pressable>
            </View>
            <GestureScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              disallowInterruption
              onTouchStart={() => handlersRef.current.onTableTouchChange?.(true)}
              onTouchEnd={() => handlersRef.current.onTableTouchChange?.(false)}
              onTouchCancel={() => handlersRef.current.onTableTouchChange?.(false)}
              onScrollBeginDrag={() => handlersRef.current.onTableTouchChange?.(true)}
              onScrollEndDrag={() => handlersRef.current.onTableTouchChange?.(false)}
              onMomentumScrollEnd={() => handlersRef.current.onTableTouchChange?.(false)}
              contentContainerStyle={styles.codeBlockScrollContent}
            >
              <Text selectable style={[styles.codeBlockText, { color: textColor }]}>
                {raw}
              </Text>
            </GestureScrollView>
          </View>
        );
      },
      code_block: (node) => {
        const raw = typeof node.content === 'string' ? node.content.replace(/\n$/, '') : '';
        return (
          <View
            key={node.key}
            style={[
              styles.codeBlockContainer,
              { backgroundColor: codeBg, borderColor: codeBorderColor },
            ]}
          >
            <GestureScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              disallowInterruption
              onTouchStart={() => handlersRef.current.onTableTouchChange?.(true)}
              onTouchEnd={() => handlersRef.current.onTableTouchChange?.(false)}
              onTouchCancel={() => handlersRef.current.onTableTouchChange?.(false)}
              onScrollBeginDrag={() => handlersRef.current.onTableTouchChange?.(true)}
              onScrollEndDrag={() => handlersRef.current.onTableTouchChange?.(false)}
              onMomentumScrollEnd={() => handlersRef.current.onTableTouchChange?.(false)}
              contentContainerStyle={styles.codeBlockScrollContent}
            >
              <Text selectable style={[styles.codeBlockText, { color: textColor }]}>
                {raw}
              </Text>
            </GestureScrollView>
          </View>
        );
      },
      list_item: (node, children, parent, mdStyles, inheritedStyles = {}) => {
        const isOrdered = parent.some((el) => el.type === 'ordered_list');
        if (isOrdered) {
          const orderedList = parent.find((el) => el.type === 'ordered_list');
          const start = Number(orderedList?.attributes?.start) || 1;
          const num = start + (node.index ?? 0);
          return (
            <View key={node.key} style={mdStyles._VIEW_SAFE_list_item}>
              <Text style={[inheritedStyles, mdStyles.ordered_list_icon, { color: mutedColor }]}>
                {num}.
              </Text>
              <View style={mdStyles._VIEW_SAFE_ordered_list_content}>{children}</View>
            </View>
          );
        }
        return (
          <View key={node.key} style={mdStyles._VIEW_SAFE_list_item}>
            <Text
              accessible={false}
              style={[inheritedStyles, mdStyles.bullet_list_icon, { color: mutedColor }]}
            >
              •
            </Text>
            <View style={mdStyles._VIEW_SAFE_bullet_list_content}>{children}</View>
          </View>
        );
      },
      table: (node, children, _parent, mdStyles) => (
        <GestureScrollView
          key={node.key}
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          disallowInterruption
          onTouchStart={() => handlersRef.current.onTableTouchChange?.(true)}
          onTouchEnd={() => handlersRef.current.onTableTouchChange?.(false)}
          onTouchCancel={() => handlersRef.current.onTableTouchChange?.(false)}
          onScrollBeginDrag={() => handlersRef.current.onTableTouchChange?.(true)}
          onScrollEndDrag={() => handlersRef.current.onTableTouchChange?.(false)}
          onMomentumScrollEnd={() => handlersRef.current.onTableTouchChange?.(false)}
          style={styles.tableScroll}
          contentContainerStyle={styles.tableScrollContent}
        >
          <View style={mdStyles.table}>{children}</View>
        </GestureScrollView>
      ),
      link: (node, children, _parent, mdStyles, onLinkPress) => {
        const href = String(node.attributes?.href ?? '');
        if (href.startsWith('bubai-mention://')) {
          const [rawId, query] = href.slice('bubai-mention://'.length).split('?');
          const targetId = decodeURIComponent(rawId || '');
          const isAgentTarget = query?.includes('role=agent');
          return (
            <Text
              key={node.key}
              accessibilityRole="button"
              testID={`mention-pill-${targetId}`}
              onLongPress={() => handlersRef.current.onLongPress?.()}
              onPress={() => {
                const openProfile = handlersRef.current.onOpenAgentProfile;
                if (isAgentTarget && openProfile) {
                  void Haptics.selectionAsync().catch(() => {});
                  openProfile(targetId);
                }
              }}
              style={[
                styles.tokenPillText,
                { backgroundColor: tokenPillBg, color: tokenPillFg },
              ]}
            >
              {' '}
              {children}{' '}
            </Text>
          );
        }
        if (href.startsWith('bubai-channel://')) {
          const targetChannelId = decodeURIComponent(href.slice('bubai-channel://'.length));
          return (
            <Text
              key={node.key}
              accessibilityRole="button"
              testID={`channel-pill-${targetChannelId}`}
              onLongPress={() => handlersRef.current.onLongPress?.()}
              onPress={() => {
                const openChannel = handlersRef.current.onOpenChannel;
                if (openChannel) {
                  void Haptics.selectionAsync().catch(() => {});
                  openChannel(targetChannelId);
                }
              }}
              style={[
                styles.tokenPillText,
                { backgroundColor: tokenPillBg, color: tokenPillFg },
              ]}
            >
              {' '}
              {children}{' '}
            </Text>
          );
        }
        if (/^file:\/\//i.test(href)) {
          const parsed = parseFileLink(href);
          return (
            <Text
              key={node.key}
              accessibilityRole="link"
              accessibilityHint={t('chat:message.copyFilePathHint', 'Tap to copy file path')}
              onLongPress={() => handlersRef.current.onLongPress?.()}
              onPress={() =>
                handlersRef.current.copyFeedback(
                  parsed.copyPath,
                  handlersRef.current.t('chat:message.pathCopied', {
                    defaultValue: 'Copied path: {name}',
                    name: parsed.basename,
                  }),
                )
              }
              style={[
                styles.fileLinkPill,
                { color: filePillFg },
              ]}
            >
              {children}
            </Text>
          );
        }
        return (
          <Text
            key={node.key}
            style={mdStyles.link}
            onLongPress={() => handlersRef.current.onLongPress?.()}
            onPress={() => {
              if (onLinkPress) {
                onLinkPress(href);
              }
            }}
          >
            {children}
          </Text>
        );
      },
    }),
    [
      codeBg,
      codeBorderColor,
      filePillFg,
      mutedColor,
      t,
      textColor,
      tokenPillBg,
      tokenPillFg,
    ],
  );

  const mdStyle = useMemo(
    () => ({
      body: {
        ...buzzTypography.message,
        fontSize: 15.5,
        lineHeight: 23,
        color: textColor,
        gap: 8,
      },
      paragraph: { marginTop: 0, marginBottom: 0 },
      heading1: { fontSize: 19, lineHeight: 25, fontWeight: '700' as const, letterSpacing: 0, marginTop: 4, marginBottom: 0 },
      heading2: { fontSize: 17.5, lineHeight: 24, fontWeight: '700' as const, letterSpacing: 0, marginTop: 4, marginBottom: 0 },
      heading3: { fontSize: 16, lineHeight: 22, fontWeight: '600' as const, letterSpacing: 0, marginTop: 2, marginBottom: 0 },
      heading4: { ...buzzTypography.author, marginTop: 2, marginBottom: 0 },
      heading5: { ...buzzTypography.author, marginTop: 2, marginBottom: 0 },
      heading6: { ...buzzTypography.author, marginTop: 2, marginBottom: 0 },
      strong: { fontWeight: '600' as const },
      code_inline: {
        color: textColor,
        backgroundColor: codeBg,
        borderRadius: 5,
        borderWidth: 0,
        padding: 0,
        fontFamily: MONO_FONT,
        fontSize: 13.5,
        lineHeight: 20,
      },
      fence: {
        color: textColor,
        backgroundColor: codeBg,
        padding: 10,
        borderRadius: buzzRadii.sm,
        borderWidth: 0,
        fontFamily: MONO_FONT,
        fontSize: 13,
        lineHeight: 19,
      },
      code_block: {
        color: textColor,
        backgroundColor: codeBg,
        padding: 10,
        borderRadius: buzzRadii.sm,
        borderWidth: 0,
        fontFamily: MONO_FONT,
        fontSize: 13,
        lineHeight: 19,
      },
      blockquote: {
        backgroundColor: 'transparent',
        borderLeftColor: mutedColor,
        borderLeftWidth: 2.5,
        borderRadius: 0,
        marginLeft: 0,
        paddingLeft: 12,
        paddingRight: 4,
        paddingVertical: 2,
        gap: 6,
      },
      bullet_list: { marginVertical: 0, gap: 4 },
      ordered_list: { marginVertical: 0, gap: 4 },
      list_item: { marginVertical: 0 },
      bullet_list_icon: { marginLeft: 2, marginRight: 8, fontSize: 15, lineHeight: 23, fontWeight: '700' as const },
      ordered_list_icon: { marginLeft: 2, marginRight: 7, fontSize: 14, lineHeight: 23, fontWeight: '600' as const, fontVariant: ['tabular-nums'] as ('tabular-nums')[] },
      link: { color: linkColor, textDecorationLine: 'underline' as const },
      hr: { backgroundColor: codeBorderColor, height: StyleSheet.hairlineWidth, marginVertical: 4 },
      table: {
        alignSelf: 'flex-start' as const,
        borderColor: codeBorderColor,
        borderRadius: buzzRadii.xs,
        borderWidth: StyleSheet.hairlineWidth,
        overflow: 'hidden' as const,
      },
      thead: {
        backgroundColor: codeBg,
      },
      tr: {
        flexDirection: 'row' as const,
        borderColor: codeBorderColor,
        borderBottomWidth: StyleSheet.hairlineWidth,
      },
      th: { flex: 0, width: 112, paddingHorizontal: 10, paddingVertical: 6 },
      td: { flex: 0, width: 112, paddingHorizontal: 10, paddingVertical: 6 },
    }),
    [codeBg, codeBorderColor, linkColor, mutedColor, textColor],
  );

  const handleLinkPress = useCallback((url: string) => {
    if (/^https?:\/\//i.test(url)) {
      void Linking.openURL(url).catch((error) =>
        handlersRef.current.toast(
          handlersRef.current.t('chat:message.openFailed', {
            defaultValue: 'Failed to open: {reason}',
            reason: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    }
    return false;
  }, []);

  return (
    <Markdown
      markdownit={messageMarkdownIt}
      rules={rules}
      style={mdStyle}
      onLinkPress={handleLinkPress}
    >
      {processed}
    </Markdown>
  );
});

const MessageContent = React.memo(function MessageContent(props: MessageContentProps) {
  if (isPlainTextMessage(props.content)) {
    return (
      <Text selectable style={[styles.plainText, { color: props.textColor }]}>
        {props.content}
      </Text>
    );
  }
  return <MarkdownMessageContent {...props} />;
});

export interface BuzzMessageBubbleProps {
  message: LocalMessage;
  onRetry?: (message: LocalMessage) => void;
  sender?: Participant;
  currentUserId: string;
  serverBaseUrl: string;
  windowWidth?: number;
  stackPrevious: boolean;
  stackNext: boolean;
  showDayDivider: boolean;
  showUnreadDivider?: boolean;
  inThread?: boolean;
  hideSender?: boolean;
  rootActions?: boolean;
  onLongPress: (message: ChatMessage) => void;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onOpenThread?: (message: ChatMessage) => void;
  onOpenImage?: (attachment: MessageAttachment) => void;
  onOpenVideo?: (attachment: MessageAttachment) => void;
  onOpenGallery?: (sources: ImageSourcePropType[], index: number) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onOpenTerminal?: (sessionId: string, senderId?: string) => void;
}

export const BuzzMessageBubble = React.memo(function BuzzMessageBubble({
  message,
  sender,
  onRetry,
  currentUserId,
  serverBaseUrl,
  windowWidth,
  stackPrevious,
  stackNext,
  showDayDivider,
  showUnreadDivider = false,
  inThread = false,
  hideSender = false,
  rootActions = false,
  onLongPress,
  onToggleReaction,
  onOpenThread,
  onOpenImage,
  onOpenVideo,
  onOpenGallery,
  onOpenChannel,
  onOpenAgentProfile,
  onOpenTerminal,
}: BuzzMessageBubbleProps) {
  const { t } = useTranslation();
  const { authToken } = useMediaCredentials();
  const storeApi = useBubaiStoreApi();
  const { colors, accent, mode } = useBuzzTheme();
  const toast = useToast();
  const width = useViewportWidth(windowWidth);
  const [revealStackedTime, setRevealStackedTime] = useState(false);
  const blockSwipeRef = useRef(false);
  const blockSwipeShared = useSharedValue(false);

  const isAgent = message.senderRole === 'agent';
  const isOwn = !isAgent && message.senderId === currentUserId;
  const senderName = sender?.name || message.senderId;
  const isRunning = message.card?.status === 'running';
  const edited = isMessageEdited(message);

  const bubbleBg = isOwn ? accent.fill : colors.receivedBubble;
  const bubbleFg = isOwn ? accent.foreground : colors.onSurface;
  const isDarkOnLightOwn =
    isOwn && (accent.foreground === '#000000' || accent.foreground === '#111113');
  const bubbleMuted = isOwn
    ? isDarkOnLightOwn
      ? 'rgba(17, 17, 19, 0.58)'
      : 'rgba(255, 255, 255, 0.68)'
    : colors.onSurfaceVariant;
  const codeBg = isOwn
    ? isDarkOnLightOwn
      ? 'rgba(17, 17, 19, 0.08)'
      : 'rgba(255, 255, 255, 0.14)'
    : colors.surfaceContainerHigh;
  const codeBorderColor = isOwn
    ? isDarkOnLightOwn
      ? 'rgba(17, 17, 19, 0.12)'
      : 'rgba(255, 255, 255, 0.18)'
    : colors.outline;
  const tokenPillBg = isOwn
    ? isDarkOnLightOwn
      ? 'rgba(17, 17, 19, 0.11)'
      : 'rgba(255, 255, 255, 0.22)'
    : colors.tertiaryContainer;
  const tokenPillFg = isOwn ? accent.foreground : colors.onTertiaryContainer;
  const filePillFg = isOwn ? accent.foreground : colors.tertiary;
  const linkColor = isOwn ? accent.foreground : colors.tertiary;

  const {
    imageAttachments,
    videoAttachments,
    audioAttachments,
    fileAttachments,
  } = useMemo(() => {
    const list = message.attachments;
    if (!list || list.length === 0) return EMPTY_GROUPED_ATTACHMENTS;
    const images: MessageAttachment[] = [];
    const videos: MessageAttachment[] = [];
    const audios: MessageAttachment[] = [];
    const files: MessageAttachment[] = [];
    for (const att of list) {
      if (att.mimeType.startsWith('image/')) images.push(att);
      else if (att.mimeType.startsWith('video/')) videos.push(att);
      else if (att.mimeType.startsWith('audio/')) audios.push(att);
      else files.push(att);
    }
    return {
      imageAttachments: images,
      videoAttachments: videos,
      audioAttachments: audios,
      fileAttachments: files,
    };
  }, [message.attachments]);

  const shouldRenderText =
    Boolean(message.content) &&
    !(isAgent && isRunning && message.card?.progress && message.card.progress.steps.length > 0);
  const contentSegments = useMemo(
    () => (shouldRenderText ? splitMessageSegments(message.content, message.attachments) : EMPTY_SEGMENTS),
    [message.attachments, message.content, shouldRenderText],
  );
  const { markdownSegments, inlineImageSegments } = useMemo(() => {
    if (contentSegments.length === 0) return EMPTY_GROUPED_SEGMENTS;
    const markdowns: MessageSegment[] = [];
    const images: MessageSegment[] = [];
    for (const seg of contentSegments) {
      if (seg.kind === 'markdown') markdowns.push(seg);
      else if (seg.kind === 'image' && seg.url) images.push(seg);
    }
    return { markdownSegments: markdowns, inlineImageSegments: images };
  }, [contentSegments]);

  const visibleImageAttachments = useMemo(() => {
    if (inlineImageSegments.length === 0 || imageAttachments.length === 0) {
      return imageAttachments;
    }
    const embeddedIds = new Set<string>();
    const embeddedUrls = new Set<string>();
    for (const seg of inlineImageSegments) {
      if (seg.attachmentId) embeddedIds.add(seg.attachmentId);
      if (seg.url) embeddedUrls.add(seg.url);
    }
    const filtered = imageAttachments.filter(
      (att) => !embeddedIds.has(att.id) && !embeddedUrls.has(att.url),
    );
    return filtered.length === imageAttachments.length ? imageAttachments : filtered;
  }, [imageAttachments, inlineImageSegments]);

  const hasBubbleContent =
    Boolean(isAgent && message.card) ||
    markdownSegments.length > 0 ||
    audioAttachments.length > 0 ||
    Boolean(message.botmuxSessionId && onOpenTerminal);

  const standaloneAttachment =
    !hasBubbleContent &&
    Boolean(
      fileAttachments.length ||
        visibleImageAttachments.length ||
        videoAttachments.length ||
        inlineImageSegments.length,
    );

  const showActions = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (!message.delivery) onLongPress(message);
  }, [message, onLongPress]);

  const handleTableTouchChange = useCallback((active: boolean) => {
    blockSwipeRef.current = active;
    blockSwipeShared.value = active;
  }, [blockSwipeShared]);

  const inlineImageSources = useMemo<ResolvedMediaSource[]>(
    () =>
      inlineImageSegments.map((seg) =>
        attachmentSource(serverBaseUrl, seg.url!, authToken),
      ),
    [authToken, inlineImageSegments, serverBaseUrl],
  );
  const imageAttachmentSources = useMemo<ResolvedMediaSource[]>(
    () =>
      visibleImageAttachments.map((att) =>
        attachmentSource(serverBaseUrl, att.url, authToken),
      ),
    [authToken, serverBaseUrl, visibleImageAttachments],
  );
  const gallerySources = useMemo<ImageSourcePropType[]>(
    () => [...inlineImageSources, ...imageAttachmentSources],
    [imageAttachmentSources, inlineImageSources],
  );

  const openGalleryAt = (index: number, fallbackAttachment?: MessageAttachment) => {
    if (onOpenGallery && gallerySources.length > 0) {
      onOpenGallery(gallerySources, index);
      return;
    }
    if (fallbackAttachment) {
      if (onOpenImage) {
        onOpenImage(fallbackAttachment);
      } else {
        void openAttachment(serverBaseUrl, fallbackAttachment, authToken).catch((error) =>
          toast(
            t('chat:message.openFailed', {
              defaultValue: 'Failed to open: {reason}',
              reason: error instanceof Error ? error.message : String(error),
            }),
          ),
        );
      }
    }
  };

  const isTimestampHiddenByStack = isOwn ? stackNext : stackPrevious;
  const hasVisibleProgressCard = Boolean(
    isAgent &&
      message.card &&
      (message.card.status === 'running' ||
        message.card.status === 'failed' ||
        message.card.status === 'interrupted' ||
        message.card.status === 'timeout' ||
        message.card.status === 'dispatch_failed' ||
        hasStructuredProgress(message.card.progress)),
  );
  const columnMaxWidth = isOwn
    ? width * buzzMessageLayout.ownWidthFraction
    : width * buzzMessageLayout.widthFraction;

  const bubbleA11yLabel = useMemo(() => {
    const timeText = formatTime(message.createdAt);
    const preview = stripMarkdownPreview(message.content).slice(0, 140);
    const parts = [senderName, timeText];
    if (edited) parts.push(t('chat:message.editedShort', 'Edited'));
    if (preview) parts.push(preview);
    else if (message.card?.title) parts.push(message.card.title);
    else if (audioAttachments.length > 0) parts.push(t('chat:voice.label', 'Voice message'));
    return parts.join(', ');
  }, [audioAttachments.length, edited, message.card?.title, message.content, message.createdAt, senderName, t]);

  const bubbleA11yActions = useMemo(
    () =>
      message.delivery
        ? undefined
        : [{ name: 'longpress', label: t('chat:message.actionsAria', 'Message actions') }],
    [message.delivery, t],
  );

  const handleBubbleA11yAction = useCallback(
    (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === 'longpress') {
        showActions();
      }
    },
    [showActions],
  );

  const videoStageBg = mode === 'dark' ? colors.surfaceContainerLowest : colors.inverseSurface;
  const videoSpotlightOuterBg =
    mode === 'dark' ? 'rgba(244, 244, 246, 0.10)' : 'rgba(250, 250, 251, 0.14)';
  const videoSpotlightOuterBorder =
    mode === 'dark' ? 'rgba(244, 244, 246, 0.20)' : 'rgba(250, 250, 251, 0.24)';
  const videoSpotlightMidBg =
    mode === 'dark' ? 'rgba(244, 244, 246, 0.16)' : 'rgba(250, 250, 251, 0.22)';
  const videoSpotlightCoreBg = mode === 'dark' ? colors.primary : colors.onInverseSurface;
  const videoSpotlightIconColor = mode === 'dark' ? colors.onPrimary : colors.inverseSurface;
  const videoBadgeFg = mode === 'dark' ? colors.onSurface : colors.onInverseSurface;

  return (
    <SwipeReply
      blockSwipeRef={blockSwipeRef}
      blockSwipeShared={blockSwipeShared}
      onReply={onOpenThread && !message.delivery ? () => onOpenThread(message) : undefined}
    >
      <View style={styles.wrapper}>
        {showDayDivider && (
          <View style={styles.dayDivider}>
            <View style={[styles.rule, { backgroundColor: colors.outlineVariant }]} />
            <View
              accessible={false}
              importantForAccessibility="no-hide-descendants"
              style={[
                styles.calendar,
                {
                  backgroundColor: colors.surfaceContainerLowest,
                  borderColor: colors.outline,
                },
              ]}
            >
              <View style={[styles.calendarTop, { backgroundColor: colors.error }]} />
              <Text style={[styles.calendarNumber, { color: colors.onSurface }]}>
                {new Date(message.createdAt).getDate()}
              </Text>
            </View>
            <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
              {formatDayLabel(message.createdAt)}
            </Text>
            <View style={[styles.rule, { backgroundColor: colors.outlineVariant }]} />
          </View>
        )}

        {showUnreadDivider && (
          <View testID="unread-divider" style={styles.unreadDivider}>
            <View style={[styles.unreadRule, { backgroundColor: colors.error }]} />
            <Text style={[buzzTypography.micro, { color: colors.error, fontWeight: '600' }]}>
              {t('chat:message.newMessages')}
            </Text>
            <View style={[styles.unreadRule, { backgroundColor: colors.error }]} />
          </View>
        )}

        <View
          style={[
            styles.row,
            isOwn ? styles.rowOwn : styles.rowOther,
            { marginTop: stackPrevious ? 4 : 16 },
          ]}
        >
          <View
            style={[
              styles.column,
              {
                maxWidth: columnMaxWidth,
                width: hasVisibleProgressCard ? columnMaxWidth : undefined,
              },
              isOwn && styles.columnOwn,
            ]}
          >
            {/* Stacked Author Header (avatar + name + role + time on one compact line above content) */}
            {!stackPrevious && !isOwn && (
              <View style={styles.byline}>
                {!hideSender &&
                  (isAgent && onOpenAgentProfile ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('agents:profile.viewDetails', {
                        defaultValue: 'View {name} details',
                        name: senderName,
                      })}
                      hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
                      onPress={() => onOpenAgentProfile(message.senderId)}
                      style={styles.authorRow}
                    >
                      <BuzzAvatar
                        name={senderName}
                        uri={sender?.avatarUrl}
                        size={buzzMessageLayout.avatar}
                        isAgent={isAgent}
                        status={isAgent ? sender?.status : undefined}
                      />
                      <Text
                        numberOfLines={1}
                        style={[styles.authorName, { color: colors.onSurface }]}
                      >
                        {senderName}
                      </Text>
                      {sender?.cliId && (
                        <Text
                          numberOfLines={1}
                          style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}
                        >
                          · {sender.cliId}
                        </Text>
                      )}
                    </Pressable>
                  ) : (
                    <View style={styles.authorRow}>
                      <BuzzAvatar
                        name={senderName}
                        uri={sender?.avatarUrl}
                        size={buzzMessageLayout.avatar}
                        isAgent={isAgent}
                        status={isAgent ? sender?.status : undefined}
                      />
                      <Text
                        numberOfLines={1}
                        style={[styles.authorName, { color: colors.onSurface }]}
                      >
                        {senderName}
                      </Text>
                      {isAgent && sender?.cliId && (
                        <Text
                          numberOfLines={1}
                          style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}
                        >
                          · {sender.cliId}
                        </Text>
                      )}
                    </View>
                  ))}
                <Text
                  accessibilityLabel={hideSender ? `${senderName}, ${formatTime(message.createdAt)}` : undefined}
                  style={[styles.bylineTime, { color: colors.onSurfaceVariant }]}
                >
                  {formatTime(message.createdAt)}
                </Text>
              </View>
            )}

            {message.pinned && (
              <View style={styles.pinnedRow}>
                <Ionicons name="pin" size={11} color={colors.warning} />
                <Text style={[buzzTypography.micro, { color: colors.warning }]}>
                  {t('chat:message.pinned')}
                </Text>
              </View>
            )}

            {/* Ordered Message Body: preserves exact order of text bubbles and inline images */}
            {(() => {
              const hasExtras =
                Boolean(isAgent && message.card) ||
                audioAttachments.length > 0 ||
                Boolean(message.botmuxSessionId && onOpenTerminal);
              const renderBubbleWrapper = (key: string, inner: React.ReactNode) => (
                <Pressable
                  key={key}
                  accessibilityLabel={bubbleA11yLabel}
                  accessibilityHint={
                    message.delivery
                      ? undefined
                      : t('chat:message.actionsHint', 'Long press for message actions')
                  }
                  accessibilityActions={bubbleA11yActions}
                  onAccessibilityAction={handleBubbleA11yAction}
                  onPress={isTimestampHiddenByStack ? () => setRevealStackedTime((v) => !v) : undefined}
                  onLongPress={showActions}
                  delayLongPress={260}
                  style={({ pressed }) => [
                    styles.bubble,
                    {
                      backgroundColor: bubbleBg,
                      borderRadius: isOwn ? buzzRadii.card : 16,
                      borderTopLeftRadius: !isOwn && !stackPrevious ? 6 : isOwn ? buzzRadii.card : 16,
                      borderBottomRightRadius: isOwn && !stackNext ? 6 : isOwn ? buzzRadii.card : 16,
                      borderWidth: isOwn ? 0 : StyleSheet.hairlineWidth,
                      borderColor: isOwn ? 'transparent' : colors.outlineVariant,
                      opacity: pressed ? 0.88 : 1,
                    },
                  ]}
                >
                  {inner}
                </Pressable>
              );

              if (contentSegments.length === 0) {
                if (standaloneAttachment || !hasExtras) return null;
                return renderBubbleWrapper(
                  'extras-only',
                  <>
                    {isAgent && message.card ? (
                      <AgentProgressCard
                        card={message.card}
                        textColor={bubbleFg}
                        hasContent={Boolean(message.content?.trim())}
                      />
                    ) : null}
                    {audioAttachments.map((attachment) => (
                      <VoiceMessage
                        key={attachment.id}
                        attachmentId={attachment.id}
                        name={attachment.name}
                        url={attachment.url}
                        durationMs={attachment.durationMs}
                        server={serverBaseUrl}
                        token={authToken}
                        color={bubbleFg}
                      />
                    ))}
                    {message.botmuxSessionId && onOpenTerminal && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${t('chat:message.openTerminal', 'Open terminal')} · ${message.botmuxSessionId.slice(0, 8)}`}
                        hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                        onPress={() => onOpenTerminal(message.botmuxSessionId!, message.senderId)}
                        style={[
                          styles.terminalChip,
                          {
                            backgroundColor: codeBg,
                          },
                        ]}
                      >
                        <Ionicons name="terminal-outline" size={13} color={bubbleFg} />
                        <Text style={[buzzTypography.micro, { color: bubbleFg }]}>
                          Terminal · {message.botmuxSessionId.slice(0, 8)}
                        </Text>
                      </Pressable>
                    )}
                  </>,
                );
              }

              const firstMarkdownIdx = contentSegments.findIndex((s) => s.kind === 'markdown');
              const lastMarkdownIdx =
                contentSegments.length -
                1 -
                [...contentSegments].reverse().findIndex((s) => s.kind === 'markdown');
              let inlineImgCursor = 0;

              return (
                <>
                  {firstMarkdownIdx === -1 && isAgent && message.card
                    ? renderBubbleWrapper(
                        'card-head',
                        <AgentProgressCard
                          card={message.card}
                          textColor={bubbleFg}
                          hasContent={Boolean(message.content?.trim())}
                        />,
                      )
                    : null}
                  {contentSegments.map((seg, idx) => {
                    if (seg.kind === 'image' && seg.url) {
                      const imgGalleryIdx = inlineImgCursor++;
                      return (
                        <Pressable
                          key={`inline-img-${idx}`}
                          accessibilityRole="button"
                          accessibilityLabel={seg.alt || t('chat:message.image', 'Image')}
                          onLongPress={showActions}
                          delayLongPress={260}
                          onPress={() => openGalleryAt(imgGalleryIdx)}
                          style={[styles.imageWrap, { borderColor: colors.outline }]}
                        >
                          <MessageThumbImage
                            source={inlineImageSources[imgGalleryIdx] ?? { uri: seg.url }}
                            width={204}
                            height={156}
                            placeholderBg={colors.surfaceContainerHigh}
                            iconColor={colors.onSurfaceVariant}
                          />
                        </Pressable>
                      );
                    }
                    const isFirstMd = idx === firstMarkdownIdx;
                    const isLastMd = idx === lastMarkdownIdx;
                    return renderBubbleWrapper(
                      `md-${idx}`,
                      <>
                        {isFirstMd && isAgent && message.card ? (
                          <AgentProgressCard
                            card={message.card}
                            textColor={bubbleFg}
                            hasContent={Boolean(message.content?.trim())}
                          />
                        ) : null}
                        <MessageContent
                          content={seg.text}
                          textColor={bubbleFg}
                          mutedColor={bubbleMuted}
                          codeBg={codeBg}
                          codeBorderColor={codeBorderColor}
                          tokenPillBg={tokenPillBg}
                          tokenPillFg={tokenPillFg}
                          filePillFg={filePillFg}
                          linkColor={linkColor}
                          onOpenChannel={onOpenChannel}
                          onOpenAgentProfile={onOpenAgentProfile}
                          onLongPress={showActions}
                          onTableTouchChange={handleTableTouchChange}
                        />
                        {isLastMd && isAgent && message.card?.status !== 'running' ? (
                          <>
                            <MessageDeliverablesBar content={message.content} />
                            <TurnUsageChip usage={message.card?.usage} />
                          </>
                        ) : null}
                        {isLastMd &&
                          audioAttachments.map((attachment) => (
                            <VoiceMessage
                              key={attachment.id}
                              attachmentId={attachment.id}
                              name={attachment.name}
                              url={attachment.url}
                              durationMs={attachment.durationMs}
                              server={serverBaseUrl}
                              token={authToken}
                              color={bubbleFg}
                            />
                          ))}
                        {isLastMd && message.botmuxSessionId && onOpenTerminal && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`${t('chat:message.openTerminal', 'Open terminal')} · ${message.botmuxSessionId.slice(0, 8)}`}
                            hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                            onPress={() => onOpenTerminal(message.botmuxSessionId!, message.senderId)}
                            style={[
                              styles.terminalChip,
                              {
                                backgroundColor: codeBg,
                              },
                            ]}
                          >
                            <Ionicons name="terminal-outline" size={13} color={bubbleFg} />
                            <Text style={[buzzTypography.micro, { color: bubbleFg }]}>
                              Terminal · {message.botmuxSessionId.slice(0, 8)}
                            </Text>
                          </Pressable>
                        )}
                      </>,
                    );
                  })}
                  {firstMarkdownIdx === -1 &&
                  (audioAttachments.length > 0 || Boolean(message.botmuxSessionId && onOpenTerminal))
                    ? renderBubbleWrapper(
                        'extras-tail',
                        <>
                          {audioAttachments.map((attachment) => (
                            <VoiceMessage
                              key={attachment.id}
                              attachmentId={attachment.id}
                              name={attachment.name}
                              url={attachment.url}
                              durationMs={attachment.durationMs}
                              server={serverBaseUrl}
                              token={authToken}
                              color={bubbleFg}
                            />
                          ))}
                          {message.botmuxSessionId && onOpenTerminal && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`${t('chat:message.openTerminal', 'Open terminal')} · ${message.botmuxSessionId.slice(0, 8)}`}
                              hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                              onPress={() => onOpenTerminal(message.botmuxSessionId!, message.senderId)}
                              style={[
                                styles.terminalChip,
                                {
                                  backgroundColor: codeBg,
                                },
                              ]}
                            >
                              <Ionicons name="terminal-outline" size={13} color={bubbleFg} />
                              <Text style={[buzzTypography.micro, { color: bubbleFg }]}>
                                Terminal · {message.botmuxSessionId.slice(0, 8)}
                              </Text>
                            </Pressable>
                          )}
                        </>,
                      )
                    : null}
                </>
              );
            })()}

            {message.delivery && (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ disabled: message.delivery !== 'failed' }}
                disabled={message.delivery !== 'failed'}
                hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                onPress={() => onRetry?.(message)}
              >
                <Text
                  accessibilityLiveRegion="polite"
                  style={{
                    color: message.delivery === 'failed' ? colors.error : colors.onSurfaceVariant,
                    fontSize: 13,
                  }}
                >
                  {message.delivery === 'failed'
                    ? t('chat:message.deliveryFailed', 'Failed to send · Tap to retry')
                    : message.delivery === 'queued'
                      ? t('chat:message.deliveryQueued', 'Waiting for network · Will send automatically')
                      : message.delivery === 'confirming'
                        ? t('chat:message.deliveryConfirming', 'Waiting for server confirmation...')
                        : t('chat:message.deliverySending', 'Sending...')}
                </Text>
              </Pressable>
            )}

            {message.delivery &&
              message.stagedAttachments?.map((file) => {
                const iconName = file.mimeType.startsWith('video/')
                  ? 'videocam-outline'
                  : file.mimeType.startsWith('image/')
                    ? 'image-outline'
                    : 'attach';
                return (
                  <View key={file.id} style={[styles.fileChip, { borderColor: colors.outline }]}>
                    <Ionicons name={iconName} size={14} color={colors.onSurfaceVariant} />
                    <Text style={[buzzTypography.caption, { color: colors.onSurface }]} numberOfLines={1}>
                      {file.name}
                    </Text>
                  </View>
                );
              })}

            {rootActions && !message.delivery && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('chat:message.addReaction', 'Add reaction to message')}
                hitSlop={{ top: 9, bottom: 9, left: 4, right: 4 }}
                onPress={() => onLongPress(message)}
                style={[styles.rootAction, { backgroundColor: colors.surfaceContainerHigh }]}
              >
                <Ionicons name="happy-outline" size={17} color={colors.onSurfaceVariant} />
              </Pressable>
            )}

            {/* Image Attachments */}
            {visibleImageAttachments.length === 1 && (() => {
              const att = visibleImageAttachments[0];
              const thumbSize = resolveSingleImageThumbSize(
                att.width,
                att.height,
                Math.min(224, columnMaxWidth),
              );
              return (
                <View style={styles.imageSingleWrap}>
                  <Pressable
                    key={att.id}
                    accessibilityRole="button"
                    accessibilityLabel={att.name || t('chat:message.image', 'Image')}
                    onLongPress={standaloneAttachment ? showActions : undefined}
                    delayLongPress={260}
                    onPress={() => openGalleryAt(inlineImageSegments.length, att)}
                    style={[styles.imageWrap, { borderColor: colors.outline }]}
                  >
                    <MessageThumbImage
                      source={imageAttachmentSources[0]}
                      width={thumbSize.width}
                      height={thumbSize.height}
                      placeholderBg={colors.surfaceContainerHigh}
                      iconColor={colors.onSurfaceVariant}
                    />
                  </Pressable>
                </View>
              );
            })()}
            {visibleImageAttachments.length >= 2 && (
              <GestureScrollView
                horizontal
                nestedScrollEnabled
                showsHorizontalScrollIndicator={false}
                disallowInterruption
                accessibilityLabel={t('chat:attachment.imageCount', {
                  defaultValue: '{count, plural, one {# image} other {# images}}',
                  count: visibleImageAttachments.length,
                })}
                onTouchStart={() => handleTableTouchChange(true)}
                onScrollBeginDrag={() => handleTableTouchChange(true)}
                onScrollEndDrag={() => handleTableTouchChange(false)}
                onMomentumScrollEnd={() => handleTableTouchChange(false)}
                onTouchEnd={() => handleTableTouchChange(false)}
                onTouchCancel={() => handleTableTouchChange(false)}
                style={[styles.imageFilmstrip, { maxWidth: columnMaxWidth }]}
                contentContainerStyle={styles.imageFilmstripContent}
              >
                {visibleImageAttachments.map((att, idx) => {
                  const thumbSize = resolveFilmstripThumbSize(att.width, att.height);
                  return (
                    <Pressable
                      key={att.id}
                      accessibilityRole="button"
                      accessibilityLabel={att.name || t('chat:message.image', 'Image')}
                      onLongPress={standaloneAttachment ? showActions : undefined}
                      delayLongPress={260}
                      onPress={() => openGalleryAt(inlineImageSegments.length + idx, att)}
                      style={[styles.imageFilmstripTile, { borderColor: colors.outline }]}
                    >
                      <MessageThumbImage
                        source={imageAttachmentSources[idx]}
                        width={thumbSize.width}
                        height={thumbSize.height}
                        placeholderBg={colors.surfaceContainerHigh}
                        iconColor={colors.onSurfaceVariant}
                        contentPosition="top"
                      />
                    </Pressable>
                  );
                })}
              </GestureScrollView>
            )}

            {/* Video Attachments (HeroVideoDialog-inspired Obsidian 16:9 card) */}
            {videoAttachments.map((att) => {
              const durationLabel =
                typeof att.durationMs === 'number' && att.durationMs > 0
                  ? formatMediaDuration(att.durationMs / 1000)
                  : null;
              const formatBadge = resolveVideoFormatBadge(att);
              return (
                <Pressable
                  key={att.id}
                  testID={`video-card-${att.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t('chat:message.playVideo', {
                    defaultValue: 'Play video {name}',
                    name: att.name,
                  })}
                  onLongPress={standaloneAttachment ? showActions : undefined}
                  delayLongPress={260}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    if (onOpenVideo) {
                      onOpenVideo(att);
                      return;
                    }
                    void openAttachment(serverBaseUrl, att, authToken).catch((error) =>
                      toast(
                        t('chat:message.openFailed', {
                          defaultValue: 'Failed to open: {reason}',
                          reason: error instanceof Error ? error.message : String(error),
                        }),
                      ),
                    );
                  }}
                  style={({ pressed }) => [
                    styles.videoCard,
                    {
                      width: Math.min(256, columnMaxWidth),
                      backgroundColor: colors.surfaceContainerLow,
                      borderColor: colors.outline,
                      opacity: pressed ? 0.92 : 1,
                      transform: [{ scale: pressed ? 0.98 : 1 }],
                    },
                  ]}
                >
                  <View style={[styles.videoStage, { backgroundColor: videoStageBg }]}>
                    <View
                      style={[
                        styles.videoSpotlightOuter,
                        {
                          backgroundColor: videoSpotlightOuterBg,
                          borderColor: videoSpotlightOuterBorder,
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.videoSpotlightMid,
                          { backgroundColor: videoSpotlightMidBg },
                        ]}
                      >
                        <View
                          style={[
                            styles.videoSpotlightCore,
                            { backgroundColor: videoSpotlightCoreBg },
                          ]}
                        >
                          <Ionicons
                            name="play"
                            size={19}
                            color={videoSpotlightIconColor}
                            style={styles.videoPlayIcon}
                          />
                        </View>
                      </View>
                    </View>
                    <View style={[styles.videoOverlayBadge, { backgroundColor: colors.scrim }]}>
                      <Text style={[buzzTypography.micro, styles.videoBadgeText, { color: videoBadgeFg }]}>
                        {durationLabel ?? formatBadge}
                      </Text>
                    </View>
                  </View>
                  <View style={styles.videoFooter}>
                    <Ionicons name="videocam-outline" size={14} color={colors.onSurfaceVariant} />
                    <Text
                      style={[buzzTypography.caption, { color: colors.onSurface, flex: 1 }]}
                      numberOfLines={1}
                    >
                      {att.name}
                    </Text>
                    {durationLabel && (
                      <Text
                        style={[
                          buzzTypography.micro,
                          styles.videoBadgeText,
                          { color: colors.onSurfaceVariant },
                        ]}
                      >
                        {formatBadge}
                      </Text>
                    )}
                  </View>
                </Pressable>
              );
            })}

            {/* File Attachments */}
            {fileAttachments.map((att) => (
              <Pressable
                onPress={() =>
                  void openAttachment(serverBaseUrl, att, authToken).catch((error) =>
                    toast(
                      t('chat:message.openFailed', {
                        defaultValue: 'Failed to open: {reason}',
                        reason: error instanceof Error ? error.message : String(error),
                      }),
                    ),
                  )
                }
                key={att.id}
                accessibilityRole="button"
                accessibilityLabel={att.name}
                hitSlop={FILE_CHIP_HIT_SLOP}
                onLongPress={standaloneAttachment ? showActions : undefined}
                delayLongPress={260}
                style={[
                  styles.fileChip,
                  { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outline },
                ]}
              >
                <Ionicons name="document-outline" size={14} color={colors.onSurfaceVariant} />
                <Text
                  style={[buzzTypography.caption, { color: colors.onSurface, flexShrink: 1 }]}
                  numberOfLines={1}
                >
                  {att.name}
                </Text>
              </Pressable>
            ))}

            {/* Own message timestamp + edited marker */}
            {isOwn && (!stackNext || revealStackedTime || edited) && !message.delivery && (
              <Text
                accessibilityLabel={
                  edited
                    ? t('chat:message.sentEditedAt', {
                        defaultValue: 'Sent at {time}, edited',
                        time: formatTime(message.createdAt),
                      })
                    : t('chat:message.sentAt', {
                        defaultValue: 'Sent at {time}',
                        time: formatTime(message.createdAt),
                      })
                }
                style={[styles.ownTime, { color: colors.onSurfaceVariant }]}
              >
                {formatTime(message.createdAt)}
                {edited ? ` · ${t('chat:message.editedShort', 'Edited')}` : ''} ✓
              </Text>
            )}

            {/* Received message edited marker or revealed stacked timestamp */}
            {!isOwn && (edited || (stackPrevious && revealStackedTime)) && !message.delivery && (
              <Text style={[styles.otherMeta, { color: colors.onSurfaceVariant }]}>
                {stackPrevious && revealStackedTime ? formatTime(message.createdAt) : ''}
                {stackPrevious && revealStackedTime && edited ? ' · ' : ''}
                {edited ? t('chat:message.editedShort', 'Edited') : ''}
              </Text>
            )}

            {/* Reactions */}
            {message.reactions && message.reactions.length > 0 && (
              <View style={[styles.reactionsRow, isOwn && styles.reactionsOwn]}>
                {message.reactions.map((rx) => {
                  const mine = rx.userIds.includes(currentUserId);
                  return (
                    <Pressable
                      key={rx.emoji}
                      onPress={() => {
                        void Haptics.selectionAsync();
                        onToggleReaction(message.id, rx.emoji);
                      }}
                      hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                      accessibilityRole="button"
                      accessibilityLabel={t('common:a11y.reactionPill', {
                        defaultValue: '{emoji}, {count}',
                        emoji: rx.emoji,
                        count: rx.userIds.length,
                      })}
                      accessibilityState={{ selected: mine }}
                      style={[
                        styles.reactionPill,
                        {
                          backgroundColor: mine ? `${accent.fill}28` : colors.surfaceContainerLow,
                          borderColor: mine ? accent.fill : colors.outline,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 13 }}>{rx.emoji}</Text>
                      <Text style={[buzzTypography.micro, { color: colors.onSurface }]}>
                        {rx.userIds.length}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            {/* Thread Reply Summary */}
            {!inThread && (message.replyCount ?? 0) > 0 && onOpenThread && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={[
                  t('chat:message.threadReplies', { count: message.replyCount ?? 0 }),
                  ...(message.replyPreviews ?? []).map(
                    (reply) =>
                      reply.content ||
                      reply.card?.title ||
                      t('chat:message.attachment', 'Attachment'),
                  ),
                ].join(', ')}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                onPress={() => onOpenThread(message)}
                style={[styles.threadPill, { alignSelf: isOwn ? 'flex-end' : 'flex-start' }]}
              >
                {(() => {
                  const participantMap = storeApi.getSnapshot().participantMap;
                  return Array.from(new Set(message.replyPreviews?.map((reply) => reply.senderId)))
                    .slice(0, 3)
                    .map((id) => {
                      const person = participantMap.get(id);
                      return (
                        <View key={id} accessible={false} importantForAccessibility="no-hide-descendants">
                          <BuzzAvatar
                            size={18}
                            name={person?.name || id}
                            uri={person?.avatarUrl}
                            isAgent={person?.role === 'agent'}
                          />
                        </View>
                      );
                    });
                })()}
                <Text
                  numberOfLines={2}
                  style={[buzzTypography.caption, { flexShrink: 1, color: colors.onSurfaceVariant }]}
                >
                  {t('chat:message.threadReplies', { count: message.replyCount ?? 0 })}
                  {message.unreadReplyCount
                    ? ` · ${t('chat:message.unreadShort', {
                        defaultValue: '{count} unread',
                        count: message.unreadReplyCount,
                      })}`
                    : ''}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </SwipeReply>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    paddingHorizontal: 14,
  },
  plainText: {
    ...buzzTypography.message,
    fontSize: 15.5,
    lineHeight: 23,
  },
  dayDivider: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 18 },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  unreadDivider: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 12 },
  unreadRule: { flex: 1, height: 1, opacity: 0.65 },
  calendar: {
    width: 22,
    height: 22,
    borderRadius: 5,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignItems: 'center',
  },
  calendarTop: { height: 5, alignSelf: 'stretch' },
  calendarNumber: {
    fontWeight: '700',
    fontSize: 11,
    lineHeight: 15,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
  rootAction: { alignSelf: 'flex-start', borderRadius: 18, paddingHorizontal: 10, paddingVertical: 5 },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  rowOwn: {
    justifyContent: 'flex-end',
  },
  rowOther: {
    justifyContent: 'flex-start',
  },
  column: {
    gap: 5,
    flexShrink: 1,
  },
  columnOwn: {
    alignItems: 'flex-end',
  },
  byline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 2,
    marginBottom: 1,
  },
  authorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzMessageLayout.avatarGap,
    flexShrink: 1,
  },
  authorName: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '600',
    letterSpacing: 0,
    flexShrink: 1,
  },
  bylineTime: {
    ...buzzTypography.micro,
    opacity: 0.72,
  },
  pinnedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 2,
  },
  bubble: {
    paddingHorizontal: buzzMessageLayout.insetX,
    paddingVertical: buzzMessageLayout.insetY,
    gap: 8,
  },
  codeBlockContainer: {
    borderRadius: buzzRadii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    alignSelf: 'stretch',
  },
  codeBlockHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeBlockLang: {
    fontFamily: MONO_FONT,
    fontSize: 11,
    lineHeight: 14,
    fontWeight: '600',
    textTransform: 'lowercase',
  },
  codeBlockCopyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  codeBlockCopyLabel: {
    fontSize: 11.5,
    lineHeight: 14,
    fontWeight: '500',
  },
  codeBlockScrollContent: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  codeBlockText: {
    fontFamily: MONO_FONT,
    fontSize: 12.5,
    lineHeight: 19,
  },
  fileLinkPill: {
    fontFamily: MONO_FONT,
    fontSize: 13.5,
    fontWeight: '500',
    textDecorationLine: 'underline',
  },
  tableScroll: {
    marginVertical: 2,
    maxWidth: '100%',
  },
  tableScrollContent: {
    flexGrow: 0,
  },
  tokenPillText: {
    fontWeight: '600',
    borderRadius: 6,
    overflow: 'hidden',
  },
  terminalChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: buzzRadii.xs,
    marginTop: 2,
  },
  ownTime: {
    ...buzzTypography.timestamp,
    opacity: 0.65,
    alignSelf: 'flex-end',
  },
  otherMeta: {
    ...buzzTypography.timestamp,
    opacity: 0.65,
    paddingLeft: 4,
  },
  imageSingleWrap: {
    marginTop: 2,
  },
  imageFilmstrip: {
    marginTop: 2,
    maxWidth: '100%',
  },
  imageFilmstripContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  imageFilmstripTile: {
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  imageWrap: {
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  videoCard: {
    borderRadius: 16,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 2,
  },
  videoStage: {
    width: '100%',
    aspectRatio: 16 / 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoSpotlightOuter: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoSpotlightMid: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoSpotlightCore: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoPlayIcon: {
    marginLeft: 2,
  },
  videoOverlayBadge: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    paddingHorizontal: 7,
    paddingVertical: 2.5,
    borderRadius: buzzRadii.xs,
  },
  videoBadgeText: {
    fontVariant: ['tabular-nums'],
  },
  videoFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fileChip: {
    minHeight: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reactionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  reactionsOwn: {
    justifyContent: 'flex-end',
  },
  reactionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: buzzRadii.pill,
    borderWidth: 1,
  },
  threadPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    paddingVertical: 5,
    marginTop: 4,
  },
});
