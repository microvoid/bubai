import { useCopyFeedback, useToast } from './CopyFeedback';
import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { groupDmLabel, type AgentSchedule, type Channel, type ChannelMemberRow, type ChatMessage, type Participant } from '@buzz-botmux/chat-client';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigation, useFocusEffect, useRouter } from 'expo-router';
import {
  Alert,
  KeyboardAvoidingView,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBubai } from '../store/BubaiProvider';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { DmMemberPicker } from './DmMemberPicker';
import { ChannelCanvasEditor } from './ChannelCanvasEditor';
import { ChannelSchedulesSheet } from './ChannelSchedulesSheet';
import { BuzzAvatar } from './BuzzAvatar';
import { ConversationBack } from './ConversationHeader';
import { NavigationGlass } from './NavigationGlass';
import { stripMarkdownPreview } from '../services/messageContent';

type IconName = keyof typeof Ionicons.glyphMap;
type Panel = 'edit' | 'dmAdd' | 'members' | 'add' | 'groups' | 'replies' | 'pins' | 'schedules' | 'person';
const replyModes = [
  ['follow_source', '跟随消息来源'],
  ['always_thread', '总是在话题中回复'],
  ['always_main', '总是在频道中回复'],
  ['dm_main_channel_thread', '私聊直接回复，频道在话题中回复'],
];
const panelTitles: Record<Panel, string> = {
  edit: '编辑频道',
  members: '成员',
  add: '添加成员',
  dmAdd: '添加成员',
  groups: '移至分组',
  replies: '回复方式',
  pins: '置顶消息',
  schedules: '定时任务',
  person: '成员',
};

function Action({
  icon,
  label,
  hint,
  onPress,
  tile,
  destructive,
  disabled,
  trailing,
  avatar,
}: {
  icon?: IconName;
  label: string;
  hint?: string;
  onPress?: () => void;
  tile?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  trailing?: React.ReactNode;
  avatar?: React.ReactNode;
}) {
  const { colors } = useBuzzTheme();
  const color = destructive ? colors.error : colors.onSurface;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        tile ? styles.tile : styles.row,
        tile && {
          backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
          borderColor: colors.outlineVariant,
        },
        !tile && pressed && { backgroundColor: colors.surfaceContainerLow },
        { opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {avatar ?? (icon && <Ionicons name={icon} size={tile ? 16 : 19} color={color} />)}
      <Text
        numberOfLines={tile ? 1 : 2}
        style={[tile ? buzzTypography.label : buzzTypography.body, !tile && styles.flex, { color }]}
      >
        {label}
      </Text>
      {trailing}
    </Pressable>
  );
}

function Card({ children, secondary }: { children: React.ReactNode; secondary?: boolean }) {
  const { colors } = useBuzzTheme();
  const items = React.Children.toArray(children);
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: secondary ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
          borderColor: colors.outlineVariant,
        },
      ]}
    >
      {items.map((item, index) => (
        <View key={React.isValidElement(item) ? (item.key ?? index) : index}>
          {index > 0 && (
            <View
              style={[
                styles.separator,
                {
                  backgroundColor: colors.outlineVariant,
                },
              ]}
            />
          )}
          {item}
        </View>
      ))}
    </View>
  );
}

interface ChannelSettingsProps {
  channel: Channel;
  peer?: Participant;
  ownerId?: string;
  openActivity: (participant: Participant) => void;
  members: ChannelMemberRow[];
  pins: ChatMessage[];
  close: () => void;
  leave: () => void;
  setMembers: (rows: ChannelMemberRow[]) => void;
  openAgent: (participant: Participant) => void;
}

