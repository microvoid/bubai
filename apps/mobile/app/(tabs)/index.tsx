import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Modal,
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
import { Ionicons } from '@expo/vector-icons';
import { groupDmLabel, type Channel, type Participant } from '@buzz-botmux/chat-client';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzCountBadge } from '@/components/BuzzComponents';
import { WorkspaceDock, WorkspaceHeader, type MessagesFilter } from '@/components/WorkspaceControls';
import { channelDurations, CreationChoice } from '@/components/CreationChoice';
import { SoloCreation } from '@/components/SoloCreation';
import { useSolo } from '@/store/useSolo';
import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import { useBubai } from '@/store/BubaiProvider';
import { activeUntil, orderChannels, type ChannelOrder } from '@/services/activityViews';
import { cached, saveSnapshot } from '@/store/localTimeline';
import { unreadCount, visibleUnread } from '@/store/unread';
import { useBuzzTheme } from '@/theme/ThemeProvider';

function HomeSection({
  id,
  title,
  empty,
  scope,
  items,
  preview,
  row,
}: {
  id: string;
  title: string;
  empty?: string;
  scope: string;
  items: Channel[];
  preview: number;
  row: (ch: Channel, beforeOpen?: () => void) => React.ReactNode;
}) {
  const collapseKey = JSON.stringify(['messages-section-collapsed', scope, id]);
  const persisted = useMemo(() => cached<boolean>(collapseKey) ?? false, [collapseKey]);
  const [toggled, setToggled] = useState<{ key: string; collapsed: boolean }>();
  const expanded = !(toggled?.key === collapseKey ? toggled.collapsed : persisted);
  function toggle() {
    saveSnapshot(collapseKey, expanded);
    setToggled({ key: collapseKey, collapsed: expanded });
  }
  const [showAll, setShowAll] = useState(false);
  const { colors } = useBuzzTheme();
  const close = () => setShowAll(false);
  const displayed = preview ? items.slice(0, preview) : items;
  return (
    <View style={styles.section}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        testID={'section-' + id}
        accessibilityState={{ expanded }}
        onPress={toggle}
        style={styles.sectionHeader}
      >
        <Text style={[styles.sectionTitle, { color: colors.onSurface }]}>{title}</Text>
        {!expanded && <Ionicons name="chevron-forward" size={12} color={colors.onSurfaceVariant} />}
      </Pressable>
      {expanded && (
        <>
          {!items.length && empty && (
            <Text style={[styles.emptyLabel, { color: colors.onSurfaceVariant }]}>{empty}</Text>
          )}
          {displayed.map((ch) => row(ch))}
          {displayed.length < items.length && (
            <Pressable
              accessibilityRole="button"
              testID={'section-all-' + id}
              onPress={() => setShowAll(true)}
              style={styles.channel}
            >
              <Text style={{ fontSize: 14, color: colors.onSurfaceVariant }}>查看全部</Text>
              <Ionicons name="chevron-forward" size={14} color={colors.onSurfaceVariant} />
            </Pressable>
          )}
        </>
      )}
      {showAll && (
        <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }}>
            <View style={styles.formBar}>
              <Pressable
                accessibilityLabel="关闭"
                accessibilityRole="button"
                onPress={close}
                style={styles.barButton}
              >
                <Ionicons name="close" size={22} color={colors.onSurface} />
              </Pressable>
              <Text
                accessibilityRole="header"
                style={{ color: colors.onSurface, fontSize: 18, fontWeight: '600' }}
              >
                {title}
              </Text>
              <View style={{ width: 44 }} />
            </View>
            <ScrollView contentContainerStyle={styles.sections}>
              {items.map((ch) => row(ch, close))}
            </ScrollView>
          </SafeAreaView>
        </Modal>
      )}
    </View>
  );
}

export default function MessagesScreen() {
  const { serverUrl, currentUserId, activeOrgId } = useBubai();
  return <WorkspaceMessages key={JSON.stringify([serverUrl, currentUserId, activeOrgId])} />;
}

