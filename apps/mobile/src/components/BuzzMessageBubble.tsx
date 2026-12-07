import type { LocalMessage } from '../store/localTimeline';
import { VoiceMessage, formatMediaDuration } from './VoiceMessage';
import { SwipeReply } from './SwipeReply';
import { attachmentSource, openAttachment } from '../services/attachments';
import {
  isMessageEdited,
  parseFileLink,
  preprocessInlineTokens,
  splitMessageSegments,
} from '../services/messageContent';
import { useBubai } from '../store/BubaiProvider';
import type { Channel, ChatMessage, MessageAttachment, Participant } from '@buzz-botmux/chat-client';
import { buzzMessageLayout, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useMemo, useRef, useState } from 'react';
import {
  useWindowDimensions,
  Linking,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
} from 'react-native';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { AgentProgressCard } from './AgentProgressCard';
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
  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';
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

function MessageThumbImage({
  source,
  width,
  height,
  placeholderBg,
  iconColor,
}: {
  source: ImageSourcePropType;
  width: number;
  height: number;
  placeholderBg: string;
  iconColor: string;
}) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  return (
    <View style={{ width, height, backgroundColor: placeholderBg, alignItems: 'center', justifyContent: 'center' }}>
      {status !== 'error' && (
        <Image
          source={source}
          style={[StyleSheet.absoluteFill, { width, height }]}
          resizeMode="cover"
          onLoadEnd={() => setStatus((prev) => (prev === 'error' ? 'error' : 'loaded'))}
          onError={() => setStatus('error')}
        />
      )}
      {status === 'loading' && (
        <Ionicons name="image-outline" size={22} color={iconColor} style={{ opacity: 0.45 }} />
      )}
      {status === 'error' && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <Ionicons name="alert-circle-outline" size={20} color={iconColor} />
          <Text style={[buzzTypography.micro, { color: iconColor }]}>图片加载失败</Text>
        </View>
      )}
    </View>
  );
}

