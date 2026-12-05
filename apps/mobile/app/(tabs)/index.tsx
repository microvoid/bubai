import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { Ionicons } from '@expo/vector-icons';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { groupDmLabel, type Channel, type Participant } from '@buzz-botmux/chat-client';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzCountBadge } from '@/components/BuzzComponents';
import { BuzzPageModal } from '@/components/BuzzPageModal';
import { NavigationGlass } from '@/components/NavigationGlass';
import { useToast } from '@/components/CopyFeedback';
import { WorkspaceDock, WorkspaceHeader, type MessagesFilter } from '@/components/WorkspaceControls';
import { channelDurations, CreationChoice } from '@/components/CreationChoice';
import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import { useBubai } from '@/store/BubaiProvider';
import { activeUntil, orderChannels, type ChannelOrder } from '@/services/activityViews';
import { cached, saveSnapshot } from '@/store/localTimeline';
import { unreadCount, visibleUnread } from '@/store/unread';
import { useBuzzTheme } from '@/theme/ThemeProvider';

const PAGE_SIZE = 20;

interface HomeCategory {
  id: string;
  label: string;
  items: Channel[];
  empty?: string;
}

export default function MessagesScreen() {
  const { serverUrl, currentUserId, activeOrgId } = useBubai();
  return <WorkspaceMessages key={JSON.stringify([serverUrl, currentUserId, activeOrgId])} />;
}