function WorkspaceMessages() {
  const directory = useSolo();
  const workspaces = directory.data?.workspaces ?? [];
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useBuzzTheme();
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
  const [form, setForm] = useState<'menu' | 'channel' | 'dm' | 'solo' | 'workspace' | null>(null);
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
  const soloKey = 'u:' + currentUserId + '|u:' + currentUserId;
  const personal = visible.filter(ch => !ch.starred && !ch.groupId && (ch.soloAgentId || (ch.kind === 'dm' && ch.dmKey === soloKey)));
  const solo = personal.filter(ch => !ch.soloWorkspaceId || !workspaces.some(item => item.id === ch.soloWorkspaceId));
  const team = visible.filter((ch) => !ch.starred && !ch.groupId && ch.kind !== 'dm' && !ch.soloAgentId);
  const direct = visible.filter(
    (ch) => !ch.starred && !ch.groupId && ch.kind === 'dm' && ch.dmKey !== soloKey,
  );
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
      setForm(null);
      setName('');
      setTopic('');
      setQuery('');
      // Opening the created resource succeeds independently of refreshing the home list.
      router.push({ pathname: '/channel/[id]', params: { id: channel.id } });
      void refreshBootstrap().catch(() => {});
    } catch (e) {
      if (mounted.current) Alert.alert('无法打开会话', e instanceof Error ? e.message : String(e));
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
        style={styles.channel}
      >
        {ch.kind === 'dm' ? (
          <BuzzAvatar size={21} name={label} uri={person?.avatarUrl} isAgent={person?.role === 'agent'} />
        ) : ch.soloAgentId || ch.visibility === 'private' ? (
          <Ionicons name={ch.soloAgentId ? 'chatbubble-outline' : 'lock-closed-outline'} size={20} color={colors.onSurface} />
        ) : (
          <Text style={[styles.hash, { color: colors.onSurface }]}>#</Text>
        )}
        <Text
          numberOfLines={1}
          style={[
            styles.channelText,
            {
              color: ch.muted ? colors.onSurfaceVariant : colors.onSurface,
              fontWeight: visibleUnread(ch) ? '700' : '400',
            },
          ]}
        >
          {label}
        </Text>
        {!!ch.mentionCount && <Text style={{ color: colors.primary }}>@{ch.mentionCount}</Text>}
        {ch.muted && <Ionicons name="volume-mute-outline" size={15} color={colors.onSurfaceVariant} />}
        <BuzzCountBadge count={unreadCount(ch)} />
      </Pressable>
    );
  }
  async function refresh() {
    setRefreshing(true);
    try {
      await Promise.all([refreshBootstrap(), ...(directory.isEnabled ? [directory.refetch()] : [])]);
    } finally {
      setRefreshing(false);
    }
  }
  let notice: string | undefined;
  if (error && channels.length) notice = wsState === 'open' ? '同步暂时不可用' : '离线 · 显示已缓存的内容';
  else if (wsState === 'reconnecting') notice = '实时连接已断开，正在重连';
  const field = [styles.input, { backgroundColor: colors.surfaceContainerHigh, color: colors.onSurface }];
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
      <ScrollView
        contentContainerStyle={styles.sections}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {error && !channels.length && (
          <Pressable onPress={() => router.push('/connect')} style={styles.section}>
            <Text style={{ color: colors.error }}>连接失败（{serverUrl}）</Text>
            <Text style={{ color: colors.onSurfaceVariant }}>{error} · 点击切换服务器</Text>
          </Pressable>
        )}
        {visible.some(ch => ch.pinned) && <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'space-around' }}>
          {visible.filter(ch => ch.pinned).map(ch => {
            const { label, person } = conversationLabel(ch);
            return <Pressable key={ch.id} accessibilityRole="button" accessibilityLabel={'置顶会话，' + label}
              onPress={() => router.push({ pathname: '/channel/[id]', params: { id: ch.id } })}
              onLongPress={() => router.push({ pathname: '/channel/details/[id]', params: { id: ch.id } })}
              style={{ width: '31%', alignItems: 'center', gap: 6, paddingVertical: 8 }}>
              <BuzzAvatar size={46} name={label} uri={person?.avatarUrl} isAgent={person?.role === 'agent'} />
              <Text numberOfLines={2} style={{ fontSize: 12, color: colors.onSurfaceVariant, textAlign: 'center' }}>{label}</Text>
            </Pressable>;
          })}
        </View>}
        {(filter === 'all' || solo.length > 0) && (
          <HomeSection
            scope={displayKey}
            id="solo"
            title="个人"
            empty={!isLoading ? '还没有聊天' : undefined}
            items={solo}
            row={row}
            preview={preview}
          />
        )}
        {workspaces.map(workspace => {
          const items = personal.filter(ch => ch.soloWorkspaceId === workspace.id);
          if (filter !== 'all' && !items.length) return null;
          return <HomeSection key={workspace.id} scope={displayKey} id={'solo-' + workspace.id}
            title={workspace.name} empty="还没有聊天" items={items} row={row} preview={preview} />;
        })}
        {visible.some((ch) => ch.starred) && (
          <HomeSection
            scope={displayKey}
            id="starred"
            title="星标"
            items={visible.filter((ch) => ch.starred)}
            row={row}
            preview={preview}
          />
        )}
        {sidebarGroups.map((group) => {
          const items = visible.filter((ch) => !ch.starred && ch.groupId === group.id);
          return items.length ? (
            <HomeSection
              scope={displayKey}
              key={group.id}
              id={group.id}
              title={group.name}
              items={items}
              preview={preview}
              row={row}
            />
          ) : null;
        })}
        {filter !== 'dms' && (filter === 'all' || team.length > 0) && (
          <HomeSection
            scope={displayKey}
            id="team"
            title="团队"
            empty={!isLoading ? '暂无频道' : undefined}
            items={team}
            preview={preview}
            row={row}
          />
        )}
        {filter !== 'channels' && (filter === 'all' || direct.length > 0) && (
          <HomeSection
            scope={displayKey}
            id="dm"
            title="私聊"
            empty={!isLoading ? '暂无私聊' : undefined}
            items={direct}
            preview={preview}
            row={row}
          />
        )}
        {filter !== 'all' && !visible.length && !isLoading && (
          <Text style={[styles.emptyLabel, { color: colors.onSurfaceVariant }]}>没有符合条件的会话</Text>
        )}
      </ScrollView>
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
              label: '新聊天',
              icon: 'chatbubble-ellipses-outline',
              onPress: () => setForm('solo'),
              id: 'new-solo',
            },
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
            {
              label: '新建工作区',
              icon: 'folder-outline',
              onPress: () => setForm('workspace'),
              id: 'new-workspace',
            },
          ]}
        />
      )}
      {(form === 'workspace' || form === 'solo') && (
        <SoloCreation kind={form} close={close} openChat={id => {
          setForm(null);
          router.push({ pathname: '/channel/[id]', params: { id } });
          void refreshBootstrap().catch(() => {});
        }} />
      )}
      {(form === 'channel' || form === 'dm') && (
        <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={close}>
          <SafeAreaView
            style={[styles.root, { backgroundColor: colors.surfaceContainer }]}
            edges={['top', 'bottom']}
          >
            <KeyboardAvoidingView
              style={styles.root}
              behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
              <View style={styles.formBar}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭"
                  style={styles.barButton}
                  onPress={close}
                >
                  <Ionicons name="close" size={22} color={colors.onSurface} />
                </Pressable>
                <Text style={{ fontSize: 16, fontWeight: '600', color: colors.onSurface }}>
                  {form === 'channel' ? '新建频道' : '新建私聊'}
                </Text>
                {form === 'channel' ? (
                  <Pressable
                    testID="create-channel-submit"
                    accessibilityRole="button"
                    disabled={creating || !name.trim() || !client}
                    style={styles.barButton}
                    onPress={() =>
                      client &&
                      void openCreated(() =>
                        client.createChannel({
                          name: name.trim(),
                          topic: topic.trim() || undefined,
                          userId: currentUserId,
                          visibility, ttlSeconds: channelType === 'temporary' ? duration : undefined,
                        }),
                      )
                    }
                  >
                    <Text
                      style={{
                        color: colors.onSurface,
                        opacity: creating || !name.trim() || !client ? 0.4 : 1,
                      }}
                    >
                      创建
                    </Text>
                  </Pressable>
                ) : (
                  <View style={styles.barButton} />
                )}
              </View>
              <ScrollView contentContainerStyle={styles.formBody} keyboardShouldPersistTaps="handled">
                {form === 'channel' ? (
                  <>
                    <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>名称</Text>
                    <TextInput
                      testID="new-channel-name"
                      autoFocus
                      value={name}
                      onChangeText={setName}
                      placeholder="频道名称"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={field}
                    />
                    <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>说明（选填）</Text>
                    <TextInput
                      value={topic}
                      onChangeText={setTopic}
                      placeholder="频道用途"
                      placeholderTextColor={colors.onSurfaceVariant}
                      multiline
                      style={[field, { minHeight: 78, textAlignVertical: 'top' }]}
                    />
                    <View style={[styles.defaults, { backgroundColor: colors.surfaceContainerHigh }]}>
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
                      placeholder="搜索联系人"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={field}
                    />
                    {people.map((p) => (
                      <Pressable
                        key={p.role + p.id}
                        disabled={creating}
                        accessibilityRole="button"
                        onPress={() => openDirect(p)}
                        style={styles.recipient}
                      >
                        <BuzzAvatar name={p.name} uri={p.avatarUrl} size={36} isAgent={p.role === 'agent'} />
                        <Text style={{ color: colors.onSurface, fontSize: 16 }}>{p.name}</Text>
                      </Pressable>
                    ))}
                    {!people.length && (
                      <Text style={{ color: colors.onSurfaceVariant }}>没有匹配的联系人</Text>
                    )}
                  </>
                )}
              </ScrollView>
            </KeyboardAvoidingView>
          </SafeAreaView>
        </Modal>
      )}
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  sections: { paddingHorizontal: 16, paddingTop: 5, paddingBottom: 110 },
  section: { marginBottom: 12 },
  sectionHeader: {
    minHeight: 42,
    alignSelf: 'stretch',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  sectionTitle: { fontSize: 16, fontWeight: '600' },
  emptyLabel: { fontSize: 14, paddingVertical: 6 },
  channel: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 2 },
  hash: { width: 21, fontSize: 21, textAlign: 'center' },
  channelText: { fontSize: 16, flex: 1 },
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
  formBody: { paddingHorizontal: 18, paddingBottom: 28 },
  input: { fontSize: 16, borderRadius: 13, paddingHorizontal: 14, paddingVertical: 12 },
  fieldLabel: { fontSize: 14, fontWeight: '600', marginTop: 14, marginBottom: 7 },
  defaults: { borderRadius: 15, paddingHorizontal: 14, marginTop: 26 },
  recipient: { minHeight: 55, flexDirection: 'row', alignItems: 'center', gap: 12 },
});
