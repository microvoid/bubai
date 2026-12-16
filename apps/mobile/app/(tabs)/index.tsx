import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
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
import { buzzRadii, buzzTypography } from '@bubai/design-tokens';
import { groupDmLabel, type Channel, type Participant } from '@bubai/chat-client';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzCountBadge } from '@/components/BuzzComponents';
import { BuzzPageModal } from '@/components/BuzzPageModal';
import { NavigationGlass } from '@/components/NavigationGlass';
import { useToast } from '@/components/CopyFeedback';
import { WorkspaceDock, WorkspaceHeader, type MessagesFilter } from '@/components/WorkspaceControls';
import { channelDurations, CreationChoice } from '@/components/CreationChoice';
import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannels,
  useBubaiParticipantMap,
  useBubaiParticipants,
  useBubaiSidebarGroups,
  useBubaiStatus,
  useBubaiWsState,
} from '@/store/BubaiProvider';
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

function resolveConversationMeta(
  ch: Channel,
  currentUserId: string,
  participantMap: ReadonlyMap<string, Participant>,
  participants: Participant[],
): { person: Participant | undefined; label: string } {
  if (ch.kind !== 'dm') {
    return { person: undefined, label: ch.name };
  }
  const keys = ch.dmKey ? ch.dmKey.split('|') : [];
  let person: Participant | undefined;
  if (keys.length <= 2) {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key.length <= 2) continue;
      const prefix = key.slice(0, 2);
      if (prefix !== 'a:' && prefix !== 'u:') continue;
      const id = key.slice(2);
      if (id === currentUserId) continue;
      const candidate = participantMap.get(id);
      if (
        candidate &&
        ((prefix === 'a:' && candidate.role === 'agent') ||
          (prefix === 'u:' && candidate.role !== 'agent'))
      ) {
        person = candidate;
        break;
      }
    }
  }
  const groupLabel = keys.length > 2 ? groupDmLabel(ch.dmKey, currentUserId, participants) : '';
  const label = groupLabel || person?.name || ch.topic || ch.name;
  return { person, label };
}

interface ChannelListRowProps {
  channel: Channel;
  currentUserId: string;
  participantMap: ReadonlyMap<string, Participant>;
  participants: Participant[];
  onOpenChannel: (channelId: string) => void;
}