function WorkspaceMessages() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors, mode } = useBuzzTheme();
  const toast = useToast();
  const {
    client,
    channels,
    sidebarGroups,
    participants,
    currentUserId,
    activeOrgId,
    wsState,
    isLoading,
    error,
    serverUrl,
    refreshBootstrap,
    upsertChannel,
  } = useBubai();
  const optionsKey = JSON.stringify(['messages-display-options', serverUrl, activeOrgId, currentUserId]);
  type Options = { sort?: ChannelOrder; filter?: MessagesFilter; days?: number };
  const savedOptions = useMemo(() => cached<Options>(optionsKey) ?? {}, [optionsKey]);
  const [updatedOptions, setUpdatedOptions] = useState<{ key: string; options: Options }>();
  const options = updatedOptions?.key === optionsKey ? updatedOptions.options : savedOptions;
  const changeOptions = (change: Partial<Options>) => {
    const next = { ...options, ...change };
    saveSnapshot(optionsKey, next);
    setUpdatedOptions({ key: optionsKey, options: next });
  };
  const filter = options.filter ?? 'all';
  const order = options.sort ?? 'alpha';
  const activeDays = options.days ?? 30;
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (filter !== 'active') return;
    const now = Date.now();
    const next = channels.reduce((soonest, ch) => {
      const expiry = activeUntil(ch.lastMessageAt, activeDays);
      return expiry > now ? Math.min(soonest, expiry) : soonest;
    }, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setClock(n => n + 1), Math.min(next - now, 2147483647));
    return () => clearTimeout(timer);
  }, [filter, channels, activeDays, clock]);
  const displayKey = JSON.stringify(['messages-section-count', serverUrl, activeOrgId, currentUserId]);
  const persistedCount = useMemo(() => cached<number>(displayKey) ?? 5, [displayKey]);
  const [choice, setChoice] = useState<{ scope: string; count: number }>();
  const preview = filter === 'active' ? 0 : choice?.scope === displayKey ? choice.count : persistedCount;
  const setPreview = (count: number) => {
    saveSnapshot(displayKey, count);
    setChoice({ scope: displayKey, count });
  };
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const busy = useRef(false);
  const [form, setForm] = useState<'menu' | 'channel' | 'dm' | null>(null);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [channelType, setChannelType] = useState<'ongoing' | 'temporary'>('ongoing');
  const [visibility, setVisibility] = useState<'private' | 'public'>('public');
  const [duration, setDuration] = useState(604800);
  const [query, setQuery] = useState('');
  const visible = useMemo(() => orderChannels(channels.filter(ch => {
    if (ch.archived) return false;
    if (filter === 'active') return activeUntil(ch.lastMessageAt, activeDays) > Date.now();
    if (filter === 'unread') return visibleUnread(ch);
    if (filter === 'channels') return ch.kind !== 'dm';
    if (filter === 'dms') return ch.kind === 'dm';
    return true;
  }), order), [channels, filter, activeDays, order, clock]);
  const team = useMemo(() => visible.filter((ch) => !ch.starred && !ch.groupId && ch.kind !== 'dm'), [visible]);
  const direct = useMemo(() => visible.filter((ch) => !ch.starred && !ch.groupId && ch.kind === 'dm'), [visible]);
  const categories = useMemo<HomeCategory[]>(() => {
    const list: HomeCategory[] = [];
    const starred = visible.filter((ch) => ch.starred);
    if (starred.length) {
      list.push({ id: 'starred', label: '星标', items: starred });
    }
    for (const group of sidebarGroups) {
      const items = visible.filter((ch) => !ch.starred && ch.groupId === group.id);
      if (items.length) {
        list.push({ id: group.id, label: group.name, items });
      }
    }
    if (filter !== 'dms' && (filter === 'all' || team.length > 0)) {
      list.push({ id: 'team', label: '团队', items: team, empty: !isLoading ? '暂无频道' : undefined });
    }
    if (filter !== 'channels' && (filter === 'all' || direct.length > 0)) {
      list.push({ id: 'dm', label: '私聊', items: direct, empty: !isLoading ? '暂无私聊' : undefined });
    }
    return list;
  }, [direct, filter, isLoading, sidebarGroups, team, visible]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const activeCategory = useMemo(
    () => categories.find((cat) => cat.id === selectedCategoryId) ?? categories[0] ?? null,
    [categories, selectedCategoryId],
  );
  const [loadedCount, setLoadedCount] = useState(PAGE_SIZE);
  const listRef = useRef<FlatList<Channel>>(null);
  const activeCategoryId = activeCategory?.id ?? '';
  useEffect(() => {
    setLoadedCount(PAGE_SIZE);
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [activeCategoryId, filter, order]);
  const activeItems = activeCategory?.items ?? [];
  const pagedItems = useMemo(() => activeItems.slice(0, loadedCount), [activeItems, loadedCount]);
  const hasMore = loadedCount < activeItems.length;
  const loadMore = () => {
    if (hasMore) {
      setLoadedCount((prev) => Math.min(prev + PAGE_SIZE, activeItems.length));
    }
  };
  const pinnedChannels = useMemo(() => visible.filter((ch) => ch.pinned), [visible]);
  const people = participants.filter(
    (p) => !p.archived && p.id !== currentUserId && p.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const close = () => {
    if (!busy.current) setForm(null);
  };
  async function openCreated(create: () => Promise<{ channel: Channel }>) {
    if (busy.current) return;
    busy.current = true;
    setCreating(true);
    try {
      const { channel } = await create();
      if (!mounted.current) return;
      upsertChannel(channel);
      setForm(null);
      setName('');
      setTopic('');
      setQuery('');
      // Opening the created resource succeeds independently of refreshing the home list.
      router.push({ pathname: '/channel/[id]', params: { id: channel.id } });
      void refreshBootstrap().catch(() => {});
    } catch (e) {
      if (mounted.current) toast(`无法打开会话：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      busy.current = false;
      if (mounted.current) setCreating(false);
    }
  }
  function openDirect(p: Participant) {
    if (client)
      void openCreated(() =>
        client.openDm({ userId: currentUserId, targetId: p.id, targetRole: p.role, targetName: p.name }),
      );
  }
  function conversationLabel(ch: Channel) {
    const keys = ch.dmKey?.split('|') ?? [];
    const person =
      ch.kind === 'dm' && keys.length <= 2
        ? participants.find(
            (p) => p.id !== currentUserId && keys.includes((p.role === 'agent' ? 'a:' : 'u:') + p.id),
          )
        : undefined;
    const label = groupDmLabel(ch.dmKey, currentUserId, participants) || person?.name || (ch.kind === 'dm' ? ch.topic || ch.name : ch.name);
    return { person, label };
  }
  function row(ch: Channel, beforeOpen?: () => void) {
    const { person, label } = conversationLabel(ch);
    const hasUnread = visibleUnread(ch);
    return (
      <Pressable
        key={ch.id}
        testID={'channel-row-' + ch.name}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => {
          beforeOpen?.();
          router.push({ pathname: '/channel/[id]', params: { id: ch.id } });
        }}
        style={({ pressed }) => [
          styles.channel,
          pressed && { backgroundColor: colors.surfaceContainerLow },
        ]}
      >
        {ch.kind === 'dm' ? (
          <BuzzAvatar size={28} name={label} uri={person?.avatarUrl} isAgent={person?.role === 'agent'} />
        ) : (
          <View
            style={[
              styles.channelIconBadge,
              {
                backgroundColor: hasUnread ? colors.primaryContainer : colors.surfaceContainerLow,
              },
            ]}
          >
            {ch.visibility === 'private' ? (
              <Ionicons
                name="lock-closed-outline"
                size={15}
                color={hasUnread ? colors.primary : colors.onSurfaceVariant}
              />
            ) : (
              <Text
                style={[
                  styles.hash,
                  { color: hasUnread ? colors.primary : colors.onSurfaceVariant },
                ]}
              >
                #
              </Text>
            )}
          </View>
        )}
        <Text
          numberOfLines={1}
          style={[
            buzzTypography.body,
            styles.channelText,
            {
              color: ch.muted ? colors.onSurfaceVariant : colors.onSurface,
              fontWeight: hasUnread ? '600' : '400',
            },
          ]}
        >
          {label}
        </Text>
        {!!ch.mentionCount && (
          <View style={[styles.mentionPill, { backgroundColor: colors.primaryContainer }]}>
            <Text style={[buzzTypography.micro, { color: colors.primary }]}>@{ch.mentionCount}</Text>
          </View>
        )}
        {ch.muted && <Ionicons name="volume-mute-outline" size={15} color={colors.onSurfaceVariant} />}
        <BuzzCountBadge count={unreadCount(ch)} />
      </Pressable>
    );
  }
  async function refresh() {
    setRefreshing(true);
    try {
      await refreshBootstrap();
    } finally {
      setRefreshing(false);
    }
  }
  let notice: string | undefined;
  if (error && channels.length) notice = wsState === 'open' ? '同步暂时不可用' : '离线 · 显示已缓存的内容';
  else if (wsState === 'reconnecting') notice = '实时连接已断开，正在重连';
  const [focusedField, setFocusedField] = useState<'name' | 'topic' | 'search' | null>(null);
  const fieldStyle = (key: 'name' | 'topic' | 'search') => [
    styles.input,
    {
      backgroundColor: colors.surfaceContainerLowest,
      borderColor: focusedField === key ? colors.primary : colors.outline,
      color: colors.onSurface,
    },
  ];
  return (
    <SafeAreaView edges={['top']} style={[styles.root, { backgroundColor: colors.surface }]}>
      <WorkspaceHeader
        filter={filter}
        selectFilter={value => changeOptions({ filter: value })}
        order={order}
        selectOrder={value => changeOptions({ sort: value })}
        activeDays={activeDays}
        selectDays={value => changeOptions({ days: value })}
        preview={preview}
        selectPreview={setPreview}
      />
      {categories.length > 0 && (
        <View style={styles.categoryBar}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.categoryStrip}
          >
            {categories.map((cat) => {
              const selected = cat.id === activeCategory?.id;
              const catUnread = !selected && cat.items.some((ch) => visibleUnread(ch));
              return (
                <NavigationGlass
                  key={cat.id}
                  appearance={mode}
                  fallbackColor={selected ? colors.primary : colors.surfaceContainerLowest}
                >
                  <Pressable
                    accessibilityRole="tab"
                    accessibilityLabel={cat.label}
                    accessibilityState={{ selected }}
                    testID={'section-' + cat.id}
                    onPress={() => setSelectedCategoryId(cat.id)}
                    style={({ pressed }) => [
                      styles.categoryPill,
                      selected && { backgroundColor: colors.primary },
                      Platform.OS !== 'ios' && {
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: selected ? colors.primary : colors.outlineVariant,
                        opacity: pressed ? 0.72 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        buzzTypography.caption,
                        {
                          color: selected ? colors.onPrimary : colors.onSurface,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {cat.label}
                    </Text>
                    {catUnread && (
                      <View
                        style={[styles.categoryUnreadDot, { backgroundColor: colors.primary }]}
                      />
                    )}
                  </Pressable>
                </NavigationGlass>
              );
            })}
          </ScrollView>
        </View>
      )}
      <FlatList
        ref={listRef}
        data={pagedItems}
        keyExtractor={(ch) => ch.id}
        renderItem={({ item }) => <>{row(item)}</>}
        contentContainerStyle={styles.sections}
        onEndReached={loadMore}
        onEndReachedThreshold={0.35}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
        ListHeaderComponent={
          <>
            {error && !channels.length && (
              <Pressable onPress={() => router.push('/connect')} style={styles.section}>
                <Text style={{ color: colors.error }}>连接失败（{serverUrl}）</Text>
                <Text style={{ color: colors.onSurfaceVariant }}>{error} · 点击切换服务器</Text>
              </Pressable>
            )}
            {pinnedChannels.length > 0 && (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.pinnedStrip}
              >
                {pinnedChannels.map(ch => {
                  const { label, person } = conversationLabel(ch);
                  return (
                    <Pressable
                      key={ch.id}
                      accessibilityRole="button"
                      accessibilityLabel={'置顶会话，' + label}
                      onPress={() => router.push({ pathname: '/channel/[id]', params: { id: ch.id } })}
                      onLongPress={() => router.push({ pathname: '/channel/details/[id]', params: { id: ch.id } })}
                      style={({ pressed }) => [
                        styles.pinnedCard,
                        {
                          backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
                          borderColor: colors.outlineVariant,
                        },
                      ]}
                    >
                      <BuzzAvatar size={44} name={label} uri={person?.avatarUrl} isAgent={person?.role === 'agent'} />
                      <Text numberOfLines={1} style={[buzzTypography.caption, { color: colors.onSurface, textAlign: 'center' }]}>
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </>
        }
        ListEmptyComponent={
          !isLoading ? (
            <Text style={[styles.emptyLabel, { color: colors.onSurfaceVariant }]}>
              {activeCategory?.empty ?? (filter !== 'all' ? '没有符合条件的会话' : '暂无会话')}
            </Text>
          ) : null
        }
        ListFooterComponent={
          hasMore ? (
            <Text style={[buzzTypography.caption, styles.loadMoreHint, { color: colors.onSurfaceVariant }]}>
              上滑加载更多（{pagedItems.length}/{activeItems.length}）
            </Text>
          ) : null
        }
      />
      {notice && (
        <Pressable
          accessibilityRole="button"
          onPress={() => router.push('/connect')}
          style={[
            styles.notice,
            { bottom: Math.max(8, insets.bottom) + 60, backgroundColor: colors.surfaceContainerHigh },
          ]}
        >
          <Text accessibilityLiveRegion="polite" style={{ color: colors.onSurfaceVariant }}>
            {notice}
          </Text>
        </Pressable>
      )}
      <WorkspaceDock menuOpen={form === 'menu'} onCreate={() => setForm('menu')} />
      {form === 'menu' && (
        <WorkspaceMenu
          position="bottom"
          close={close}
          items={[
            {
              label: '新建频道',
              icon: 'grid-outline',
              onPress: () => {
                setName('');
                setTopic('');
                setChannelType('ongoing');
                setDuration(604800);
                setVisibility('public');
                setForm('channel');
              },
              id: 'new-channel',
            },
            {
              label: '新建私聊',
              icon: 'person-circle-outline',
              onPress: () => {
                setQuery('');
                setForm('dm');
              },
              id: 'new-dm',
            },
          ]}
        />
      )}
      {(form === 'channel' || form === 'dm') && (
        <BuzzPageModal
          visible
          onClose={close}
          title={form === 'channel' ? '新建频道' : '新建私聊'}
          surfaceColor={colors.surface}
          keyboardAvoiding
          headerBorder
          rightAction={
            form === 'channel' ? (
              <Pressable
                testID="create-channel-submit"
                accessibilityRole="button"
                disabled={creating || !name.trim() || !client}
                style={({ pressed }) => [
                  styles.submitPill,
                  {
                    backgroundColor: colors.primary,
                    opacity: creating || !name.trim() || !client ? 0.35 : pressed ? 0.8 : 1,
                  },
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  if (client) {
                    void openCreated(() =>
                      client.createChannel({
                        name: name.trim(),
                        topic: topic.trim() || undefined,
                        userId: currentUserId,
                        visibility, ttlSeconds: channelType === 'temporary' ? duration : undefined,
                      }),
                    );
                  }
                }}
              >
                <Text
                  style={{
                    color: colors.onPrimary,
                    fontSize: 14,
                    fontWeight: '600',
                  }}
                >
                  创建
                </Text>
              </Pressable>
            ) : undefined
          }
        >
          <ScrollView contentContainerStyle={styles.formBody} keyboardShouldPersistTaps="handled">
                {form === 'channel' ? (
                  <>
                    <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>名称</Text>
                    <TextInput
                      testID="new-channel-name"
                      autoFocus
                      value={name}
                      onChangeText={setName}
                      onFocus={() => setFocusedField('name')}
                      onBlur={() => setFocusedField(null)}
                      placeholder="频道名称"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={fieldStyle('name')}
                    />
                    <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>说明（选填）</Text>
                    <TextInput
                      value={topic}
                      onChangeText={setTopic}
                      onFocus={() => setFocusedField('topic')}
                      onBlur={() => setFocusedField(null)}
                      placeholder="频道用途"
                      placeholderTextColor={colors.onSurfaceVariant}
                      multiline
                      style={[fieldStyle('topic'), { minHeight: 78, textAlignVertical: 'top' }]}
                    />
                    <View
                      style={[
                        styles.defaults,
                        {
                          backgroundColor: colors.surfaceContainerLowest,
                          borderColor: colors.outline,
                        },
                      ]}
                    >
                      <CreationChoice id="create-channel-type" label="频道类型" value={channelType} disabled={creating}
                        options={[{ value: 'ongoing', label: '常规' }, { value: 'temporary', label: '临时' }]} select={setChannelType} />
                      {channelType === 'temporary' && <CreationChoice id="create-channel-ttl" label="有效期" value={duration}
                        options={channelDurations} select={setDuration} disabled={creating} />}
                      <CreationChoice id="create-channel-visibility" label="可见性" value={visibility} disabled={creating}
                        options={[{ value: 'public', label: '公开' }, { value: 'private', label: '私密' }]} select={setVisibility} />
                    </View>
                  </>
                ) : (
                  <>
                    <TextInput
                      autoFocus
                      testID="dm-recipient-search"
                      value={query}
                      onChangeText={setQuery}
                      onFocus={() => setFocusedField('search')}
                      onBlur={() => setFocusedField(null)}
                      placeholder="搜索联系人"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={[fieldStyle('search'), { marginTop: 12, marginBottom: 8 }]}
                    />
                    {people.map((p) => (
                      <Pressable
                        key={p.role + p.id}
                        disabled={creating}
                        accessibilityRole="button"
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          openDirect(p);
                        }}
                        style={({ pressed }) => [
                          styles.recipient,
                          pressed && { backgroundColor: colors.surfaceContainerHigh },
                        ]}
                      >
                        <BuzzAvatar name={p.name} uri={p.avatarUrl} size={36} isAgent={p.role === 'agent'} />
                        <Text style={{ color: colors.onSurface, fontSize: 16 }}>{p.name}</Text>
                      </Pressable>
                    ))}
                    {!people.length && (
                      <Text style={{ color: colors.onSurfaceVariant, paddingHorizontal: 4, paddingTop: 12 }}>没有匹配的联系人</Text>
                    )}
                  </>
                )}
          </ScrollView>
        </BuzzPageModal>
      )}
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  categoryBar: {
    marginTop: -4,
    marginBottom: -2,
  },
  categoryStrip: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 8,
    alignItems: 'center',
  },
  categoryPill: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  categoryUnreadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  sections: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 120 },
  section: { marginBottom: 14 },
  emptyLabel: { fontSize: 14, paddingVertical: 16, paddingHorizontal: 10 },
  loadMoreHint: { textAlign: 'center', paddingVertical: 14 },
  channel: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingHorizontal: 10,
    borderRadius: buzzRadii.md,
  },
  channelIconBadge: {
    width: 28,
    height: 28,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hash: { fontSize: 16, fontWeight: '700', textAlign: 'center' },
  channelText: { flex: 1 },
  mentionPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: buzzRadii.pill,
  },
  pinnedStrip: {
    paddingHorizontal: 6,
    paddingBottom: 14,
    gap: 10,
  },
  pinnedCard: {
    width: 82,
    alignItems: 'center',
    gap: 6,
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: buzzRadii.card,
    borderWidth: StyleSheet.hairlineWidth,
  },
  notice: {
    position: 'absolute',
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingVertical: 6,
    borderRadius: 20,
  },
  formBar: {
    minHeight: 54,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  barButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  submitPill: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  formBody: { paddingHorizontal: 18, paddingBottom: 28 },
  input: {
    fontSize: 16,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  fieldLabel: { fontSize: 14, fontWeight: '600', marginTop: 14, marginBottom: 7 },
  defaults: {
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    marginTop: 22,
  },
  recipient: {
    minHeight: 54,
    paddingHorizontal: 10,
    borderRadius: buzzRadii.md,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});
