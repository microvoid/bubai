import type {
  ChannelDirectoryEntry,
  ChatMessage,
  Participant,
} from '@buzz-botmux/chat-client';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import storage from 'expo-sqlite/kv-store';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { NavigationGlass } from '@/components/NavigationGlass';
import { useToast } from '@/components/CopyFeedback';
import { searchDirectory } from '@/services/search-channels';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

const filters = {
  all: '全部',
  messages: '消息',
  channels: '频道',
  people: '人员',
} as const;
type Filter = keyof typeof filters;
type Hit =
  | { type: 'channels'; value: ChannelDirectoryEntry }
  | { type: 'people'; value: Participant }
  | { type: 'messages'; value: ChatMessage };

export default function SearchScreen() {
  const { serverUrl, activeOrgId, currentUserId } = useBubai();
  const scope = JSON.stringify([serverUrl, activeOrgId, currentUserId]);
  return <WorkspaceSearch key={scope} scope={scope} />;
}

function WorkspaceSearch({ scope }: { scope: string }) {
  const router = useRouter();
  const { colors, mode } = useBuzzTheme();
  const {
    client,
    currentUserId,
    channels,
    participants,
  } = useBubai();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const input = useRef<TextInput>(null);
  const opening = useRef(false);
  useLayoutEffect(() => () => { opening.current = false; }, []);
  const [response, setResponse] = useState<{
    key: string;
    messages: ChatMessage[];
    error?: string;
  }>();
  const trimmed = query.trim();
  const toast = useToast();
  const searchKey = JSON.stringify([scope, trimmed]);
  const historyKey = 'recentSearches:' + scope;
  const [history, setHistory] = useState<{ key: string; entries: string[] }>();
  const recent = history?.key === historyKey ? history.entries : [];
  useEffect(() => {
    try {
      const stored: unknown = JSON.parse(
        storage.getItemSync(historyKey) ?? '[]',
      );
      setHistory({
        key: historyKey,
        entries: Array.isArray(stored)
          ? stored
              .filter((entry): entry is string => typeof entry === 'string')
              .slice(0, 6)
          : [],
      });
    } catch {
      setHistory({ key: historyKey, entries: [] });
    }
  }, [historyKey]);
  function updateHistory(value: string | null) {
    const entries = value
      ? [
          value,
          ...recent.filter(
            (entry) => entry.toLowerCase() !== value.toLowerCase(),
          ),
        ].slice(0, 6)
      : [];
    setHistory({ key: historyKey, entries });
    try {
      storage.setItemSync(historyKey, JSON.stringify(entries));
    } catch {
      // Device storage may be full. Keep the current session's searches available.
    }
  }
  const lower = trimmed.toLowerCase();
  const showMessages = filter === 'all' || filter === 'messages';
  useEffect(() => {
    if (!trimmed || !client || !showMessages) return;
    let active = true;
    const timer = setTimeout(() => {
      void client
        .searchMessages(trimmed, currentUserId)
        .then((res) => {
          if (active)
            setResponse({
              key: searchKey,
              messages: res.results ?? res.messages ?? [],
            });
        })
        .catch((err: unknown) => {
          if (active)
            setResponse({
              key: searchKey,
              messages: [],
              error: err instanceof Error ? err.message : '消息搜索失败',
            });
        });
    }, 220);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, currentUserId, searchKey, showMessages, trimmed]);
  const showChannels = filter === 'all' || filter === 'channels';
  const [directory, setDirectory] = useState<ChannelDirectoryEntry[]>();
  const [directoryFailed, setDirectoryFailed] = useState(false);
  const [retryDirectory, setRetryDirectory] = useState(0);
  const wantDirectory = Boolean(trimmed) && filter !== 'people';
  useFocusEffect(useCallback(() => {
    if (!client || !wantDirectory) return;
    let active = true;
    setDirectoryFailed(false);
    void client.getChannelDirectory(currentUserId).then(result => {
      if (active) setDirectory(result.channels);
    }).catch(() => { if (active) setDirectoryFailed(true); });
    return () => { active = false; };
  }, [client, currentUserId, wantDirectory, retryDirectory]));
  const localDirectory = useMemo(() => channels.filter(ch => ch.kind !== 'dm').map(ch => ({
    id: ch.id, name: ch.name, visibility: ch.visibility ?? 'public', archived: Boolean(ch.archived),
    joined: ch.createdByUserId === currentUserId || Boolean(ch.memberIds?.includes(currentUserId)),
    memberCount: ch.memberIds?.length ?? 0,
  })), [channels, currentUserId]);
  const sections = useMemo(() => {
    const groups: { key: string; title: string; data: Hit[] }[] = [];
    if (!trimmed) return groups;
    if (filter === 'all' || filter === 'channels') {
      const data = searchDirectory(directory ?? localDirectory, trimmed)
        .map((value) => ({ type: 'channels' as const, value }));
      if (data.length)
        groups.push({ key: 'channels', title: filters.channels, data });
    }
    if (filter === 'all' || filter === 'people') {
      const data = participants
        .filter(
          (p) =>
            !p.archived &&
            p.id !== currentUserId &&
            (p.name.toLowerCase().includes(lower) ||
              p.description?.toLowerCase().includes(lower)),
        )
        .slice(0, 8)
        .map((value) => ({ type: 'people' as const, value }));
      if (data.length)
        groups.push({ key: 'people', title: filters.people, data });
    }
    if (showMessages && response?.key === searchKey && response.messages.length)
      groups.push({
        key: 'messages',
        title: filters.messages,
        data: response.messages.map((value) => ({ type: 'messages', value })),
      });
    return groups;
  }, [
    directory,
    localDirectory,
    currentUserId,
    filter,
    lower,
    participants,
    response,
    searchKey,
    showMessages,
    trimmed,
  ]);
  const people = useMemo(
    () => new Map(participants.map((p) => [p.role + ':' + p.id, p])),
    [participants],
  );
  const names = useMemo(
    () => new Map([...(directory ?? []), ...channels].map(ch => [ch.id, ch.name])),
    [channels, directory],
  );
  async function open(hit: Hit) {
    if (trimmed) updateHistory(trimmed);
    if (hit.type === 'channels') {
      const entry = hit.value;
      router.push({ pathname: '/channel/[id]', params: {
        id: entry.id, directory: '1', channelName: entry.name,
        archived: entry.archived ? '1' : '0',
      } });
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
        if (opening.current) toast(`无法打开私聊：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        opening.current = false;
      }
      return;
    }
    const msg = hit.value;
    const conversation = channels.find(ch => ch.id === msg.channelId);
    const entry = (directory ?? localDirectory).find(ch => ch.id === msg.channelId);
    if (conversation?.kind !== 'dm' && (!entry?.joined || entry.archived)) {
      // A reply found outside a joined room opens its root in the same read-only channel preview.
      router.push({ pathname: '/channel/[id]', params: {
        id: msg.channelId, directory: '1', channelName: entry?.name ?? conversation?.name,
        archived: entry?.archived ? '1' : '0', messageId: msg.threadId ?? msg.id,
      } });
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
  }
  const loading =
    !!trimmed && showMessages && !!client && response?.key !== searchKey;
  const error =
    showMessages && response?.key === searchKey ? response.error : undefined;
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]}>
      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.header}>
          <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
            <Pressable
              style={({ pressed }) => [
                styles.close,
                Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
              ]}
              accessibilityRole="button"
              accessibilityLabel="关闭搜索"
              onPress={() =>
                router.canGoBack() ? router.back() : router.replace('/')
              }
            >
              <Ionicons name="close" size={20} color={colors.onSurface} />
            </Pressable>
          </NavigationGlass>
          <View
            style={[
              styles.search,
              {
                backgroundColor: colors.surfaceContainerLowest,
                borderColor: colors.outline,
              },
            ]}
          >
            <Ionicons name="search" size={18} color={colors.onSurfaceVariant} />
            <TextInput
              ref={input}
              testID="message-search-input"
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              value={query}
              onChangeText={setQuery}
              returnKeyType="search"
              onSubmitEditing={() => {
                if (trimmed) updateHistory(trimmed);
              }}
              placeholder="搜索"
              placeholderTextColor={colors.onSurfaceVariant}
              style={[styles.input, { color: colors.onSurface }]}
            />
            {!!query && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清除搜索内容"
                hitSlop={8}
                onPress={() => {
                  setQuery('');
                  input.current?.focus();
                }}
              >
                <Ionicons
                  name="close-circle"
                  size={18}
                  color={colors.onSurfaceVariant}
                />
              </Pressable>
            )}
          </View>
        </View>
        <View style={styles.filters}>
          {(Object.keys(filters) as Filter[]).map((key) => {
            const active = key === filter;
            return (
              <NavigationGlass
                key={key}
                appearance={mode}
                fallbackColor={active ? colors.primary : colors.surfaceContainerLowest}
                style={styles.pillGlass}
              >
                <Pressable
                  testID={'search-filter-' + key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setFilter(key)}
                  style={({ pressed }) => [
                    styles.pill,
                    active && { backgroundColor: colors.primary },
                    Platform.OS !== 'ios' && {
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: active ? colors.primary : colors.outlineVariant,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? colors.onPrimary : colors.onSurface,
                      fontSize: 14,
                      fontWeight: '500',
                    }}
                  >
                    {filters[key]}
                  </Text>
                </Pressable>
              </NavigationGlass>
            );
          })}
        </View>
        <SectionList
          sections={sections}
          keyboardShouldPersistTaps="handled"
          stickySectionHeadersEnabled={false}
          keyboardDismissMode="on-drag"
          keyExtractor={(hit) => hit.type + ':' + hit.value.id}
          contentContainerStyle={
            sections.length ? styles.results : styles.emptyContainer
          }
          ListEmptyComponent={
            !trimmed && recent.length ? (
              <View style={styles.recentList}>
                <View style={styles.recentHeader}>
                  <Text style={[styles.title, { color: colors.onSurface }]}>
                    最近搜索
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => updateHistory(null)}
                  >
                    <Text style={{ color: colors.onSurfaceVariant }}>清空</Text>
                  </Pressable>
                </View>
                {recent.map((entry) => (
                  <Pressable
                    key={entry}
                    accessibilityRole="button"
                    style={styles.row}
                    onPress={() => {
                      setQuery(entry);
                      updateHistory(entry);
                    }}
                  >
                    <Ionicons
                      name="time-outline"
                      size={18}
                      color={colors.onSurfaceVariant}
                    />
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, color: colors.onSurface }}
                    >
                      {entry}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <View style={styles.empty}>
                {loading ? (
                  <ActivityIndicator color={colors.onSurface} />
                ) : (
                  <>
                    <View
                      style={[
                        styles.emptyIcon,
                        { backgroundColor: colors.surfaceContainerLow },
                      ]}
                    >
                      <Ionicons
                        name="search"
                        size={32}
                        color={colors.onSurface}
                      />
                    </View>
                    <Text
                      style={{ color: colors.onSurfaceVariant, marginTop: 12 }}
                    >
                      {error ||
                        (!trimmed ? '搜索消息、频道和人员' : '没有匹配结果')}
                    </Text>
                  </>
                )}
              </View>
            )
          }
          ListFooterComponent={
            showChannels && directoryFailed ? (
              <Pressable accessibilityRole="button" onPress={() => setRetryDirectory(n => n + 1)}>
                <Text style={{ color: colors.onSurfaceVariant, textAlign: 'center' }}>频道目录加载失败 · 重试</Text>
              </Pressable>
            ) : sections.length && showMessages ? (
              loading ? (
                <ActivityIndicator color={colors.onSurface} />
              ) : error ? (
                <Text style={{ color: colors.error }}>{error}</Text>
              ) : null
            ) : null
          }
          renderSectionHeader={({ section }) => (
            <Text
              style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}
            >
              {section.title}
            </Text>
          )}
          renderItem={({ item }) => {
            const person =
              item.type === 'people'
                ? item.value
                : item.type === 'messages'
                  ? people.get(
                      item.value.senderRole + ':' + item.value.senderId,
                    )
                  : undefined;
            const title =
              item.type === 'messages'
                ? person?.name || item.value.senderId
                : item.value.name;
            const sub =
              item.type === 'messages'
                ? item.value.content
                : item.type === 'people'
                  ? item.value.description ||
                    (item.value.role === 'agent' ? '智能体' : '成员')
                  : item.value.joined ? item.value.memberCount + ' 名成员' : '';
            return (
              <Pressable
                testID={
                  item.type === 'messages'
                    ? 'search-result-' + item.value.id
                    : 'search-' + item.type + '-' + item.value.id
                }
                accessibilityRole="button"
                onPress={() => void open(item)}
                style={styles.row}
              >
                {item.type === 'channels' ? (
                  <Text style={[styles.hash, { color: colors.onSurface }]}>
                    #
                  </Text>
                ) : (
                  <BuzzAvatar
                    name={title}
                    uri={person?.avatarUrl}
                    isAgent={person?.role === 'agent'}
                    size={38}
                  />
                )}
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[styles.title, { color: colors.onSurface }]}>
                    {title}
                  </Text>
                  {item.type === 'messages' && (
                    <Text
                      style={{ fontSize: 12, color: colors.onSurfaceVariant }}
                    >
                      #{names.get(item.value.channelId) || item.value.channelId}
                    </Text>
                  )}
                  {!!sub && (
                    <Text
                      numberOfLines={2}
                      style={{ fontSize: 14, color: colors.onSurfaceVariant }}
                    >
                      {sub}
                    </Text>
                  )}
                </View>
                {item.type === 'channels' && (!item.value.joined || item.value.archived) && (
                  <Text style={{ color: colors.primary, paddingHorizontal: 8, paddingVertical: 3,
                    borderRadius: 6, backgroundColor: colors.surfaceContainerHigh }}>
                    {item.value.archived ? '已归档' : '开放'}
                  </Text>
                )}
              </Pressable>
            );
          }}
        />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  close: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  search: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
  },
  input: { flex: 1, paddingVertical: 6, fontSize: 15.5 },
  filters: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  pillGlass: {
    flex: 1,
  },
  pill: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 34,
    borderRadius: 999,
  },
  results: { paddingHorizontal: 18, paddingBottom: 24 },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 16,
    marginBottom: 8,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 52,
    paddingVertical: 6,
  },
  hash: { textAlign: 'center', width: 38, fontSize: 20 },
  title: { fontSize: 16, fontWeight: '600' },
  emptyContainer: { flexGrow: 1 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 12,
  },
  recentList: { paddingHorizontal: 20, paddingTop: 14 },
  recentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 42,
  },
  emptyIcon: {
    width: 54,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
