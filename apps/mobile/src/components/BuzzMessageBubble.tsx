import type { LocalMessage } from '../store/localTimeline';
import { VoiceMessage } from './VoiceMessage';
import { SwipeReply } from './SwipeReply';
import { attachmentSource, openAttachment } from '../services/attachments';
import {
  isMessageEdited,
  preprocessInlineTokens,
  splitMessageSegments,
} from '../services/messageContent';
import { useBubai } from '../store/BubaiProvider';
import type { Channel, ChatMessage, MessageAttachment, Participant } from '@buzz-botmux/chat-client';
import { buzzMessageLayout, buzzGrid, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useMemo, useRef, useState } from 'react';
import {
  useWindowDimensions,
  Linking,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
} from 'react-native';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { AgentProgressCard } from './AgentProgressCard';
import Markdown, { type RenderRules } from 'react-native-markdown-display';
import { BuzzAvatar } from './BuzzAvatar';
import { useToast } from './CopyFeedback';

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
  codeBg,
  tokenPillBg,
  tokenPillFg,
  onOpenChannel,
  onOpenAgentProfile,
  onLongPress,
  onTableTouchChange,
}: {
  content: string;
  textColor: string;
  codeBg: string;
  tokenPillBg: string;
  tokenPillFg: string;
  onOpenChannel?: (channelId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onLongPress?: () => void;
  onTableTouchChange?: (active: boolean) => void;
}) {
  const { participants, channels } = useBubai();
  const toast = useToast();
  const processed = useMemo(
    () => preprocessInlineTokens(content, { participants, channels }),
    [content, participants, channels],
  );

  const rules = useMemo<RenderRules>(
    () => ({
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
    [onLongPress, onOpenAgentProfile, onOpenChannel, onTableTouchChange, tokenPillBg, tokenPillFg],
  );

  return (
    <Markdown
      rules={rules}
      style={{
        body: { ...buzzTypography.message, color: textColor },
        paragraph: { marginTop: 0, marginBottom: 0 },
        heading1: { fontSize: 20, lineHeight: 25, fontWeight: '600' },
        heading2: { fontSize: 18, lineHeight: 24, fontWeight: '600' },
        heading3: { fontSize: 17, lineHeight: 23, fontWeight: '600' },
        heading4: buzzTypography.author,
        heading5: buzzTypography.author,
        heading6: buzzTypography.author,
        code_inline: { color: textColor, backgroundColor: codeBg, borderRadius: buzzRadii.xs, borderWidth: 0 },
        fence: { color: textColor, backgroundColor: codeBg, padding: 8, borderRadius: buzzRadii.xs, borderWidth: 0 },
        blockquote: { backgroundColor: codeBg, borderLeftColor: textColor, borderLeftWidth: 2, paddingHorizontal: 8 },
        bullet_list: { marginVertical: 3 },
        ordered_list: { marginVertical: 3 },
        link: { color: textColor, textDecorationLine: 'underline' },
        hr: { backgroundColor: textColor, height: StyleSheet.hairlineWidth, opacity: 0.4 },
        table: {
          alignSelf: 'flex-start',
          borderColor: textColor,
          borderRadius: buzzRadii.xs,
          borderWidth: StyleSheet.hairlineWidth,
        },
        tr: {
          flexDirection: 'row',
          borderColor: textColor,
          borderBottomWidth: StyleSheet.hairlineWidth,
        },
        th: { flex: 0, width: 104, paddingHorizontal: 8, paddingVertical: 5 },
        td: { flex: 0, width: 104, paddingHorizontal: 8, paddingVertical: 5 },
      }}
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
  const codeBg = isOwn ? 'rgba(0,0,0,0.16)' : colors.surfaceContainerHigh;
  const tokenPillBg = isOwn ? 'rgba(255,255,255,0.22)' : `${colors.primary}22`;
  const tokenPillFg = isOwn ? accent.foreground : colors.primary;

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
  const thumbWidth = imageAttachments.length > 1 ? 132 : 204;
  const thumbHeight = imageAttachments.length > 1 ? 112 : 156;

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
            { marginTop: stackPrevious ? 2 : 10 },
          ]}
        >
          {/* Left Avatar Slot (received messages only, shown on last item of stack) */}
          {!isOwn && !hideSender && (
            <View style={styles.avatarSlot}>
              {!stackNext ? (
                <Pressable
                  disabled={!isAgent || !onOpenAgentProfile}
                  onPress={() => isAgent && onOpenAgentProfile?.(message.senderId)}
                >
                  <BuzzAvatar
                    name={senderName}
                    uri={sender?.avatarUrl}
                    size={buzzMessageLayout.avatar}
                    isAgent={isAgent}
                    status={isAgent ? sender?.status : undefined}
                  />
                </Pressable>
              ) : null}
            </View>
          )}

          <View
            style={[
              styles.column,
              {
                maxWidth:
                  width * buzzMessageLayout.widthFraction +
                  (hideSender && !isOwn ? buzzMessageLayout.avatar + buzzMessageLayout.avatarGap : 0),
              },
              isOwn && styles.columnOwn,
            ]}
          >
            {/* Byline */}
            {!stackPrevious && !isOwn && (
              <View style={styles.byline}>
                {!hideSender && (
                  <Pressable
                    disabled={!isAgent || !onOpenAgentProfile}
                    onPress={() => isAgent && onOpenAgentProfile?.(message.senderId)}
                    style={styles.authorRow}
                  >
                    {isAgent && (
                      <Ionicons name="hardware-chip-outline" size={12} color={colors.onSurfaceVariant} />
                    )}
                    <Text style={[buzzTypography.author, { color: colors.onSurfaceVariant }]}>
                      {senderName}
                    </Text>
                    {isAgent && sender?.cliId && (
                      <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
                        · {sender.cliId}
                      </Text>
                    )}
                  </Pressable>
                )}
                <Text
                  accessibilityLabel={hideSender ? `${senderName}，${formatTime(message.createdAt)}` : undefined}
                  style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}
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
                      borderRadius: buzzRadii.card,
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
                        url={attachment.url}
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
                            backgroundColor: isOwn ? 'rgba(0,0,0,0.16)' : colors.surfaceContainerHigh,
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
                          codeBg={codeBg}
                          tokenPillBg={tokenPillBg}
                          tokenPillFg={tokenPillFg}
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
                              url={attachment.url}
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
                                backgroundColor: isOwn
                                  ? 'rgba(0,0,0,0.16)'
                                  : colors.surfaceContainerHigh,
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
                              url={attachment.url}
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
                                  backgroundColor: isOwn
                                    ? 'rgba(0,0,0,0.16)'
                                    : colors.surfaceContainerHigh,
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
              message.stagedAttachments?.map((file) => (
                <View key={file.id} style={[styles.fileChip, { borderColor: colors.outline }]}>
                  <Ionicons name="attach" size={14} color={colors.onSurfaceVariant} />
                  <Text style={[buzzTypography.caption, { color: colors.onSurface }]} numberOfLines={1}>
                    {file.name}
                  </Text>
                </View>
              ))}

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
                {imageAttachments.map((att, idx) => (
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
                      width={thumbWidth}
                      height={thumbHeight}
                      placeholderBg={colors.surfaceContainerHigh}
                      iconColor={colors.onSurfaceVariant}
                    />
                  </Pressable>
                ))}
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
    paddingHorizontal: buzzGrid.xs,
  },
  dayDivider: { flexDirection: 'row', alignItems: 'center', gap: 8, marginVertical: 20 },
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
    gap: buzzMessageLayout.avatarGap,
  },
  rowOwn: {
    justifyContent: 'flex-end',
  },
  rowOther: {
    justifyContent: 'flex-start',
  },
  avatarSlot: {
    width: buzzMessageLayout.avatar,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  column: {
    gap: 4,
  },
  columnOwn: {
    alignItems: 'flex-end',
  },
  byline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 4,
  },
  authorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  pinnedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 4,
  },
  bubble: {
    paddingHorizontal: buzzMessageLayout.insetX,
    paddingVertical: buzzMessageLayout.insetY,
    gap: 6,
  },
  tableScroll: {
    marginVertical: 4,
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
    marginLeft: 10,
    marginTop: 4,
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