function MessageContent({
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
}: {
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
}) {
  const { participants, channels } = useBubai();
  const toast = useToast();
  const copyFeedback = useCopyFeedback();
  const processed = useMemo(
    () => preprocessInlineTokens(content, { participants, channels }),
    [content, participants, channels],
  );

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
                accessibilityLabel="复制代码块"
                hitSlop={8}
                onPress={() => copyFeedback(raw, '已复制代码')}
                style={styles.codeBlockCopyBtn}
              >
                <Ionicons name="copy-outline" size={13} color={mutedColor} />
                <Text style={[styles.codeBlockCopyLabel, { color: mutedColor }]}>复制</Text>
              </Pressable>
            </View>
            <GestureScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              disallowInterruption
              onTouchStart={() => onTableTouchChange?.(true)}
              onTouchEnd={() => onTableTouchChange?.(false)}
              onTouchCancel={() => onTableTouchChange?.(false)}
              onScrollBeginDrag={() => onTableTouchChange?.(true)}
              onScrollEndDrag={() => onTableTouchChange?.(false)}
              onMomentumScrollEnd={() => onTableTouchChange?.(false)}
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
              onTouchStart={() => onTableTouchChange?.(true)}
              onTouchEnd={() => onTableTouchChange?.(false)}
              onTouchCancel={() => onTableTouchChange?.(false)}
              onScrollBeginDrag={() => onTableTouchChange?.(true)}
              onScrollEndDrag={() => onTableTouchChange?.(false)}
              onMomentumScrollEnd={() => onTableTouchChange?.(false)}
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
          onTouchStart={() => onTableTouchChange?.(true)}
          onTouchEnd={() => onTableTouchChange?.(false)}
          onTouchCancel={() => onTableTouchChange?.(false)}
          onScrollBeginDrag={() => onTableTouchChange?.(true)}
          onScrollEndDrag={() => onTableTouchChange?.(false)}
          onMomentumScrollEnd={() => onTableTouchChange?.(false)}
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
              testID={`mention-pill-${targetId}`}
              onLongPress={onLongPress}
              onPress={() => {
                if (isAgentTarget && onOpenAgentProfile) {
                  void Haptics.selectionAsync().catch(() => {});
                  onOpenAgentProfile(targetId);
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
              testID={`channel-pill-${targetChannelId}`}
              onLongPress={onLongPress}
              onPress={() => {
                if (onOpenChannel) {
                  void Haptics.selectionAsync().catch(() => {});
                  onOpenChannel(targetChannelId);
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
              accessibilityHint="点击复制文件路径"
              onLongPress={onLongPress}
              onPress={() => copyFeedback(parsed.copyPath, `已复制路径：${parsed.basename}`)}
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
            onLongPress={onLongPress}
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
      copyFeedback,
      filePillFg,
      mutedColor,
      onLongPress,
      onOpenAgentProfile,
      onOpenChannel,
      onTableTouchChange,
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
      heading1: { fontSize: 19, lineHeight: 25, fontWeight: '700' as const, letterSpacing: -0.3, marginTop: 4, marginBottom: 0 },
      heading2: { fontSize: 17.5, lineHeight: 24, fontWeight: '700' as const, letterSpacing: -0.2, marginTop: 4, marginBottom: 0 },
      heading3: { fontSize: 16, lineHeight: 22, fontWeight: '600' as const, letterSpacing: -0.1, marginTop: 2, marginBottom: 0 },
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

  return (
    <Markdown
      markdownit={messageMarkdownIt}
      rules={rules}
      style={mdStyle}
      onLinkPress={(url) => {
        if (/^https?:\/\//i.test(url)) {
          void Linking.openURL(url).catch((error) => toast(`打开失败：${error instanceof Error ? error.message : String(error)}`));
        }
        return false;
      }}
    >
      {processed}
    </Markdown>
  );
}

export interface BuzzMessageBubbleProps {
  message: LocalMessage;
  onRetry?: (message: LocalMessage) => void;
  sender?: Participant;
  currentUserId: string;
  serverBaseUrl: string;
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
  onOpenGallery?: (sources: ImageSourcePropType[], index: number) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onOpenTerminal?: (sessionId: string) => void;
}

export function BuzzMessageBubble({
  message,
  sender,
  onRetry,
  currentUserId,
  serverBaseUrl,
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
  onOpenGallery,
  onOpenChannel,
  onOpenAgentProfile,
  onOpenTerminal,
}: BuzzMessageBubbleProps) {
  const { authToken, participants } = useBubai();
  const { colors, accent } = useBuzzTheme();
  const toast = useToast();
  const { width } = useWindowDimensions();
  const [revealStackedTime, setRevealStackedTime] = useState(false);
  const blockSwipeRef = useRef(false);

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

  const attachments = message.attachments ?? [];
  const imageAttachments = attachments.filter((a) => a.mimeType.startsWith('image/'));
  const videoAttachments = attachments.filter((a) => a.mimeType.startsWith('video/'));
  const audioAttachments = attachments.filter((a) => a.mimeType.startsWith('audio/'));
  const fileAttachments = attachments.filter(
    (a) =>
      !a.mimeType.startsWith('image/') &&
      !a.mimeType.startsWith('video/') &&
      !a.mimeType.startsWith('audio/'),
  );

  const shouldRenderText =
    Boolean(message.content) &&
    !(isAgent && isRunning && message.card?.progress && message.card.progress.steps.length > 0);
  const contentSegments = useMemo(
    () => (shouldRenderText ? splitMessageSegments(message.content) : []),
    [message.content, shouldRenderText],
  );
  const markdownSegments = contentSegments.filter((seg) => seg.kind === 'markdown');
  const inlineImageSegments = contentSegments.filter((seg) => seg.kind === 'image' && seg.url);

  const hasBubbleContent =
    Boolean(isAgent && message.card) ||
    markdownSegments.length > 0 ||
    audioAttachments.length > 0 ||
    Boolean(message.botmuxSessionId && onOpenTerminal);

  const standaloneAttachment =
    !hasBubbleContent &&
    Boolean(
      fileAttachments.length ||
        imageAttachments.length ||
        videoAttachments.length ||
        inlineImageSegments.length,
    );

  const showActions = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (!message.delivery) onLongPress(message);
  };

  const gallerySources = useMemo<ImageSourcePropType[]>(() => {
    const inlineSrcs = inlineImageSegments.map((seg) => ({ uri: seg.url! }));
    const attSrcs = imageAttachments.map((att) => attachmentSource(serverBaseUrl, att.url, authToken));
    return [...inlineSrcs, ...attSrcs];
  }, [authToken, imageAttachments, inlineImageSegments, serverBaseUrl]);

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
          toast(`打开失败：${error instanceof Error ? error.message : String(error)}`),
        );
      }
    }
  };

  const isTimestampHiddenByStack = isOwn ? stackNext : stackPrevious;
  const columnMaxWidth = isOwn
    ? width * buzzMessageLayout.ownWidthFraction
    : width * buzzMessageLayout.widthFraction;
  const multiThumbWidth = 132;
  const multiThumbHeight = 112;

  return (
    <SwipeReply
      blockSwipeRef={blockSwipeRef}
      onReply={onOpenThread && !message.delivery ? () => onOpenThread(message) : undefined}
    >
      <View style={styles.wrapper}>
        {showDayDivider && (
          <View style={styles.dayDivider}>
            <View style={[styles.rule, { backgroundColor: colors.outlineVariant }]} />
            <View accessible={false} importantForAccessibility="no-hide-descendants" style={styles.calendar}>
              <View style={styles.calendarTop} />
              <Text style={styles.calendarNumber}>{new Date(message.createdAt).getDate()}</Text>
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
              以下为新消息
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
              },
              isOwn && styles.columnOwn,
            ]}
          >
            {/* Stacked Author Header (avatar + name + role + time on one compact line above content) */}
            {!stackPrevious && !isOwn && (
              <View style={styles.byline}>
                {!hideSender && (
                  <Pressable
                    disabled={!isAgent || !onOpenAgentProfile}
                    onPress={() => isAgent && onOpenAgentProfile?.(message.senderId)}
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
                    {isAgent && sender?.cliId && (
                      <Text
                        numberOfLines={1}
                        style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}
                      >
                        · {sender.cliId}
                      </Text>
                    )}
                  </Pressable>
                )}
                <Text
                  accessibilityLabel={hideSender ? `${senderName}，${formatTime(message.createdAt)}` : undefined}
                  style={[styles.bylineTime, { color: colors.onSurfaceVariant }]}
                >
                  {formatTime(message.createdAt)}
                </Text>
              </View>
            )}

            {message.pinned && (
              <View style={styles.pinnedRow}>
                <Ionicons name="pin" size={11} color={colors.warning} />
                <Text style={[buzzTypography.micro, { color: colors.warning }]}>已置顶</Text>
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
                      <AgentProgressCard card={message.card} textColor={bubbleFg} />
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
                        onPress={() => onOpenTerminal(message.botmuxSessionId!)}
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
                        <AgentProgressCard card={message.card} textColor={bubbleFg} />,
                      )
                    : null}
                  {contentSegments.map((seg, idx) => {
                    if (seg.kind === 'image' && seg.url) {
                      const imgGalleryIdx = inlineImgCursor++;
                      return (
                        <Pressable
                          key={`inline-img-${idx}`}
                          accessibilityRole="button"
                          accessibilityLabel={seg.alt || '图片'}
                          onLongPress={showActions}
                          delayLongPress={260}
                          onPress={() => openGalleryAt(imgGalleryIdx)}
                          style={[styles.imageWrap, { borderColor: colors.outline }]}
                        >
                          <MessageThumbImage
                            source={{ uri: seg.url }}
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
                          <AgentProgressCard card={message.card} textColor={bubbleFg} />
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
                          onTableTouchChange={(active) => {
                            blockSwipeRef.current = active;
                          }}
                        />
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
                            onPress={() => onOpenTerminal(message.botmuxSessionId!)}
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
                              onPress={() => onOpenTerminal(message.botmuxSessionId!)}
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
                disabled={message.delivery !== 'failed'}
                onPress={() => onRetry?.(message)}
              >
                <Text
                  style={{
                    color: message.delivery === 'failed' ? colors.error : colors.onSurfaceVariant,
                    fontSize: 13,
                  }}
                >
                  {message.delivery === 'failed'
                    ? '发送失败 · 点击重试'
                    : message.delivery === 'queued'
                      ? '等待网络 · 恢复后自动发送'
                      : message.delivery === 'confirming'
                        ? '等待服务器确认…'
                        : '正在发送…'}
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
                accessibilityLabel="为消息添加表情"
                onPress={() => onLongPress(message)}
                style={[styles.rootAction, { backgroundColor: colors.surfaceContainerHigh }]}
              >
                <Ionicons name="happy-outline" size={17} color={colors.onSurfaceVariant} />
              </Pressable>
            )}

            {/* Image Attachments */}
            {imageAttachments.length > 0 && (
              <View style={styles.imageGrid}>
                {imageAttachments.map((att, idx) => {
                  const thumbSize =
                    imageAttachments.length > 1
                      ? { width: multiThumbWidth, height: multiThumbHeight }
                      : resolveSingleImageThumbSize(att.width, att.height, Math.min(224, columnMaxWidth));
                  return (
                    <Pressable
                      key={att.id}
                      accessibilityRole="button"
                      accessibilityLabel={att.name}
                      onLongPress={standaloneAttachment ? showActions : undefined}
                      delayLongPress={260}
                      onPress={() => openGalleryAt(inlineImageSegments.length + idx, att)}
                      style={[styles.imageWrap, { borderColor: colors.outline }]}
                    >
                      <MessageThumbImage
                        source={attachmentSource(serverBaseUrl, att.url, authToken)}
                        width={thumbSize.width}
                        height={thumbSize.height}
                        placeholderBg={colors.surfaceContainerHigh}
                        iconColor={colors.onSurfaceVariant}
                      />
                    </Pressable>
                  );
                })}
              </View>
            )}

            {/* Video Attachments */}
            {videoAttachments.map((att) => (
              <Pressable
                key={att.id}
                accessibilityRole="button"
                accessibilityLabel={`播放视频 ${att.name}`}
                onLongPress={standaloneAttachment ? showActions : undefined}
                delayLongPress={260}
                onPress={() =>
                  void openAttachment(serverBaseUrl, att, authToken).catch((error) =>
                    toast(`打开失败：${error instanceof Error ? error.message : String(error)}`),
                  )
                }
                style={({ pressed }) => [
                  styles.videoCard,
                  {
                    backgroundColor: colors.surfaceContainerHigh,
                    borderColor: colors.outline,
                    opacity: pressed ? 0.82 : 1,
                  },
                ]}
              >
                <View style={styles.videoPlayBadge}>
                  <Ionicons name="play" size={20} color="#fff" style={{ marginLeft: 2 }} />
                </View>
                <View style={styles.videoFooter}>
                  <Ionicons name="videocam-outline" size={14} color={colors.onSurfaceVariant} />
                  <Text
                    style={[buzzTypography.caption, { color: colors.onSurface, flex: 1 }]}
                    numberOfLines={1}
                  >
                    {att.name}
                  </Text>
                  {typeof att.durationMs === 'number' && att.durationMs > 0 && (
                    <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
                      {formatMediaDuration(att.durationMs / 1000)}
                    </Text>
                  )}
                </View>
              </Pressable>
            ))}

            {/* File Attachments */}
            {fileAttachments.map((att) => (
              <Pressable
                onPress={() =>
                  void openAttachment(serverBaseUrl, att, authToken).catch((error) =>
                    toast(`打开失败：${error instanceof Error ? error.message : String(error)}`),
                  )
                }
                key={att.id}
                accessibilityRole="button"
                accessibilityLabel={att.name}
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
                accessibilityLabel={`已发送，${formatTime(message.createdAt)}${edited ? '，已编辑' : ''}`}
                style={[styles.ownTime, { color: colors.onSurfaceVariant }]}
              >
                {formatTime(message.createdAt)}
                {edited ? ' · 已编辑' : ''} ✓
              </Text>
            )}

            {/* Received message edited marker or revealed stacked timestamp */}
            {!isOwn && (edited || (stackPrevious && revealStackedTime)) && !message.delivery && (
              <Text style={[styles.otherMeta, { color: colors.onSurfaceVariant }]}>
                {stackPrevious && revealStackedTime ? formatTime(message.createdAt) : ''}
                {stackPrevious && revealStackedTime && edited ? ' · ' : ''}
                {edited ? '已编辑' : ''}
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
                  `${message.replyCount} 条回复`,
                  ...(message.replyPreviews ?? []).map((reply) => reply.content || reply.card?.title || '附件'),
                ].join('，')}
                onPress={() => onOpenThread(message)}
                style={[styles.threadPill, { alignSelf: isOwn ? 'flex-end' : 'flex-start' }]}
              >
                {Array.from(new Set(message.replyPreviews?.map((reply) => reply.senderId)))
                  .slice(0, 3)
                  .map((id) => {
                    const person = participants.find((p) => p.id === id);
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
                  })}
                <Text
                  numberOfLines={2}
                  style={[buzzTypography.caption, { flexShrink: 1, color: colors.onSurfaceVariant }]}
                >
                  {message.replyCount} 条回复
                  {message.unreadReplyCount ? ` · ${message.unreadReplyCount} 未读` : ''}
                </Text>
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </SwipeReply>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    paddingHorizontal: 14,
  },
  dayDivider: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 18 },
  rule: { flex: 1, height: StyleSheet.hairlineWidth },
  unreadDivider: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 12 },
  unreadRule: { flex: 1, height: 1, opacity: 0.65 },
  calendar: {
    width: 20,
    height: 20,
    borderRadius: 4,
    backgroundColor: '#fff',
    overflow: 'hidden',
    alignItems: 'center',
  },
  calendarTop: { height: 5, alignSelf: 'stretch', backgroundColor: '#ef4444' },
  calendarNumber: {
    color: '#161616',
    fontWeight: '700',
    fontSize: 10,
    lineHeight: 14,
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
    letterSpacing: -0.1,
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
  imageGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  imageWrap: {
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
  },
  videoCard: {
    width: 216,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 2,
  },
  videoPlayBadge: {
    height: 92,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  fileChip: {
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
