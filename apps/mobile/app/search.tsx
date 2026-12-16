import type {
  ChannelDirectoryEntry,
  ChatMessage,
  Participant,
} from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
  type SectionListRenderItemInfo,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useToast } from '@/components/CopyFeedback';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  SecondarySegmentedBar,
  useSecondaryTokens,
  type SecondarySegmentOption,
} from '@/components/SecondarySurface';
import { stripMarkdownPreview } from '@/services/messageContent';
import { searchDirectory } from '@/services/search-channels';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannelMap,
  useBubaiChannels,
  useBubaiParticipantMap,
} from '@/store/BubaiProvider';
import { cached, saveSnapshot } from '@/store/localTimeline';

const SEARCH_DEBOUNCE_MS = 250;

type Filter = 'all' | 'messages' | 'channels' | 'people';

type Hit =
  | { type: 'channels'; value: ChannelDirectoryEntry }
  | { type: 'people'; value: Participant }
  | { type: 'messages'; value: ChatMessage };

type SearchSection = { key: string; title: string; data: Hit[] };

const CLEAR_HIT_SLOP = { top: 13, bottom: 13, left: 13, right: 13 } as const;

function readCachedHistory(historyKey: string): string[] {
  const stored = cached<unknown>(historyKey);
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((entry): entry is string => typeof entry === 'string')
    .slice(0, 6);
}

const hitKeyExtractor = (hit: Hit) => `${hit.type}:${hit.value.id}`;

const SearchSeparator = memo(function SearchSeparator() {
  return <SecondaryDivider inset={52} />;
});

const SearchSectionHeader = memo(function SearchSectionHeader({
  title,
}: {
  title: string;
}) {
  const tokens = useSecondaryTokens();
  const textStyle = useMemo(
    () => ({ color: tokens.inkSecondary }),
    [tokens.inkSecondary],
  );
  return (
    <View style={styles.sectionHeaderWrap}>
      <Text style={[buzzTypography.sectionLabel, textStyle]}>{title}</Text>
    </View>
  );
});

const SearchResultRow = memo(function SearchResultRow({
  item,
  title,
  sub,
  avatarUri,
  isAgent,
  channelName,
  onPress,
}: {
  item: Hit;
  title: string;
  sub: string;
  avatarUri?: string;
  isAgent: boolean;
  channelName?: string;
  onPress: (hit: Hit) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onPress(item);
  }, [item, onPress]);

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      channelBadge: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.resultRow,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  return (
    <Pressable
      testID={
        item.type === 'messages'
          ? `search-result-${item.value.id}`
          : `search-${item.type}-${item.value.id}`
      }
      accessibilityRole="button"
      onPress={handlePress}
      style={pressableStyle}
    >
      {item.type === 'channels' ? (
        <View style={[styles.channelBadge, dynamicStyles.channelBadge]}>
          <Text style={[styles.channelHash, dynamicStyles.inkPrimary]}>#</Text>
        </View>
      ) : (
        <BuzzAvatar
          name={title}
          uri={avatarUri}
          isAgent={isAgent}
          size={36}
          backgroundColor={tokens.rowPressedBg}
        />
      )}
      <View style={styles.rowBody}>
        <Text
          numberOfLines={1}
          style={[buzzTypography.titleSmall, dynamicStyles.inkPrimary]}
        >
          {title}
        </Text>
        {item.type === 'messages' && (
          <Text
            numberOfLines={1}
            style={[buzzTypography.caption, dynamicStyles.inkSecondary]}
          >
            #{channelName || item.value.channelId}
          </Text>
        )}
        {Boolean(sub) && (
          <Text
            numberOfLines={2}
            style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}
          >
            {sub}
          </Text>
        )}
      </View>
      {item.type === 'channels' &&
        (!item.value.joined || item.value.archived) && (
          <BuzzBadge
            label={
              item.value.archived
                ? t('chat:channel.archived', 'Archived')
                : t('chat:channel.open', 'Open')
            }
            tone="neutral"
          />
        )}
    </Pressable>
  );
});