export function ChannelSettings({
  channel,
  peer,
  ownerId,
  openActivity,
  members,
  pins,
  close,
  leave,
  setMembers,
  openAgent,
}: ChannelSettingsProps) {
  const { client, currentUserId: userId, participants, sidebarGroups, refreshBootstrap, removeChannel, subscribeWsEvents } = useBubai();
  const { colors, mode } = useBuzzTheme();
  const copy = useCopyFeedback();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic);
  const [groupName, setGroupName] = useState('');
  const [query, setQuery] = useState('');
  const [person, setPerson] = useState<Participant>();
  const [returnTo, setReturnTo] = useState<'members' | null>(null);
  const [busy, setBusy] = useState(false);
  const [schedules, setSchedules] = useState<AgentSchedule[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesError, setSchedulesError] = useState<string | null>(null);
  const running = useRef(false);
  const groupDm = (channel.dmKey?.split('|').length ?? 0) > 2;
  const regular = channel.kind !== 'dm';
  const id = channel.id;
  const title = regular ? channel.name : groupDmLabel(channel.dmKey, userId, participants) || peer?.name || channel.topic || channel.name;
  const description = regular ? channel.topic : groupDm ? `${members.length} 位成员` : `与 ${title} 的私聊`;
  const membersById = new Map(members.map((m) => [m.agentId || m.userId, m]));
  const memberPeople = members.flatMap((row) => {
    const id = row.agentId || row.userId;
    if (!id) return [];
    const role = row.agentId ? 'agent' : 'human';
    const known = participants.find((p) => p.id === id && p.role === role);
    return [known ?? ({ id, name: id, role, status: 'offline' } as Participant)];
  });
  const chevron = <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} />;
  const run = async (operation: () => Promise<unknown>, after?: () => void) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await operation();
      after?.();
    } catch (error) {
      toast(`操作失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const update = async (operation: () => Promise<unknown>, after?: () => void) =>
    run(async () => {
      await operation();
      await refreshBootstrap();
    }, after);
  const refreshSchedules = useCallback(async () => {
    if (!client) return;
    setSchedulesLoading(true);
    setSchedulesError(null);
    try {
      const { schedules: rows } = await client.listChannelSchedules(id);
      setSchedules(rows);
    } catch (error) {
      setSchedulesError(error instanceof Error ? error.message : String(error));
    } finally {
      setSchedulesLoading(false);
    }
  }, [client, id]);

  useEffect(() => {
    void refreshSchedules();
  }, [refreshSchedules]);

  useEffect(() => {
    const unsubscribe = subscribeWsEvents((event) => {
      if (event.type === 'schedule.updated') {
        const updated = event.payload.schedule;
        if (!updated || updated.channelId !== id) return;
        setSchedules((prev) => {
          const exists = prev.some((s) => s.id === updated.id);
          return exists
            ? prev.map((s) => (s.id === updated.id ? updated : s))
            : [updated, ...prev];
        });
      } else if (event.type === 'schedule.deleted' && event.payload.channelId === id) {
        setSchedules((prev) => prev.filter((s) => s.id !== event.payload.scheduleId));
      }
    });
    return unsubscribe;
  }, [id, subscribeWsEvents]);

  const activeSchedulesCount = schedules.filter((s) => s.enabled).length;

  const closePanel = useCallback(() => {
    if (panel === 'person') setPanel(returnTo);
    else setPanel(null);
    setQuery('');
  }, [panel, returnTo]);
  const navigation = useNavigation();
  useEffect(() => {
    navigation.setOptions({ gestureEnabled: !panel });
  }, [navigation, panel]);
  useFocusEffect(
    useCallback(() => {
      if (!panel) return;
      const handler = BackHandler.addEventListener('hardwareBackPress', () => {
        closePanel();
        return true;
      });
      return () => handler.remove();
    }, [panel, closePanel]),
  );
  const edit = () => {
    setName(channel.name);
    setTopic(channel.topic);
    setPanel('edit');
  };
  const showPerson = (who: Participant) => {
    setReturnTo(panel === 'members' ? 'members' : null);
    setPerson(who);
    setPanel('person');
  };
  const changeMember = (who: Participant, operation: 'add' | 'remove' | 'toggle') => {
    if (!client) return;
    const identity = who.role === 'agent' ? { agentId: who.id } : { userId: who.id };
    void run(
      async () => {
        if (operation === 'remove') await client.removeChannelMember(id, identity);
        else
          await client.upsertChannelMember(
            id,
            operation === 'toggle'
              ? { ...identity, autoReply: !membersById.get(who.id)?.autoReply }
              : identity,
          );
        setMembers((await client.getChannelMembers(id)).members);
        await refreshBootstrap();
      },
      operation === 'remove' ? closePanel : undefined,
    );
  };
  if (!client) return null;
  const star = () => void update(() => client.placeChannel(id, { userId, starred: !channel.starred }));
  const mute = () => void update(() => client.muteChannel(id, { userId, muted: !channel.muted }));
  const markUnread = () => void update(() => client.markChannelUnread(id, { userId }), leave);
  const showEditor = panel === 'edit';
  const showMembers = panel === 'members' || panel === 'add';

  function memberRow(who: Participant) {
    const own = who.role === 'human' && who.id === ownerId;
    const name = who.id === userId ? '你' : who.name;
    return (
      <View key={who.role + who.id} style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View style={styles.flex}>
          <Action
            label={name + ' · ' + (own ? '创建者' : who.role === 'agent' ? '智能体' : '成员')}
            avatar={
              <BuzzAvatar size={32} name={who.name} uri={who.avatarUrl} isAgent={who.role === 'agent'} />
            }
            trailing={who.role === 'human' ? chevron : undefined}
            onPress={() => (who.role === 'agent' ? openAgent(who) : showPerson(who))}
          />
        </View>
        {who.role === 'agent' && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={who.name + '的成员操作'}
            style={styles.memberMenu}
            onPress={() => showPerson(who)}
          >
            <Ionicons name="ellipsis-horizontal" size={20} color={colors.onSurfaceVariant} />
          </Pressable>
        )}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.full,
        {
          backgroundColor: colors.surface,
          paddingTop: insets.top,
        },
      ]}
    >
      <View
        style={styles.full}
        collapsable={false}
        accessibilityElementsHidden={panel !== null}
        importantForAccessibility={panel ? 'no-hide-descendants' : 'auto'}
      >
        <View style={styles.top}>
          <ConversationBack label="关闭频道详情" onPress={close} />
        </View>
        <ScrollView
          contentContainerStyle={[styles.detailContent, { paddingBottom: insets.bottom + 28 }]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.identity}>
            {peer ? (
              <BuzzAvatar name={title} uri={peer.avatarUrl} isAgent={peer.role === 'agent'} size={56} />
            ) : (
              <View style={[styles.hash, { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outlineVariant }]}>
                 {groupDm ? (
                   <Ionicons name="people" size={26} color={colors.onSurface} />
                 ) : channel.visibility === 'private' ? (
                   <Ionicons name="lock-closed-outline" size={24} color={colors.onSurface} />
                 ) : (
                   <Text style={[styles.hashText, { color: colors.onSurface }]}>#</Text>
                 )}
              </View>
            )}
            <View style={styles.identityBody}>
              <Text numberOfLines={1} style={[styles.title, { color: colors.onSurface }]}>{title}</Text>
              <Text numberOfLines={2} style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                {description || (regular || groupDm ? `${members.length} 位成员` : '私聊会话')}
              </Text>
            </View>
          </View>
          <View style={styles.tiles}>
            <Action
              tile
              icon={regular ? 'mail-outline' : 'star-outline'}
              label={regular ? '标为未读' : channel.starred ? '取消标星' : '标星'}
              onPress={regular ? markUnread : star}
              disabled={busy}
            />
            <Action
              tile
              icon={channel.muted ? 'notifications-outline' : 'notifications-off-outline'}
              label={channel.muted ? '取消静音' : '静音'}
              onPress={mute}
              disabled={busy}
            />
            {regular ? (
              <Action tile icon="pencil-outline" label="编辑" onPress={edit} />
            ) : (
              <Action
                tile
                icon="person-add-outline"
                label="添加"
                onPress={() => setPanel('dmAdd')}
              />
            )}
          </View>

          {(regular || groupDm) && (
            <View style={styles.section}>
              <Pressable
                testID="channel-member-list"
                accessibilityRole="button"
                accessibilityLabel="查看频道成员"
                hitSlop={8}
                onPress={() => setPanel('members')}
              >
                <Text style={[buzzTypography.label, { color: colors.onSurfaceVariant }]}>
                  {members.length} 位成员
                </Text>
              </Pressable>
              <Card>
                <Action
                  icon="add-circle-outline"
                  label="添加成员"
                  trailing={chevron}
                  onPress={() => {
                    setQuery('');
                    setPanel(groupDm ? 'dmAdd' : 'add');
                  }}
                />
                {memberPeople.slice(0, 3).map(memberRow)}
                {memberPeople.length > 3 && (
                  <Action
                    icon="people-outline"
                    label={`查看全部 ${members.length} 位成员`}
                    trailing={chevron}
                    onPress={() => {
                      setQuery('');
                      setPanel('members');
                    }}
                  />
                )}
              </Card>
            </View>
          )}
          <Card>
            {regular && (
              <Action
                icon="star-outline"
                label={channel.starred ? '取消标星' : '标星'}
                onPress={star}
                disabled={busy}
              />
            )}
            <Action
              icon="folder-open-outline"
              label="移至分组…"
              trailing={chevron}
              onPress={() => setPanel('groups')}
            />
          </Card>
          <Card>
            <Action icon="push-outline" label={channel.pinned ? '取消置顶会话' : '置顶会话'} disabled={busy}
              onPress={() => void update(() => client.setChannelPin(id, userId, !channel.pinned))} />
            <Action
              icon="pin-outline"
              label="置顶消息"
              trailing={
                pins.length ? (
                  <Text style={{ color: colors.onSurfaceVariant }}>{pins.length}</Text>
                ) : undefined
              }
              onPress={() => setPanel('pins')}
            />
            <Action
              icon="time-outline"
              label="定时任务"
              trailing={
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  {activeSchedulesCount > 0 && (
                    <Text style={{ color: colors.onSurfaceVariant }}>{activeSchedulesCount}</Text>
                  )}
                  {chevron}
                </View>
              }
              onPress={() => {
                void refreshSchedules();
                setPanel('schedules');
              }}
            />
            <Action icon="copy-outline" label="复制频道名称" onPress={() => copy(channel.name, '已复制频道名称')} />
            <Action icon="keypad-outline" label="复制频道 ID" onPress={() => copy(id, '已复制频道 ID')} />
          </Card>
          <Card>
            {regular && (
              <Action
                icon="chatbubbles-outline"
                label="回复方式"
                trailing={chevron}
                onPress={() => setPanel('replies')}
              />
            )}
            {!regular && <Action icon="mail-outline" label="标为未读" onPress={markUnread} disabled={busy} />}
            {!regular && peer?.role === 'agent' && (
              <Action icon="person-circle-outline" label="智能体资料" onPress={() => openAgent(peer)} />
            )}
            {!regular && <Action icon="people-outline" label="成员" onPress={() => setPanel('members')} />}
            <Action
              icon="eye-off-outline"
              label="隐藏"
              onPress={() =>
                void update(
                  async () => {
                    await client.hideChannel(id, { userId, hidden: true });
                    removeChannel(id);
                  },
                  leave,
                )
              }
              disabled={busy}
            />
            {regular && (
              <Action
                icon="archive-outline"
                label="归档频道"
                onPress={() =>
                  Alert.alert('归档此频道？', undefined, [
                    { text: '取消' },
                    {
                      text: '归档',
                      onPress: () =>
                        void update(
                          () =>
                            client.archiveChannel(id, {
                              userId,
                              archived: true,
                            }),
                          leave,
                        ),
                    },
                  ])
                }
              />
            )}
            {regular && (
              <Action
                icon="trash-outline"
                label="删除频道"
                destructive
                onPress={() =>
                  Alert.alert('永久删除此频道及其消息？', undefined, [
                    { text: '取消' },
                    {
                      text: '删除',
                      style: 'destructive',
                      onPress: () =>
                        void update(
                          async () => {
                            await client.deleteChannel(id, userId);
                            removeChannel(id);
                          },
                          leave,
                        ),
                    },
                  ])
                }
              />
            )}
          </Card>
        </ScrollView>
      </View>

      {panel && (
        <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
            accessibilityLabel="关闭面板"
            onPress={closePanel}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.sheet,
              {
                backgroundColor: colors.surfaceContainer,
                paddingBottom: insets.bottom + 8,
              },
              showEditor ? { flex: 1, marginTop: insets.top + 4 } : styles.partial,
            ]}
          >
            {!showEditor && <View style={[styles.handle, { backgroundColor: colors.onSurfaceVariant }]} />}
            <View style={styles.sheetHeader}>
              <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                {panelTitles[panel]}
              </Text>
              <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="关闭"
                  onPress={closePanel}
                  style={({ pressed }) => [
                    styles.close,
                    Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
                  ]}
                >
                  <Ionicons name="close" size={22} color={colors.onSurface} />
                </Pressable>
              </NavigationGlass>
            </View>
            <ScrollView
              key={panel}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.sheetContent}
            >
              {panel === 'dmAdd' && <DmMemberPicker client={client} channel={channel} participants={participants} onOpen={(next) => {
                if (next.id === id) setPanel(null);
                else router.replace({ pathname: '/channel/[id]', params: { id: next.id } });
                void refreshBootstrap().catch(() => {});
              }} />}
              {showEditor && (
                <>
                  <TextInput
                    accessibilityLabel="频道名称"
                    placeholder="频道名称"
                    value={name}
                    onChangeText={setName}
                    style={[
                      styles.input,
                      {
                        borderColor: colors.outlineVariant,
                        color: colors.onSurface,
                      },
                    ]}
                    placeholderTextColor={colors.onSurfaceVariant}
                  />
                  <TextInput
                    accessibilityLabel="频道主题"
                    placeholder="频道说明"
                    value={topic}
                    onChangeText={setTopic}
                    multiline
                    style={[
                      styles.input,
                      styles.multiline,
                      {
                        borderColor: colors.outlineVariant,
                        color: colors.onSurface,
                      },
                    ]}
                    placeholderTextColor={colors.onSurfaceVariant}
                  />
                  <ChannelCanvasEditor client={client} userId={userId} channelId={id} />
                  <Card>
                    <Action
                      label="保存频道信息"
                      disabled={
                        busy ||
                        !name.trim() ||
                        (name.trim() === channel.name && topic.trim() === channel.topic)
                      }
                      onPress={() =>
                        void update(
                          () =>
                            client.updateChannelSettings(id, {
                              userId,
                              name: name.trim(),
                              topic: topic.trim(),
                            }),
                          closePanel,
                        )
                      }
                    />
                  </Card>
                </>
              )}
              {showMembers && (
                <>
                  <TextInput
                    accessibilityLabel="搜索成员"
                    placeholder="搜索成员"
                    value={query}
                    onChangeText={setQuery}
                    style={[
                      styles.input,
                      {
                        borderColor: colors.outlineVariant,
                        color: colors.onSurface,
                      },
                    ]}
                    placeholderTextColor={colors.onSurfaceVariant}
                  />
                  {(['human', 'agent'] as const).map((role) => {
                    const source =
                      panel === 'add'
                        ? participants.filter((p) => !p.archived && !membersById.has(p.id))
                        : memberPeople;
                    const list = source.filter(
                      (p) => p.role === role && p.name.toLowerCase().includes(query.trim().toLowerCase()),
                    );
                    if (!list.length) return null;
                    return (
                      <View key={role} style={styles.section}>
                        <Text style={[buzzTypography.label, { color: colors.onSurfaceVariant }]}>
                          {role === 'human' ? '人员' : '智能体'} · {list.length}
                        </Text>
                        <Card secondary>
                          {list.map((who) =>
                            panel === 'add' ? (
                              <Action
                                key={who.id}
                                label={who.name}
                                disabled={busy}
                                avatar={
                                  <BuzzAvatar
                                    size={32}
                                    name={who.name}
                                    uri={who.avatarUrl}
                                    isAgent={who.role === 'agent'}
                                  />
                                }
                                trailing={<Ionicons name="add" size={20} color={colors.onSurface} />}
                                onPress={() => changeMember(who, 'add')}
                              />
                            ) : (
                              memberRow(who)
                            ),
                          )}
                        </Card>
                      </View>
                    );
                  })}
                  {panel === 'add' &&
                    !participants.some(
                      (p) =>
                        !p.archived &&
                        !membersById.has(p.id) &&
                        p.name.toLowerCase().includes(query.trim().toLowerCase()),
                    ) && (
                      <Text style={[styles.centerText, { color: colors.onSurfaceVariant }]}>
                        没有可添加的成员
                      </Text>
                    )}
                </>
              )}
              {panel === 'person' && person && (
                <>
                  <View style={styles.identity}>
                    <BuzzAvatar
                      size={64}
                      name={person.name}
                      uri={person.avatarUrl}
                      isAgent={person.role === 'agent'}
                    />
                    <Text style={[styles.title, { color: colors.onSurface }]}>{person.name}</Text>
                  </View>
                  <Card secondary>
                    {person.role === 'agent' && (
                      <Action icon="pulse-outline" label="查看活动" onPress={() => openActivity(person)} />
                    )}
                    {person.role === 'agent' && (
                      <Action
                        icon="person-circle-outline"
                        label="智能体资料"
                        onPress={() => openAgent(person)}
                      />
                    )}
                    {person.role === 'agent' && (
                      <View style={styles.row}>
                        <Text style={[styles.flex, { color: colors.onSurface }]}>自动回复</Text>
                        <Switch
                          accessibilityLabel="自动回复"
                          value={!!membersById.get(person.id)?.autoReply}
                          disabled={busy}
                          onValueChange={() => changeMember(person, 'toggle')}
                        />
                      </View>
                    )}
                    <Action
                      destructive
                      icon="person-remove-outline"
                      label="移除成员"
                      disabled={busy || (person.role === 'human' && person.id === ownerId)}
                      onPress={() =>
                        Alert.alert('移除成员', `将 ${person.name} 移出此频道？`, [
                          { text: '取消' },
                          {
                            text: '移除',
                            style: 'destructive',
                            onPress: () => changeMember(person, 'remove'),
                          },
                        ])
                      }
                    />
                  </Card>
                </>
              )}
              {panel === 'pins' &&
                (pins.length ? (
                  <Card secondary>
                    {pins.map((msg) => (
                      <View key={msg.id} style={styles.pin}>
                        <Text style={[buzzTypography.label, { color: colors.onSurfaceVariant }]}>
                          {participants.find((p) => p.id === msg.senderId)?.name ?? msg.senderId}
                        </Text>
                        <Text style={{ color: colors.onSurface }}>
                          {msg.content || msg.card?.title || '附件'}
                        </Text>
                      </View>
                    ))}
                  </Card>
                ) : (
                  <Text style={{ color: colors.onSurfaceVariant }}>暂无置顶消息</Text>
                ))}
              {panel === 'schedules' && (
                <ChannelSchedulesSheet
                  schedules={schedules}
                  loading={schedulesLoading}
                  error={schedulesError}
                  participants={participants}
                  client={client}
                  onRefresh={refreshSchedules}
                  onToast={toast}
                />
              )}
              {panel === 'replies' && (
                <Card secondary>
                  {replyModes.map(([mode, label]) => (
                    <Action
                      key={mode}
                      label={label}
                      disabled={busy}
                      trailing={
                        mode === channel.replyMode ? (
                          <Ionicons name="checkmark" size={20} color={colors.onSurface} />
                        ) : undefined
                      }
                      onPress={() =>
                        void update(
                          () =>
                            client.updateChannelSettings(id, {
                              userId,
                              replyMode: mode,
                            }),
                          closePanel,
                        )
                      }
                    />
                  ))}
                </Card>
              )}
              {panel === 'groups' && (
                <>
                  <Card secondary>
                    {[{ id: '', name: '无分组' }, ...sidebarGroups].map((g) => (
                      <Action
                        key={g.id}
                        label={g.name}
                        disabled={busy}
                        trailing={
                          (channel.groupId || '') === g.id ? (
                            <Ionicons name="checkmark" size={20} color={colors.onSurface} />
                          ) : undefined
                        }
                        onPress={() =>
                          void update(
                            () =>
                              client.placeChannel(id, {
                                userId,
                                groupId: g.id || null,
                              }),
                            closePanel,
                          )
                        }
                      />
                    ))}
                  </Card>
                  <TextInput
                    accessibilityLabel="分组名称"
                    placeholder="分组名称"
                    value={groupName}
                    onChangeText={setGroupName}
                    style={[
                      styles.input,
                      {
                        borderColor: colors.outlineVariant,
                        color: colors.onSurface,
                      },
                    ]}
                    placeholderTextColor={colors.onSurfaceVariant}
                  />
                  <Card secondary>
                    <Action
                      label="新建分组"
                      icon="add"
                      disabled={busy || !groupName.trim()}
                      onPress={() =>
                        void update(async () => {
                          const { group } = await client.createSidebarGroup(groupName.trim(), userId);
                          await client.placeChannel(id, {
                            userId,
                            groupId: group.id,
                          });
                        }, closePanel)
                      }
                    />
                    {!!channel.groupId && (
                      <Action
                        label="重命名当前分组"
                        icon="pencil-outline"
                        disabled={busy || !groupName.trim()}
                        onPress={() =>
                          void update(
                            () => client.renameSidebarGroup(channel.groupId!, groupName.trim(), userId),
                            closePanel,
                          )
                        }
                      />
                    )}
                    {!!channel.groupId && (
                      <Action
                        label="删除当前分组"
                        destructive
                        icon="trash-outline"
                        disabled={busy}
                        onPress={() =>
                          Alert.alert('删除当前分组？', '分组里的频道会保留。', [
                            { text: '取消' },
                            {
                              text: '删除',
                              style: 'destructive',
                              onPress: () =>
                                void update(
                                  () => client.deleteSidebarGroup(channel.groupId!, userId),
                                  closePanel,
                                ),
                            },
                          ])
                        }
                      />
                    )}
                  </Card>
                </>
              )}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  full: { flex: 1 },
  flex: { flex: 1 },
  top: { minHeight: 54, justifyContent: 'center', paddingHorizontal: 14 },
  detailContent: { gap: 18, paddingHorizontal: 16, paddingTop: 6 },
  section: { gap: 8 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 2 },
  identityBody: { flex: 1, minWidth: 0, gap: 3 },
  title: { fontWeight: '700', fontSize: 21, lineHeight: 26 },
  centerText: { textAlign: 'center' },
  hash: {
    width: 56,
    height: 56,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hashText: { fontSize: 26, fontWeight: '700' },
  tiles: { flexDirection: 'row', gap: 8 },
  tile: {
    flex: 1,
    flexDirection: 'row',
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 40,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 46,
    marginRight: 14,
  },
  memberMenu: { width: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  pin: { padding: 16, gap: 4 },
  overlay: { ...StyleSheet.absoluteFillObject, justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
  },
  partial: { maxHeight: '85%', minHeight: '48%' },
  handle: {
    width: 32,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginTop: 8,
    opacity: 0.5,
  },
  sheetHeader: {
    minHeight: 60,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 56,
  },
  close: {
    position: 'absolute',
    right: 16,
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetContent: { padding: 20, gap: 16 },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  multiline: { minHeight: 96, paddingVertical: 12, textAlignVertical: 'top' },
});