const ChannelListRow = React.memo(function ChannelListRow({
  channel: ch,
  currentUserId,
  participantMap,
  participants,
  onOpenChannel,
}: ChannelListRowProps) {
  const { colors } = useBuzzTheme();
  const { person, label } = resolveConversationMeta(ch, currentUserId, participantMap, participants);
  const hasUnread = visibleUnread(ch);
  const handlePress = useCallback(() => {
    onOpenChannel(ch.id);
  }, [ch.id, onOpenChannel]);

  return (
    <Pressable
      testID={'channel-row-' + ch.name}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.channel,
        hasUnread && {
          backgroundColor: colors.surfaceContainerLow,
        },
        pressed && {
          backgroundColor: hasUnread ? colors.surfaceContainer : colors.surfaceContainerLow,
        },
      ]}
    >
      {ch.kind === 'dm' ? (
        <BuzzAvatar size={28} name={label} uri={person?.avatarUrl} isAgent={person?.role === 'agent'} />
      ) : (
        <View
          style={[
            styles.channelIconBadge,
            {
              backgroundColor: hasUnread ? colors.primary : colors.surfaceContainerLow,
              borderColor: hasUnread ? colors.primary : colors.outlineVariant,
            },
          ]}
        >
          {ch.visibility === 'private' ? (
            <Ionicons
              name="lock-closed-outline"
              size={14}
              color={hasUnread ? colors.onPrimary : colors.onSurfaceVariant}
            />
          ) : (
            <Text
              style={[
                styles.hash,
                { color: hasUnread ? colors.onPrimary : colors.onSurfaceVariant },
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
        <View
          style={[
            styles.mentionPill,
            {
              backgroundColor: colors.primaryContainer,
              borderColor: colors.outlineVariant,
            },
          ]}
        >
          <Text style={[buzzTypography.micro, styles.tabularNums, { color: colors.onPrimaryContainer }]}>
            @{ch.mentionCount}
          </Text>
        </View>
      )}
      {ch.muted && <Ionicons name="volume-mute-outline" size={15} color={colors.onSurfaceVariant} />}
      <BuzzCountBadge count={unreadCount(ch)} />
    </Pressable>
  );
});

const CreateChannelModal = React.memo(function CreateChannelModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (channel: Channel) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const { currentUserId } = useBubaiAuth();
  const { client } = useBubaiActions();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = useRef(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [channelType, setChannelType] = useState<'ongoing' | 'temporary'>('ongoing');
  const [visibility, setVisibility] = useState<'private' | 'public'>('public');
  const [duration, setDuration] = useState(604800);
  const [focusedField, setFocusedField] = useState<'name' | 'topic' | null>(null);

  const handleClose = useCallback(() => {
    if (!busy.current) onClose();
  }, [onClose]);

  const fieldStyle = (key: 'name' | 'topic') => [
    styles.input,
    {
      backgroundColor: colors.surfaceContainerLowest,
      borderColor: focusedField === key ? colors.primary : colors.outline,
      color: colors.onSurface,
    },
  ];

  const handleSubmit = async () => {
    if (!client || busy.current || !name.trim()) return;
    void Haptics.selectionAsync().catch(() => {});
    busy.current = true;
    setCreating(true);
    try {
      const { channel } = await client.createChannel({
        name: name.trim(),
        topic: topic.trim() || undefined,
        userId: currentUserId,
        visibility,
        ttlSeconds: channelType === 'temporary' ? duration : undefined,
      });
      if (!mounted.current) return;
      onCreated(channel);
    } catch (e) {
      if (mounted.current) {
        toast(
          t('chat:channel.openConversationFailed', {
            defaultValue: 'Unable to open conversation: {message}',
            message: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    } finally {
      busy.current = false;
      if (mounted.current) setCreating(false);
    }
  };

  return (
    <BuzzPageModal
      visible
      onClose={handleClose}
      title={t('chat:channel.create')}
      surfaceColor={colors.surface}
      keyboardAvoiding
      headerBorder
      rightAction={
        <Pressable
          testID="create-channel-submit"
          accessibilityRole="button"
          accessibilityState={{
            disabled: creating || !name.trim() || !client,
            busy: creating,
          }}
          disabled={creating || !name.trim() || !client}
          hitSlop={{ top: 5, bottom: 5, left: 4, right: 4 }}
          style={({ pressed }) => [
            styles.submitPill,
            {
              backgroundColor: colors.primary,
              opacity: creating || !name.trim() || !client ? 0.35 : pressed ? 0.8 : 1,
            },
          ]}
          onPress={() => void handleSubmit()}
        >
          <Text
            style={{
              color: colors.onPrimary,
              fontSize: 14,
              fontWeight: '600',
            }}
          >
            {t('common:actions.create')}
          </Text>
        </Pressable>
      }
    >
      <ScrollView contentContainerStyle={styles.formBody} keyboardShouldPersistTaps="handled">
        <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>
          {t('chat:channel.nameFieldLabel', 'Name')}
        </Text>
        <TextInput
          testID="new-channel-name"
          accessibilityLabel={t('chat:channel.nameLabel')}
          autoFocus
          value={name}
          onChangeText={setName}
          onFocus={() => setFocusedField('name')}
          onBlur={() => setFocusedField(null)}
          placeholder={t('chat:channel.nameLabel')}
          placeholderTextColor={colors.onSurfaceVariant}
          style={fieldStyle('name')}
        />
        <Text style={[styles.fieldLabel, { color: colors.onSurface }]}>
          {t('chat:channel.descriptionOptionalLabel', 'Description (optional)')}
        </Text>
        <TextInput
          accessibilityLabel={t('chat:channel.descriptionOptionalLabel', 'Description (optional)')}
          value={topic}
          onChangeText={setTopic}
          onFocus={() => setFocusedField('topic')}
          onBlur={() => setFocusedField(null)}
          placeholder={t('chat:channel.purposePlaceholder', 'Channel purpose')}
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
          <CreationChoice
            id="create-channel-type"
            label={t('chat:channel.typeLabel', 'Channel type')}
            value={channelType}
            disabled={creating}
            options={[
              { value: 'ongoing', label: t('chat:channel.typeOngoing', 'Standard') },
              { value: 'temporary', label: t('chat:channel.typeTemporary', 'Temporary') },
            ]}
            select={setChannelType}
          />
          {channelType === 'temporary' && (
            <CreationChoice
              id="create-channel-ttl"
              label={t('chat:channel.durationLabel', 'Duration')}
              value={duration}
              options={channelDurations}
              select={setDuration}
              disabled={creating}
            />
          )}
          <CreationChoice
            id="create-channel-visibility"
            label={t('chat:channel.visibilityLabel', 'Visibility')}
            value={visibility}
            disabled={creating}
            options={[
              { value: 'public', label: t('chat:channel.visibilityPublic', 'Public') },
              { value: 'private', label: t('chat:channel.visibilityPrivate', 'Private') },
            ]}
            select={setVisibility}
          />
        </View>
      </ScrollView>
    </BuzzPageModal>
  );
});

const NewDmModal = React.memo(function NewDmModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (channel: Channel) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const { currentUserId } = useBubaiAuth();
  const participants = useBubaiParticipants();
  const { client } = useBubaiActions();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = useRef(false);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);

  const handleClose = useCallback(() => {
    if (!busy.current) onClose();
  }, [onClose]);

  const people = useMemo(() => {
    const q = query.trim().toLowerCase();
    return participants.filter(
      (p) => !p.archived && p.id !== currentUserId && (!q || p.name.toLowerCase().includes(q)),
    );
  }, [currentUserId, participants, query]);

  const openDirect = async (p: Participant) => {
    if (!client || busy.current) return;
    void Haptics.selectionAsync().catch(() => {});
    busy.current = true;
    setCreating(true);
    try {
      const { channel } = await client.openDm({
        userId: currentUserId,
        targetId: p.id,
        targetRole: p.role,
        targetName: p.name,
      });
      if (!mounted.current) return;
      onCreated(channel);
    } catch (e) {
      if (mounted.current) {
        toast(
          t('chat:channel.openConversationFailed', {
            defaultValue: 'Unable to open conversation: {message}',
            message: e instanceof Error ? e.message : String(e),
          }),
        );
      }
    } finally {
      busy.current = false;
      if (mounted.current) setCreating(false);
    }
  };

  return (
    <BuzzPageModal
      visible
      onClose={handleClose}
      title={t('chat:dm.newTitle', 'New direct message')}
      surfaceColor={colors.surface}
      keyboardAvoiding
      headerBorder
    >
      <ScrollView contentContainerStyle={styles.formBody} keyboardShouldPersistTaps="handled">
        <TextInput
          autoFocus
          testID="dm-recipient-search"
          accessibilityLabel={t('chat:dm.searchContactsPlaceholder', 'Search contacts')}
          value={query}
          onChangeText={setQuery}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={t('chat:dm.searchContactsPlaceholder', 'Search contacts')}
          placeholderTextColor={colors.onSurfaceVariant}
          style={[
            styles.input,
            {
              backgroundColor: colors.surfaceContainerLowest,
              borderColor: focused ? colors.primary : colors.outline,
              color: colors.onSurface,
              marginTop: 12,
              marginBottom: 8,
            },
          ]}
        />
        {people.map((p) => (
          <Pressable
            key={p.role + p.id}
            disabled={creating}
            accessibilityRole="button"
            accessibilityState={{ disabled: creating }}
            onPress={() => void openDirect(p)}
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
          <Text style={{ color: colors.onSurfaceVariant, paddingHorizontal: 4, paddingTop: 12 }}>
            {t('chat:dm.noMatchingContacts', 'No matching contacts')}
          </Text>
        )}
      </ScrollView>
    </BuzzPageModal>
  );
});

const keyExtractor = (ch: Channel) => ch.id;

export default function MessagesScreen() {
  const { serverUrl, currentUserId, activeOrgId } = useBubaiAuth();
  return <WorkspaceMessages key={JSON.stringify([serverUrl, currentUserId, activeOrgId])} />;
}

function WorkspaceMessages() {
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors, mode } = useBuzzTheme();
  const { currentUserId, activeOrgId, serverUrl } = useBubaiAuth();
  const channels = useBubaiChannels();
  const sidebarGroups = useBubaiSidebarGroups();
  const participantMap = useBubaiParticipantMap();
  const participants = useBubaiParticipants();
  const wsState = useBubaiWsState();
  const { isLoading, error } = useBubaiStatus();
  const { refreshBootstrap, upsertChannel } = useBubaiActions();

  const optionsKey = JSON.stringify(['messages-display-options', serverUrl, activeOrgId, currentUserId]);
  type Options = { sort?: ChannelOrder; filter?: MessagesFilter; days?: number };
  const savedOptions = useMemo(() => cached<Options>(optionsKey) ?? {}, [optionsKey]);
  const [updatedOptions, setUpdatedOptions] = useState<{ key: string; options: Options }>();
  const options = updatedOptions?.key === optionsKey ? updatedOptions.options : savedOptions;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const changeOptions = useCallback(
    (change: Partial<Options>) => {
      const next = { ...optionsRef.current, ...change };
      saveSnapshot(optionsKey, next);
      setUpdatedOptions({ key: optionsKey, options: next });
    },
    [optionsKey],
  );
  const selectFilter = useCallback((value: MessagesFilter) => changeOptions({ filter: value }), [changeOptions]);
  const selectOrder = useCallback((value: ChannelOrder) => changeOptions({ sort: value }), [changeOptions]);
  const selectDays = useCallback((value: number) => changeOptions({ days: value }), [changeOptions]);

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
    const timer = setTimeout(() => setClock((n) => n + 1), Math.min(next - now, 2147483647));
    return () => clearTimeout(timer);
  }, [filter, channels, activeDays, clock]);

  const displayKey = JSON.stringify(['messages-section-count', serverUrl, activeOrgId, currentUserId]);
  const persistedCount = useMemo(() => cached<number>(displayKey) ?? 5, [displayKey]);
  const [choice, setChoice] = useState<{ scope: string; count: number }>();
  const preview = filter === 'active' ? 0 : choice?.scope === displayKey ? choice.count : persistedCount;
  const setPreview = useCallback(
    (count: number) => {
      saveSnapshot(displayKey, count);
      setChoice({ scope: displayKey, count });
    },
    [displayKey],
  );

  const [refreshing, setRefreshing] = useState(false);
  const [form, setForm] = useState<'menu' | 'channel' | 'dm' | null>(null);
  const openMenu = useCallback(() => setForm('menu'), []);
  const closeForm = useCallback(() => setForm(null), []);

  const handleCreated = useCallback(
    (channel: Channel) => {
      upsertChannel(channel);
      setForm(null);
      // Opening the created resource succeeds independently of refreshing the home list.
      router.push({ pathname: '/channel/[id]', params: { id: channel.id } });
      void refreshBootstrap().catch(() => {});
    },
    [refreshBootstrap, router, upsertChannel],
  );

  const visible = useMemo(
    () =>
      orderChannels(
        channels.filter((ch) => {
          if (ch.archived) return false;
          if (filter === 'active') return activeUntil(ch.lastMessageAt, activeDays) > Date.now();
          if (filter === 'unread') return visibleUnread(ch);
          if (filter === 'channels') return ch.kind !== 'dm';
          if (filter === 'dms') return ch.kind === 'dm';
          return true;
        }),
        order,
      ),
    [channels, filter, activeDays, order, clock],
  );
  const team = useMemo(() => visible.filter((ch) => !ch.starred && !ch.groupId && ch.kind !== 'dm'), [visible]);
  const direct = useMemo(() => visible.filter((ch) => !ch.starred && !ch.groupId && ch.kind === 'dm'), [visible]);
  const categories = useMemo<HomeCategory[]>(() => {
    const list: HomeCategory[] = [];
    const starred = visible.filter((ch) => ch.starred);
    if (starred.length) {
      list.push({
        id: 'starred',
        label: t('chat:messages.categories.starred', 'Starred'),
        items: starred,
      });
    }
    for (const group of sidebarGroups) {
      const items = visible.filter((ch) => !ch.starred && ch.groupId === group.id);
      if (items.length) {
        list.push({ id: group.id, label: group.name, items });
      }
    }
    if (filter !== 'dms' && (filter === 'all' || team.length > 0)) {
      list.push({
        id: 'team',
        label: t('chat:messages.categories.team', 'Team'),
        items: team,
        empty: !isLoading ? t('chat:messages.emptyChannels', 'No channels yet') : undefined,
      });
    }
    if (filter !== 'channels' && (filter === 'all' || direct.length > 0)) {
      list.push({
        id: 'dm',
        label: t('chat:channel.directMessages'),
        items: direct,
        empty: !isLoading ? t('chat:messages.emptyDms', 'No direct messages yet') : undefined,
      });
    }
    return list;
  }, [direct, filter, isLoading, sidebarGroups, t, team, visible]);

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
  const loadMore = useCallback(() => {
    if (hasMore) {
      setLoadedCount((prev) => Math.min(prev + PAGE_SIZE, activeItems.length));
    }
  }, [activeItems.length, hasMore]);

  const pinnedChannels = useMemo(() => visible.filter((ch) => ch.pinned), [visible]);

  const handleOpenChannel = useCallback(
    (channelId: string) => {
      router.push({ pathname: '/channel/[id]', params: { id: channelId } });
    },
    [router],
  );

  const renderChannelItem = useCallback(
    ({ item }: { item: Channel }) => (
      <ChannelListRow
        channel={item}
        currentUserId={currentUserId}
        participantMap={participantMap}
        participants={participants}
        onOpenChannel={handleOpenChannel}
      />
    ),
    [currentUserId, handleOpenChannel, participantMap, participants],
  );

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshBootstrap();
    } finally {
      setRefreshing(false);
    }
  }, [refreshBootstrap]);

  let notice: string | undefined;
  if (error && channels.length) {
    notice =
      wsState === 'open'
        ? t('chat:messages.syncUnavailable', 'Sync temporarily unavailable')
        : t('chat:messages.offlineCached', 'Offline · Showing cached content');
  } else if (wsState === 'reconnecting') {
    notice = t(
      'chat:messages.reconnecting',
      'Live connection lost, reconnecting',
    );
  }

  const menuItems = useMemo(
    () => [
      {
        label: t('chat:channel.create'),
        icon: 'grid-outline' as const,
        onPress: () => setForm('channel'),
        id: 'new-channel',
      },
      {
        label: t('chat:dm.newTitle', 'New direct message'),
        icon: 'person-circle-outline' as const,
        onPress: () => setForm('dm'),
        id: 'new-dm',
      },
    ],
    [t],
  );

  const activeUnreadCount = useMemo(
    () => activeItems.reduce((sum, ch) => sum + (visibleUnread(ch) ? 1 : 0), 0),
    [activeItems],
  );

  const listHeader = useMemo(
    () => (
      <>
        {error && !channels.length && (
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push('/connect')}
            style={styles.section}
          >
            <Text style={{ color: colors.error }}>
              {t('chat:messages.connectFailed', {
                defaultValue: 'Connection failed ({serverUrl})',
                serverUrl,
              })}
            </Text>
            <Text style={{ color: colors.onSurfaceVariant }}>
              {t('chat:messages.switchServerHint', {
                defaultValue: '{error} · Tap to switch server',
                error,
              })}
            </Text>
          </Pressable>
        )}
        {pinnedChannels.length > 0 && (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.pinnedStrip}
          >
            {pinnedChannels.map((ch) => {
              const { label, person } = resolveConversationMeta(
                ch,
                currentUserId,
                participantMap,
                participants,
              );
              return (
                <Pressable
                  key={ch.id}
                  accessibilityRole="button"
                  accessibilityLabel={t('chat:messages.pinnedConversationLabel', {
                    defaultValue: 'Pinned conversation, {label}',
                    label,
                  })}
                  onPress={() => router.push({ pathname: '/channel/[id]', params: { id: ch.id } })}
                  onLongPress={() =>
                    router.push({ pathname: '/channel/details/[id]', params: { id: ch.id } })
                  }
                  style={({ pressed }) => [
                    styles.pinnedCard,
                    {
                      backgroundColor: pressed
                        ? colors.surfaceContainer
                        : colors.surfaceContainerLow,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  <BuzzAvatar
                    size={44}
                    name={label}
                    uri={person?.avatarUrl}
                    isAgent={person?.role === 'agent'}
                  />
                  <Text
                    numberOfLines={1}
                    style={[buzzTypography.caption, { color: colors.onSurface, textAlign: 'center' }]}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        )}
        {activeCategory && activeItems.length > 0 && (
          <View style={styles.sectionHeaderRow}>
            <Text
              numberOfLines={1}
              style={[buzzTypography.sectionLabel, { color: colors.onSurfaceVariant }]}
            >
              {activeCategory.label}
            </Text>
            <View style={styles.sectionHeaderCounts}>
              {activeUnreadCount > 0 && (
                <View
                  style={[
                    styles.sectionUnreadChip,
                    { backgroundColor: colors.primaryContainer },
                  ]}
                >
                  <Text
                    style={[
                      buzzTypography.micro,
                      styles.tabularNums,
                      { color: colors.onPrimaryContainer },
                    ]}
                  >
                    {activeUnreadCount}
                  </Text>
                </View>
              )}
              <Text
                style={[
                  buzzTypography.caption,
                  styles.tabularNums,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                {activeItems.length}
              </Text>
            </View>
          </View>
        )}
      </>
    ),
    [
      activeCategory,
      activeItems.length,
      activeUnreadCount,
      channels.length,
      colors.error,
      colors.onPrimaryContainer,
      colors.onSurface,
      colors.onSurfaceVariant,
      colors.outlineVariant,
      colors.primaryContainer,
      colors.surfaceContainer,
      colors.surfaceContainerLow,
      currentUserId,
      error,
      participantMap,
      participants,
      pinnedChannels,
      router,
      serverUrl,
      t,
    ],
  );

  return (
    <SafeAreaView edges={['top']} style={[styles.root, { backgroundColor: colors.surface }]}>
      <WorkspaceHeader
        filter={filter}
        selectFilter={selectFilter}
        order={order}
        selectOrder={selectOrder}
        activeDays={activeDays}
        selectDays={selectDays}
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
                  fallbackColor={selected ? colors.primary : colors.surfaceContainerLow}
                >
                  <Pressable
                    accessibilityRole="tab"
                    accessibilityLabel={cat.label}
                    accessibilityState={{ selected }}
                    testID={'section-' + cat.id}
                    onPress={() => setSelectedCategoryId(cat.id)}
                    style={({ pressed }) => [
                      styles.categoryPill,
                      selected
                        ? { backgroundColor: colors.primary }
                        : {
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: colors.outlineVariant,
                          },
                      Platform.OS !== 'ios' && {
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: selected ? colors.primary : colors.outline,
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
                    {cat.items.length > 0 && (
                      <Text
                        style={[
                          buzzTypography.micro,
                          styles.tabularNums,
                          styles.categoryCount,
                          {
                            color: selected ? colors.onPrimary : colors.onSurfaceVariant,
                            opacity: selected ? 0.78 : 1,
                          },
                        ]}
                      >
                        {cat.items.length}
                      </Text>
                    )}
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
        keyExtractor={keyExtractor}
        renderItem={renderChannelItem}
        contentContainerStyle={styles.sections}
        initialNumToRender={18}
        maxToRenderPerBatch={12}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        onEndReached={loadMore}
        onEndReachedThreshold={0.35}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          !isLoading ? (
            <Text style={[styles.emptyLabel, { color: colors.onSurfaceVariant }]}>
              {activeCategory?.empty ??
                (filter !== 'all'
                  ? t('chat:messages.emptyFiltered', 'No matching conversations')
                  : t('chat:messages.emptyAll', 'No conversations yet'))}
            </Text>
          ) : null
        }
        ListFooterComponent={
          hasMore ? (
            <Text style={[buzzTypography.caption, styles.loadMoreHint, { color: colors.onSurfaceVariant }]}>
              {t('chat:messages.loadMoreHint', {
                defaultValue: 'Swipe up to load more ({loaded}/{total})',
                loaded: pagedItems.length,
                total: activeItems.length,
              })}
            </Text>
          ) : null
        }
      />
      {notice && (
        <Pressable
          accessibilityRole="button"
          hitSlop={{ top: 7, bottom: 7, left: 4, right: 4 }}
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
      <WorkspaceDock menuOpen={form === 'menu'} onCreate={openMenu} />
      {form === 'menu' && (
        <WorkspaceMenu
          position="bottom"
          close={closeForm}
          items={menuItems}
        />
      )}
      {form === 'channel' && (
        <CreateChannelModal onClose={closeForm} onCreated={handleCreated} />
      )}
      {form === 'dm' && (
        <NewDmModal onClose={closeForm} onCreated={handleCreated} />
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
    paddingVertical: 8,
    gap: 8,
    alignItems: 'center',
  },
  categoryPill: {
    minHeight: 44,
    paddingHorizontal: 15,
    paddingVertical: 6,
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
  categoryCount: {
    fontWeight: '500',
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 6,
  },
  sectionHeaderCounts: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sectionUnreadChip: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: buzzRadii.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sections: { paddingHorizontal: 14, paddingTop: 4, paddingBottom: 120 },
  section: { marginBottom: 14 },
  emptyLabel: { fontSize: 14, paddingVertical: 16, paddingHorizontal: 10 },
  loadMoreHint: {
    textAlign: 'center',
    paddingVertical: 14,
    fontVariant: ['tabular-nums'],
  },
  channel: {
    minHeight: 48,
    marginVertical: 1,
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
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hash: { fontSize: 15, fontWeight: '700', textAlign: 'center' },
  channelText: { flex: 1 },
  mentionPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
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