const RecentSearchRow = memo(function RecentSearchRow({
  entry,
  showDivider,
  onSelect,
}: {
  entry: string;
  showDivider: boolean;
  onSelect: (entry: string) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onSelect(entry);
  }, [entry, onSelect]);

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      inkPrimary: { color: tokens.inkPrimary },
    }),
    [tokens.inkPrimary, tokens.rowPressedBg],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.recentRow,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  return (
    <View>
      {showDivider && <SecondaryDivider inset={52} />}
      <Pressable
        accessibilityRole="button"
        style={pressableStyle}
        onPress={handlePress}
      >
        <Ionicons
          name="time-outline"
          size={18}
          color={tokens.inkSecondary}
          style={styles.recentIcon}
        />
        <Text
          numberOfLines={1}
          style={[buzzTypography.body, styles.flexOne, dynamicStyles.inkPrimary]}
        >
          {entry}
        </Text>
      </Pressable>
    </View>
  );
});

const WorkspaceSearch = memo(function WorkspaceSearch({
  scope,
}: {
  scope: string;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const tokens = useSecondaryTokens();
  const filterLabels = useMemo<Record<Filter, string>>(
    () => ({
      all: t('chat:search.filterAll', 'All'),
      messages: t('chat:search.filterMessages', 'Messages'),
      channels: t('chat:channel.channels'),
      people: t('chat:search.filterPeople', 'People'),
    }),
    [t],
  );
  const filterOptions = useMemo<readonly SecondarySegmentOption<Filter>[]>(
    () => [
      { id: 'all', label: filterLabels.all, testID: 'search-filter-all' },
      {
        id: 'messages',
        label: filterLabels.messages,
        testID: 'search-filter-messages',
      },
      {
        id: 'channels',
        label: filterLabels.channels,
        testID: 'search-filter-channels',
      },
      {
        id: 'people',
        label: filterLabels.people,
        testID: 'search-filter-people',
      },
    ],
    [filterLabels],
  );
  const { currentUserId } = useBubaiAuth();
  const channels = useBubaiChannels();
  const channelMap = useBubaiChannelMap();
  const participantMap = useBubaiParticipantMap();
  const { client } = useBubaiActions();
  const toast = useToast();

  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const inputRef = useRef<TextInput>(null);
  const opening = useRef(false);

  useLayoutEffect(
    () => () => {
      opening.current = false;
    },
    [],
  );

  const [response, setResponse] = useState<{
    key: string;
    messages: ChatMessage[];
    error?: string;
  }>();

  const trimmed = query.trim();
  const trimmedRef = useRef(trimmed);
  trimmedRef.current = trimmed;

  const searchKey = useMemo(
    () => JSON.stringify([scope, trimmed]),
    [scope, trimmed],
  );
  const historyKey = `recentSearches:${scope}`;
  const [history, setHistory] = useState<{ key: string; entries: string[] }>(
    () => ({
      key: historyKey,
      entries: readCachedHistory(historyKey),
    }),
  );
  const recent = history.key === historyKey ? history.entries : [];

  useEffect(() => {
    setHistory({
      key: historyKey,
      entries: readCachedHistory(historyKey),
    });
  }, [historyKey]);

  const updateHistory = useCallback(
    (value: string | null) => {
      setHistory((prev) => {
        const current = prev.key === historyKey ? prev.entries : [];
        const entries = value
          ? [
              value,
              ...current.filter(
                (entry) => entry.toLowerCase() !== value.toLowerCase(),
              ),
            ].slice(0, 6)
          : [];
        saveSnapshot(historyKey, entries);
        return { key: historyKey, entries };
      });
    },
    [historyKey],
  );

  const lower = trimmed.toLowerCase();
  const showMessages = filter === 'all' || filter === 'messages';

  useEffect(() => {
    if (!trimmed || !client || !showMessages) return;
    let active = true;
    const timer = setTimeout(() => {
      void client
        .searchMessages(trimmed, currentUserId)
        .then((res) => {
          if (active) {
            setResponse({
              key: searchKey,
              messages: res.results ?? res.messages ?? [],
            });
          }
        })
        .catch((err: unknown) => {
          if (active) {
            setResponse({
              key: searchKey,
              messages: [],
              error:
                err instanceof Error
                  ? err.message
                  : t('chat:search.searchFailed', 'Message search failed'),
            });
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, currentUserId, searchKey, showMessages, t, trimmed]);

  const showChannels = filter === 'all' || filter === 'channels';
  const [directory, setDirectory] = useState<ChannelDirectoryEntry[]>();
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [retryDirectory, setRetryDirectory] = useState(0);
  const wantDirectory = Boolean(trimmed) && filter !== 'people';

  useFocusEffect(
    useCallback(() => {
      if (!client || !wantDirectory) return;
      let active = true;
      setDirectoryFailed(false);
      void client
        .getChannelDirectory(currentUserId)
        .then((result) => {
          if (active) setDirectory(result.channels);
        })
        .catch(() => {
          if (active) setDirectoryFailed(true);
        });
      return () => {
        active = false;
      };
    }, [client, currentUserId, wantDirectory, retryDirectory]),
  );

  const localDirectory = useMemo<ChannelDirectoryEntry[]>(
    () =>
      channels
        .filter((ch) => ch.kind !== 'dm')
        .map((ch) => ({
          id: ch.id,
          name: ch.name,
          visibility: ch.visibility ?? 'public',
          archived: Boolean(ch.archived),
          joined:
            ch.createdByUserId === currentUserId ||
            Boolean(ch.memberIds?.includes(currentUserId)),
          memberCount: ch.memberIds?.length ?? 0,
        })),
    [channels, currentUserId],
  );

  const directorySource = directory ?? localDirectory;

  const directoryMap = useMemo(() => {
    const map = new Map<string, ChannelDirectoryEntry>();
    for (let i = 0; i < directorySource.length; i += 1) {
      const entry = directorySource[i];
      map.set(entry.id, entry);
    }
    return map;
  }, [directorySource]);

  const sections = useMemo<SearchSection[]>(() => {
    const groups: SearchSection[] = [];
    if (!trimmed) return groups;
    if (filter === 'all' || filter === 'channels') {
      const data = searchDirectory(directorySource, trimmed).map((value) => ({
        type: 'channels' as const,
        value,
      }));
      if (data.length) {
        groups.push({ key: 'channels', title: filterLabels.channels, data });
      }
    }
    if (filter === 'all' || filter === 'people') {
      const matched: Hit[] = [];
      for (const p of participantMap.values()) {
        if (
          !p.archived &&
          p.id !== currentUserId &&
          (p.name.toLowerCase().includes(lower) ||
            p.description?.toLowerCase().includes(lower))
        ) {
          matched.push({ type: 'people', value: p });
          if (matched.length >= 8) break;
        }
      }
      if (matched.length) {
        groups.push({ key: 'people', title: filterLabels.people, data: matched });
      }
    }
    if (showMessages && response?.key === searchKey && response.messages.length) {
      groups.push({
        key: 'messages',
        title: filterLabels.messages,
        data: response.messages.map((value) => ({ type: 'messages', value })),
      });
    }
    return groups;
  }, [
    currentUserId,
    directorySource,
    filter,
    filterLabels.channels,
    filterLabels.messages,
    filterLabels.people,
    lower,
    participantMap,
    response,
    searchKey,
    showMessages,
    trimmed,
  ]);

  const open = useCallback(
    async (hit: Hit) => {
      const currentTrimmed = trimmedRef.current;
      if (currentTrimmed) updateHistory(currentTrimmed);
      if (hit.type === 'channels') {
        const entry = hit.value;
        router.push({
          pathname: '/channel/[id]',
          params: {
            id: entry.id,
            directory: '1',
            channelName: entry.name,
            archived: entry.archived ? '1' : '0',
          },
        });
        return;
      }
      if (hit.type === 'people') {
        if (!client || opening.current) return;
        opening.current = true;
        try {
          const p = hit.value;
          const { channel } = await client.openDm({
            userId: currentUserId,
            targetId: p.id,
            targetRole: p.role,
            targetName: p.name,
          });
          if (opening.current) {
            router.push({ pathname: '/channel/[id]', params: { id: channel.id } });
          }
        } catch (err) {
          if (opening.current) {
            toast(
              t('chat:search.openDmFailed', {
                defaultValue: 'Unable to open direct message: {message}',
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        } finally {
          opening.current = false;
        }
        return;
      }
      const msg = hit.value;
      const conversation = channelMap.get(msg.channelId);
      const entry = directoryMap.get(msg.channelId);
      if (conversation?.kind !== 'dm' && (!entry?.joined || entry.archived)) {
        router.push({
          pathname: '/channel/[id]',
          params: {
            id: msg.channelId,
            directory: '1',
            channelName: entry?.name ?? conversation?.name,
            archived: entry?.archived ? '1' : '0',
            messageId: msg.threadId ?? msg.id,
          },
        });
        return;
      }
      router.push(
        msg.threadId
          ? {
              pathname: '/thread/[channelId]/[rootId]',
              params: {
                channelId: msg.channelId,
                rootId: msg.threadId,
                messageId: msg.id,
              },
            }
          : {
              pathname: '/channel/[id]',
              params: { id: msg.channelId, messageId: msg.id },
            },
      );
    },
    [
      channelMap,
      client,
      currentUserId,
      directoryMap,
      router,
      t,
      toast,
      updateHistory,
    ],
  );

  const handleOpenHit = useCallback(
    (hit: Hit) => {
      void open(hit);
    },
    [open],
  );

  const handleClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const handleClearQuery = useCallback(() => {
    setQuery('');
    inputRef.current?.focus();
  }, []);

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const handleSubmitEditing = useCallback(() => {
    if (trimmedRef.current) updateHistory(trimmedRef.current);
  }, [updateHistory]);

  const handleSelectRecent = useCallback(
    (entry: string) => {
      setQuery(entry);
      updateHistory(entry);
    },
    [updateHistory],
  );

  const handleClearHistory = useCallback(() => {
    updateHistory(null);
  }, [updateHistory]);

  const handleRetryDirectory = useCallback(() => {
    setRetryDirectory((n) => n + 1);
  }, []);

  const renderSectionHeader = useCallback(
    ({ section }: { section: SearchSection }) => (
      <SearchSectionHeader title={section.title} />
    ),
    [],
  );

  const renderItem = useCallback(
    ({ item }: SectionListRenderItemInfo<Hit, SearchSection>) => {
      const candidate =
        item.type === 'people'
          ? item.value
          : item.type === 'messages'
            ? participantMap.get(item.value.senderId)
            : undefined;
      const person =
        item.type === 'messages'
          ? candidate && candidate.role === item.value.senderRole
            ? candidate
            : undefined
          : candidate;
      const title =
        item.type === 'messages'
          ? person?.name || item.value.senderId
          : item.value.name;
      const sub =
        item.type === 'messages'
          ? stripMarkdownPreview(item.value.content)
          : item.type === 'people'
            ? item.value.description ||
              (item.value.role === 'agent'
                ? t('common:nav.agent')
                : t('chat:search.memberRole', 'Member'))
            : item.value.joined
              ? t('chat:channel.membersCount', { count: item.value.memberCount })
              : '';
      const channelName =
        item.type === 'messages'
          ? channelMap.get(item.value.channelId)?.name ??
            directoryMap.get(item.value.channelId)?.name
          : undefined;
      return (
        <SearchResultRow
          item={item}
          title={title}
          sub={sub}
          avatarUri={person?.avatarUrl}
          isAgent={person?.role === 'agent'}
          channelName={channelName}
          onPress={handleOpenHit}
        />
      );
    },
    [channelMap, directoryMap, handleOpenHit, participantMap, t],
  );

  const loading =
    Boolean(trimmed) && showMessages && Boolean(client) && response?.key !== searchKey;
  const error =
    showMessages && response?.key === searchKey ? response.error : undefined;

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      searchCapsule: {
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      dangerInk: { color: tokens.dangerInk },
      cancelPressed: { backgroundColor: tokens.rowPressedBg },
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.dangerInk,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.inputBg,
      tokens.pageBg,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const cancelBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.cancelBtn,
      pressed && dynamicStyles.cancelPressed,
    ],
    [dynamicStyles.cancelPressed],
  );

  const listEmpty = useMemo(() => {
    if (!trimmed && recent.length > 0) {
      return (
        <View style={styles.recentWrap}>
          <View style={styles.recentHeader}>
            <Text style={[buzzTypography.sectionLabel, dynamicStyles.inkSecondary]}>
              {t('chat:search.recentTitle', 'Recent searches')}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(
                'chat:search.clearRecentLabel',
                'Clear recent searches',
              )}
              hitSlop={CLEAR_HIT_SLOP}
              onPress={handleClearHistory}
              style={styles.clearRecentBtn}
            >
              <Text style={[buzzTypography.caption, dynamicStyles.inkSecondary]}>
                {t('common:actions.clear')}
              </Text>
            </Pressable>
          </View>
          {recent.map((entry, index) => (
            <RecentSearchRow
              key={entry}
              entry={entry}
              showDivider={index > 0}
              onSelect={handleSelectRecent}
            />
          ))}
        </View>
      );
    }

    if (loading) {
      return (
        <View style={styles.loaderWrap}>
          <ActivityIndicator color={tokens.inkSecondary} />
        </View>
      );
    }

    return (
      <SecondaryEmptyState
        icon={error ? 'alert-circle-outline' : 'search'}
        title={
          error
            ? t('chat:search.errorTitle', 'Search failed')
            : !trimmed
              ? t('chat:search.emptyTitle', 'Search workspace')
              : t('common:feedback.noResults')
        }
        description={
          error ||
          (!trimmed
            ? t(
                'chat:search.emptyDescription',
                'Search messages, channels, and people',
              )
            : t(
                'chat:search.noMatchesDescription',
                'Try a different keyword or filter',
              ))
        }
      />
    );
  }, [
    dynamicStyles.inkSecondary,
    error,
    handleClearHistory,
    handleSelectRecent,
    loading,
    recent,
    t,
    tokens.inkSecondary,
    trimmed,
  ]);

  const listFooter = useMemo(() => {
    if (showChannels && directoryFailed) {
      return (
        <Pressable
          accessibilityRole="button"
          onPress={handleRetryDirectory}
          style={styles.footerNotice}
        >
          <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
            {t(
              'chat:search.directoryErrorRetry',
              'Failed to load channel directory · Retry',
            )}
          </Text>
        </Pressable>
      );
    }
    if (sections.length > 0 && showMessages) {
      if (loading) {
        return (
          <View style={styles.footerLoader}>
            <ActivityIndicator color={tokens.inkSecondary} />
          </View>
        );
      }
      if (error) {
        return (
          <View style={styles.footerNotice}>
            <Text style={[buzzTypography.bodySmall, dynamicStyles.dangerInk]}>
              {error}
            </Text>
          </View>
        );
      }
    }
    return null;
  }, [
    directoryFailed,
    dynamicStyles.dangerInk,
    dynamicStyles.inkSecondary,
    error,
    handleRetryDirectory,
    loading,
    sections.length,
    showChannels,
    showMessages,
    t,
    tokens.inkSecondary,
  ]);

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Native-feel 52px search bar */}
        <View style={styles.header}>
          <View style={[styles.searchCapsule, dynamicStyles.searchCapsule]}>
            <Ionicons name="search" size={18} color={tokens.inkSecondary} />
            <TextInput
              ref={inputRef}
              testID="message-search-input"
              accessibilityLabel={t('chat:search.placeholder', 'Search messages and channels')}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              value={query}
              onChangeText={setQuery}
              onFocus={handleFocus}
              onBlur={handleBlur}
              returnKeyType="search"
              onSubmitEditing={handleSubmitEditing}
              placeholder={t('common:actions.search')}
              placeholderTextColor={tokens.inkSecondary}
              style={[buzzTypography.body, styles.input, dynamicStyles.inkPrimary]}
            />
            {Boolean(query) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t(
                  'chat:search.clearQueryLabel',
                  'Clear search query',
                )}
                hitSlop={CLEAR_HIT_SLOP}
                onPress={handleClearQuery}
              >
                <Ionicons
                  name="close-circle"
                  size={18}
                  color={tokens.inkSecondary}
                />
              </Pressable>
            )}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat:search.closeLabel', 'Close search')}
            onPress={handleClose}
            style={cancelBtnStyle}
          >
            <Text style={[buzzTypography.body, dynamicStyles.inkPrimary]}>
              {t('common:actions.cancel')}
            </Text>
          </Pressable>
        </View>

        <SecondarySegmentedBar
          variant="underline"
          options={filterOptions}
          value={filter}
          onChange={setFilter}
        />

        <SectionList
          sections={sections}
          keyExtractor={hitKeyExtractor}
          renderItem={renderItem}
          renderSectionHeader={renderSectionHeader}
          ItemSeparatorComponent={SearchSeparator}
          keyboardShouldPersistTaps="handled"
          stickySectionHeadersEnabled={false}
          keyboardDismissMode="on-drag"
          removeClippedSubviews={Platform.OS === 'android'}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={7}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={listEmpty}
          ListFooterComponent={listFooter}
        />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
});

const SearchScreen = memo(function SearchScreen() {
  const { serverUrl, activeOrgId, currentUserId } = useBubaiAuth();
  const scope = useMemo(
    () => JSON.stringify([serverUrl, activeOrgId, currentUserId]),
    [serverUrl, activeOrgId, currentUserId],
  );
  return <WorkspaceSearch key={scope} scope={scope} />;
});

export default SearchScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flexOne: {
    flex: 1,
  },
  header: {
    minHeight: 52,
    paddingVertical: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
    paddingLeft: buzzGrid.xs,
    paddingRight: buzzGrid.xxs,
  },
  searchCapsule: {
    flex: 1,
    minHeight: 40,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.twelve,
  },
  input: {
    flex: 1,
    paddingVertical: 0,
  },
  cancelBtn: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xxs,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    paddingBottom: buzzGrid.lg,
    flexGrow: 1,
  },
  sectionHeaderWrap: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.twelve,
    paddingBottom: 6,
  },
  resultRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 10,
  },
  channelBadge: {
    width: 36,
    height: 36,
    borderRadius: buzzRadii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  channelHash: {
    fontSize: 18,
    fontWeight: '600',
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  recentWrap: {
    paddingTop: buzzGrid.twelve,
  },
  recentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: buzzGrid.xs,
    paddingBottom: 6,
  },
  clearRecentBtn: {
    minHeight: 32,
    paddingHorizontal: buzzGrid.half,
    justifyContent: 'center',
  },
  recentRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 10,
  },
  recentIcon: {
    width: 20,
    textAlign: 'center',
  },
  loaderWrap: {
    paddingVertical: buzzGrid.xl,
    alignItems: 'center',
  },
  footerNotice: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerLoader: {
    paddingVertical: buzzGrid.xs,
    alignItems: 'center',
  },
});
