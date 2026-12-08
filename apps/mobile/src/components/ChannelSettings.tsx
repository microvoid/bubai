import {
  groupDmLabel,
  type AgentSchedule,
  type BubaiClient,
  type Channel,
  type ChannelMemberRow,
  type ChatMessage,
  type Participant,
} from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiParticipantMap,
  useBubaiParticipants,
  useBubaiSidebarGroups,
} from '../store/BubaiProvider';
import { BuzzAvatar } from './BuzzAvatar';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { ChannelCanvasEditor } from './ChannelCanvasEditor';
import { ChannelSchedulesSheet } from './ChannelSchedulesSheet';
import { useCopyFeedback, useToast } from './CopyFeedback';
import { DmMemberPicker } from './DmMemberPicker';
import {
  SecondaryEmptyState,
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  SecondarySheetHeader,
  useSecondaryTokens,
} from './SecondarySurface';

type IconName = keyof typeof Ionicons.glyphMap;
type Panel =
  | 'edit'
  | 'dmAdd'
  | 'members'
  | 'add'
  | 'groups'
  | 'replies'
  | 'pins'
  | 'schedules'
  | 'person';

const REPLY_MODE_IDS = [
  'follow_source',
  'always_thread',
  'always_main',
  'dm_main_channel_thread',
] as const;

type ReplyModeId = (typeof REPLY_MODE_IDS)[number];

/* ── Quick Action Tile ────────────────────────────────────────────────────── */

const QuickTile = memo(function QuickTile({
  icon,
  label,
  active = false,
  disabled = false,
  onPress,
}: {
  icon: IconName;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const tokens = useSecondaryTokens();

  const dynamicStyles = useMemo(
    () => ({
      tile: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      tilePressed: { backgroundColor: tokens.rowPressedBg },
      ink: { color: active ? tokens.primaryFill : tokens.inkPrimary },
    }),
    [
      active,
      tokens.cardBg,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.quickTile,
      dynamicStyles.tile,
      pressed && !disabled && dynamicStyles.tilePressed,
      disabled && styles.disabled,
    ],
    [disabled, dynamicStyles.tile, dynamicStyles.tilePressed],
  );

  const accessibilityState = useMemo(
    () => ({ disabled, selected: active }),
    [active, disabled],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      disabled={disabled}
      onPress={onPress}
      style={pressableStyle}
    >
      <Ionicons
        name={icon}
        size={20}
        color={active ? tokens.primaryFill : tokens.inkPrimary}
      />
      <Text
        numberOfLines={1}
        style={[buzzTypography.caption, styles.quickTileLabel, dynamicStyles.ink]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

/* ── Member Rows ──────────────────────────────────────────────────────────── */

const MemberRow = memo(function MemberRow({
  who,
  ownerId,
  userId,
  onOpenAgent,
  onShowPerson,
}: {
  who: Participant;
  ownerId?: string;
  userId: string;
  onOpenAgent: (participant: Participant) => void;
  onShowPerson: (participant: Participant) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const isOwner = who.role === 'human' && who.id === ownerId;
  const displayName = who.id === userId ? t('chat:channel.you', 'You') : who.name;
  const roleLabel = isOwner
    ? t('chat:channel.roleOwner', 'Creator')
    : who.role === 'agent'
      ? t('common:nav.agent')
      : t('chat:channel.member', 'Member');

  const handlePrimaryPress = useCallback(() => {
    if (who.role === 'agent') onOpenAgent(who);
    else onShowPerson(who);
  }, [onOpenAgent, onShowPerson, who]);

  const handleMenuPress = useCallback(() => {
    onShowPerson(who);
  }, [onShowPerson, who]);

  const pressedCircleStyle = useMemo(
    () => ({ backgroundColor: tokens.rowPressedBg }),
    [tokens.rowPressedBg],
  );

  const renderMenuIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.memberMenuCircle, pressed && pressedCircleStyle]}>
        <Ionicons
          name="ellipsis-horizontal"
          size={19}
          color={tokens.inkSecondary}
        />
      </View>
    ),
    [pressedCircleStyle, tokens.inkSecondary],
  );

  return (
    <View style={styles.memberRowWrap}>
      <View style={styles.flexOne}>
        <SecondaryRow
          leading={
            <BuzzAvatar
              size={32}
              name={who.name}
              uri={who.avatarUrl}
              isAgent={who.role === 'agent'}
              backgroundColor={tokens.rowPressedBg}
            />
          }
          title={displayName}
          subtitle={roleLabel}
          showChevron={who.role === 'human'}
          onPress={handlePrimaryPress}
        />
      </View>
      {who.role === 'agent' && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('chat:channel.memberActionsLabel', {
            defaultValue: 'Member actions for {name}',
            name: who.name,
          })}
          onPress={handleMenuPress}
          style={styles.memberMenuHit}
        >
          {renderMenuIcon}
        </Pressable>
      )}
    </View>
  );
});

const AddMemberRow = memo(function AddMemberRow({
  who,
  busy,
  onAdd,
}: {
  who: Participant;
  busy: boolean;
  onAdd: (who: Participant) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onAdd(who);
  }, [onAdd, who]);

  return (
    <SecondaryRow
      leading={
        <BuzzAvatar
          size={32}
          name={who.name}
          uri={who.avatarUrl}
          isAgent={who.role === 'agent'}
          backgroundColor={tokens.rowPressedBg}
        />
      }
      title={who.name}
      trailingIcon="add"
      trailingIconColor={tokens.primaryFill}
      showChevron={false}
      disabled={busy}
      onPress={handlePress}
    />
  );
});

/* ── Subpanels (Mounted Inside BuzzBottomSheet) ───────────────────────────── */

const ChannelEditPanel = memo(function ChannelEditPanel({
  client,
  channel,
  userId,
  busy,
  onUpdate,
  onClose,
}: {
  client: BubaiClient;
  channel: Channel;
  userId: string;
  busy: boolean;
  onUpdate: (
    operation: () => Promise<unknown>,
    after?: () => void,
  ) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic);
  const [focusedField, setFocusedField] = useState<'name' | 'topic' | null>(
    null,
  );

  const handleFocusName = useCallback(() => setFocusedField('name'), []);
  const handleFocusTopic = useCallback(() => setFocusedField('topic'), []);
  const handleBlur = useCallback(() => setFocusedField(null), []);

  const handleSave = useCallback(() => {
    void onUpdate(
      () =>
        client.updateChannelSettings(channel.id, {
          userId,
          name: name.trim(),
          topic: topic.trim(),
        }),
      onClose,
    );
  }, [channel.id, client, name, onClose, onUpdate, topic, userId]);

  const disabled =
    busy ||
    !name.trim() ||
    (name.trim() === channel.name && topic.trim() === channel.topic);

  const dynamicStyles = useMemo(
    () => ({
      label: { color: tokens.inkSecondary },
      nameInput: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor:
          focusedField === 'name' ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focusedField === 'name' ? 1.5 : StyleSheet.hairlineWidth,
      },
      topicInput: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor:
          focusedField === 'topic' ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focusedField === 'topic' ? 1.5 : StyleSheet.hairlineWidth,
      },
      saveBtn: { backgroundColor: tokens.primaryFill },
      saveText: { color: tokens.primaryInk },
    }),
    [
      focusedField,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.primaryInk,
    ],
  );

  const saveBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.sheetPrimaryBtn,
      dynamicStyles.saveBtn,
      disabled && styles.disabled,
      pressed && !disabled && styles.pressedFade,
    ],
    [disabled, dynamicStyles.saveBtn],
  );

  return (
    <View style={styles.panelStack}>
      <View style={styles.fieldGroup}>
        <Text style={[buzzTypography.caption, dynamicStyles.label]}>
          {t('chat:channel.nameLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('chat:channel.nameLabel')}
          placeholder={t('chat:channel.nameLabel')}
          placeholderTextColor={tokens.inkSecondary}
          value={name}
          onChangeText={setName}
          onFocus={handleFocusName}
          onBlur={handleBlur}
          editable={!busy}
          style={[buzzTypography.body, styles.input, dynamicStyles.nameInput]}
        />
      </View>

      <View style={styles.fieldGroup}>
        <Text style={[buzzTypography.caption, dynamicStyles.label]}>
          {t('chat:channel.descriptionLabel', 'Channel description')}
        </Text>
        <TextInput
          accessibilityLabel={t('chat:channel.topicLabel')}
          placeholder={t('chat:channel.descriptionLabel', 'Channel description')}
          placeholderTextColor={tokens.inkSecondary}
          value={topic}
          onChangeText={setTopic}
          onFocus={handleFocusTopic}
          onBlur={handleBlur}
          editable={!busy}
          multiline
          style={[
            buzzTypography.body,
            styles.input,
            styles.multiline,
            dynamicStyles.topicInput,
          ]}
        />
      </View>

      <ChannelCanvasEditor
        client={client}
        userId={userId}
        channelId={channel.id}
      />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('chat:channel.saveInfo', 'Save channel info')}
        disabled={disabled}
        onPress={handleSave}
        style={saveBtnStyle}
      >
        <Text style={[buzzTypography.label, dynamicStyles.saveText]}>
          {t('chat:channel.saveInfo', 'Save channel info')}
        </Text>
      </Pressable>
    </View>
  );
});

const ChannelMembersPanel = memo(function ChannelMembersPanel({
  mode,
  participants,
  memberPeople,
  membersById,
  ownerId,
  userId,
  busy,
  onAddMember,
  onOpenAgent,
  onShowPerson,
}: {
  mode: 'members' | 'add';
  participants: Participant[];
  memberPeople: Participant[];
  membersById: ReadonlyMap<string, ChannelMemberRow>;
  ownerId?: string;
  userId: string;
  busy: boolean;
  onAddMember: (who: Participant) => void;
  onOpenAgent: (participant: Participant) => void;
  onShowPerson: (participant: Participant) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const normalizedQuery = query.trim().toLowerCase();

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const { humans, agents } = useMemo(() => {
    const source =
      mode === 'add'
        ? participants.filter((p) => !p.archived && !membersById.has(p.id))
        : memberPeople;
    const nextHumans: Participant[] = [];
    const nextAgents: Participant[] = [];
    for (let i = 0; i < source.length; i += 1) {
      const p = source[i];
      if (normalizedQuery && !p.name.toLowerCase().includes(normalizedQuery)) {
        continue;
      }
      if (p.role === 'human') nextHumans.push(p);
      else if (p.role === 'agent') nextAgents.push(p);
    }
    return { humans: nextHumans, agents: nextAgents };
  }, [memberPeople, membersById, mode, normalizedQuery, participants]);

  const sections = useMemo(
    () =>
      [
        {
          role: 'human' as const,
          title: t('chat:channel.people', 'People'),
          list: humans,
        },
        { role: 'agent' as const, title: t('agents:title'), list: agents },
      ].filter((section) => section.list.length > 0),
    [agents, humans, t],
  );

  const inputStyle = useMemo(
    () => ({
      color: tokens.inkPrimary,
      backgroundColor: tokens.inputBg,
      borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
      borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
    ],
  );

  return (
    <View style={styles.panelStack}>
      <TextInput
        accessibilityLabel={t('chat:channel.searchMembers', 'Search members')}
        placeholder={t('chat:channel.searchMembers', 'Search members')}
        placeholderTextColor={tokens.inkSecondary}
        value={query}
        onChangeText={setQuery}
        onFocus={handleFocus}
        onBlur={handleBlur}
        style={[buzzTypography.body, styles.input, inputStyle]}
      />

      {sections.map(({ role, title, list }) => (
        <SecondarySection
          key={role}
          title={`${title} · ${list.length}`}
          inSheet
          dividerInset={60}
        >
          {list.map((who) =>
            mode === 'add' ? (
              <AddMemberRow
                key={who.id}
                who={who}
                busy={busy}
                onAdd={onAddMember}
              />
            ) : (
              <MemberRow
                key={`${who.role}:${who.id}`}
                who={who}
                ownerId={ownerId}
                userId={userId}
                onOpenAgent={onOpenAgent}
                onShowPerson={onShowPerson}
              />
            ),
          )}
        </SecondarySection>
      ))}

      {sections.length === 0 && (
        <SecondaryEmptyState
          icon="people-outline"
          title={
            mode === 'add'
              ? t('chat:channel.noMembersToAdd', 'No members to add')
              : t('chat:channel.noMatchingMembers', 'No matching members found')
          }
        />
      )}
    </View>
  );
});

const GroupChoiceRow = memo(function GroupChoiceRow({
  id,
  name,
  selected,
  disabled,
  onSelect,
}: {
  id: string;
  name: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (groupId: string) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onSelect(id);
  }, [id, onSelect]);

  return (
    <SecondaryRow
      title={name}
      trailingIcon={selected ? 'checkmark' : undefined}
      trailingIconColor={selected ? tokens.primaryFill : undefined}
      showChevron={false}
      selected={selected}
      disabled={disabled}
      onPress={handlePress}
    />
  );
});

const ChannelGroupsPanel = memo(function ChannelGroupsPanel({
  client,
  channelId,
  currentGroupId,
  userId,
  busy,
  onUpdate,
  onClose,
}: {
  client: BubaiClient;
  channelId: string;
  currentGroupId?: string | null;
  userId: string;
  busy: boolean;
  onUpdate: (
    operation: () => Promise<unknown>,
    after?: () => void,
  ) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sidebarGroups = useBubaiSidebarGroups();
  const [groupName, setGroupName] = useState('');
  const [focused, setFocused] = useState(false);
  const trimmedGroupName = groupName.trim();

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);

  const groupChoices = useMemo(
    () => [{ id: '', name: t('chat:channel.noGroup', 'No group') }, ...sidebarGroups],
    [sidebarGroups, t],
  );

  const handleSelectGroup = useCallback(
    (groupId: string) => {
      void onUpdate(
        () =>
          client.placeChannel(channelId, {
            userId,
            groupId: groupId || null,
          }),
        onClose,
      );
    },
    [channelId, client, onClose, onUpdate, userId],
  );

  const handleCreateGroup = useCallback(() => {
    if (!trimmedGroupName) return;
    void onUpdate(async () => {
      const { group } = await client.createSidebarGroup(
        trimmedGroupName,
        userId,
      );
      await client.placeChannel(channelId, {
        userId,
        groupId: group.id,
      });
    }, onClose);
  }, [channelId, client, onClose, onUpdate, trimmedGroupName, userId]);

  const handleRenameGroup = useCallback(() => {
    if (!currentGroupId || !trimmedGroupName) return;
    void onUpdate(
      () =>
        client.renameSidebarGroup(currentGroupId, trimmedGroupName, userId),
      onClose,
    );
  }, [client, currentGroupId, onClose, onUpdate, trimmedGroupName, userId]);

  const handleDeleteGroup = useCallback(() => {
    if (!currentGroupId) return;
    Alert.alert(
      t('chat:channel.deleteGroupConfirmTitle', 'Delete current group?'),
      t(
        'chat:channel.deleteGroupConfirmMessage',
        'Channels in this group will be kept.',
      ),
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.delete'),
          style: 'destructive',
          onPress: () =>
            void onUpdate(
              () => client.deleteSidebarGroup(currentGroupId, userId),
              onClose,
            ),
        },
      ],
    );
  }, [client, currentGroupId, onClose, onUpdate, t, userId]);

  const inputStyle = useMemo(
    () => ({
      color: tokens.inkPrimary,
      backgroundColor: tokens.inputBg,
      borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
      borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
    ],
  );

  return (
    <View style={styles.panelStack}>
      <SecondarySection inSheet>
        {groupChoices.map((g) => (
          <GroupChoiceRow
            key={g.id}
            id={g.id}
            name={g.name}
            selected={(currentGroupId || '') === g.id}
            disabled={busy}
            onSelect={handleSelectGroup}
          />
        ))}
      </SecondarySection>

      <TextInput
        accessibilityLabel={t('chat:channel.groupName', 'Group name')}
        placeholder={t('chat:channel.groupName', 'Group name')}
        placeholderTextColor={tokens.inkSecondary}
        value={groupName}
        onChangeText={setGroupName}
        onFocus={handleFocus}
        onBlur={handleBlur}
        style={[buzzTypography.body, styles.input, inputStyle]}
      />

      <SecondarySection inSheet>
        <SecondaryRow
          title={t('chat:channel.createGroup', 'Create group')}
          icon="add"
          showChevron={false}
          disabled={busy || !trimmedGroupName}
          onPress={handleCreateGroup}
        />
        {Boolean(currentGroupId) && (
          <SecondaryRow
            title={t('chat:channel.renameCurrentGroup', 'Rename current group')}
            icon="pencil-outline"
            showChevron={false}
            disabled={busy || !trimmedGroupName}
            onPress={handleRenameGroup}
          />
        )}
        {Boolean(currentGroupId) && (
          <SecondaryRow
            title={t('chat:channel.deleteCurrentGroup', 'Delete current group')}
            icon="trash-outline"
            destructive
            showChevron={false}
            disabled={busy}
            onPress={handleDeleteGroup}
          />
        )}
      </SecondarySection>
    </View>
  );
});

const PinRow = memo(function PinRow({
  senderName,
  body,
}: {
  senderName: string;
  body: string;
}) {
  const tokens = useSecondaryTokens();
  const dynamicStyles = useMemo(
    () => ({
      sender: { color: tokens.inkSecondary },
      body: { color: tokens.inkPrimary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary],
  );

  return (
    <View style={styles.pinRow}>
      <Text style={[buzzTypography.caption, styles.pinSender, dynamicStyles.sender]}>
        {senderName}
      </Text>
      <Text style={[buzzTypography.bodySmall, dynamicStyles.body]}>{body}</Text>
    </View>
  );
});

const ChannelPinsPanel = memo(function ChannelPinsPanel({
  pins,
  participantMap,
}: {
  pins: ChatMessage[];
  participantMap: ReadonlyMap<string, Participant>;
}) {
  const { t } = useTranslation();
  if (!pins.length) {
    return (
      <SecondaryEmptyState
        icon="pin-outline"
        title={t('chat:channel.noPinnedMessagesTitle', 'No pinned messages')}
        description={t(
          'chat:channel.noPinnedMessagesDescription',
          'Important pinned messages will appear here.',
        )}
      />
    );
  }
  return (
    <SecondarySection inSheet>
      {pins.map((msg) => (
        <PinRow
          key={msg.id}
          senderName={participantMap.get(msg.senderId)?.name ?? msg.senderId}
          body={
            msg.content ||
            msg.card?.title ||
            t('chat:message.attachment', 'Attachment')
          }
        />
      ))}
    </SecondarySection>
  );
});

const ChannelPersonPanel = memo(function ChannelPersonPanel({
  person,
  ownerId,
  autoReply,
  busy,
  onOpenActivity,
  onOpenAgent,
  onToggleAutoReply,
  onRemoveMember,
}: {
  person: Participant;
  ownerId?: string;
  autoReply: boolean;
  busy: boolean;
  onOpenActivity: (participant: Participant) => void;
  onOpenAgent: (participant: Participant) => void;
  onToggleAutoReply: (participant: Participant) => void;
  onRemoveMember: (participant: Participant) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleOpenActivity = useCallback(() => {
    onOpenActivity(person);
  }, [onOpenActivity, person]);

  const handleOpenAgent = useCallback(() => {
    onOpenAgent(person);
  }, [onOpenAgent, person]);

  const handleToggleAutoReply = useCallback(() => {
    onToggleAutoReply(person);
  }, [onToggleAutoReply, person]);

  const handleRemove = useCallback(() => {
    Alert.alert(
      t('chat:channel.removeMember', 'Remove member'),
      t('chat:channel.removeMemberConfirm', {
        defaultValue: 'Remove {name} from this channel?',
        name: person.name,
      }),
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.remove'),
          style: 'destructive',
          onPress: () => onRemoveMember(person),
        },
      ],
    );
  }, [onRemoveMember, person, t]);

  const nameStyle = useMemo(
    () => ({ color: tokens.inkPrimary }),
    [tokens.inkPrimary],
  );

  return (
    <View style={styles.panelStack}>
      <View style={styles.personHeader}>
        <BuzzAvatar
          size={48}
          name={person.name}
          uri={person.avatarUrl}
          isAgent={person.role === 'agent'}
          backgroundColor={tokens.rowPressedBg}
        />
        <Text
          numberOfLines={1}
          style={[buzzTypography.title, styles.personName, nameStyle]}
        >
          {person.name}
        </Text>
      </View>

      <SecondarySection inSheet>
        {person.role === 'agent' && (
          <SecondaryRow
            icon="pulse-outline"
            title={t('chat:channel.viewActivity', 'View activity')}
            onPress={handleOpenActivity}
          />
        )}
        {person.role === 'agent' && (
          <SecondaryRow
            icon="person-circle-outline"
            title={t('chat:channel.agentProfile', 'Agent profile')}
            onPress={handleOpenAgent}
          />
        )}
        {person.role === 'agent' && (
          <SecondaryRow
            icon="sparkles-outline"
            title={t('chat:channel.autoReply', 'Auto-reply')}
            showChevron={false}
            trailing={
              <Switch
                accessibilityLabel={t('chat:channel.autoReply', 'Auto-reply')}
                value={autoReply}
                disabled={busy}
                onValueChange={handleToggleAutoReply}
              />
            }
          />
        )}
        <SecondaryRow
          destructive
          icon="person-remove-outline"
          title={t('chat:channel.removeMember', 'Remove member')}
          showChevron={false}
          disabled={busy || (person.role === 'human' && person.id === ownerId)}
          onPress={handleRemove}
        />
      </SecondarySection>
    </View>
  );
});

const ReplyModeRow = memo(function ReplyModeRow({
  mode,
  label,
  selected,
  disabled,
  onSelect,
}: {
  mode: ReplyModeId;
  label: string;
  selected: boolean;
  disabled: boolean;
  onSelect: (mode: ReplyModeId) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onSelect(mode);
  }, [mode, onSelect]);

  return (
    <SecondaryRow
      title={label}
      trailingIcon={selected ? 'checkmark' : undefined}
      trailingIconColor={selected ? tokens.primaryFill : undefined}
      showChevron={false}
      selected={selected}
      disabled={disabled}
      onPress={handlePress}
    />
  );
});

const ChannelRepliesPanel = memo(function ChannelRepliesPanel({
  client,
  channelId,
  currentReplyMode,
  userId,
  busy,
  onUpdate,
  onClose,
}: {
  client: BubaiClient;
  channelId: string;
  currentReplyMode?: string;
  userId: string;
  busy: boolean;
  onUpdate: (
    operation: () => Promise<unknown>,
    after?: () => void,
  ) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  const replyModes = useMemo(
    () =>
      REPLY_MODE_IDS.map((replyMode) => {
        switch (replyMode) {
          case 'follow_source':
            return [
              replyMode,
              t('chat:channel.replyModeFollowSource', 'Follow message source'),
            ] as const;
          case 'always_thread':
            return [
              replyMode,
              t('chat:channel.replyModeAlwaysThread', 'Always reply in thread'),
            ] as const;
          case 'always_main':
            return [
              replyMode,
              t('chat:channel.replyModeAlwaysMain', 'Always reply in channel'),
            ] as const;
          case 'dm_main_channel_thread':
            return [
              replyMode,
              t(
                'chat:channel.replyModeDmMainChannelThread',
                'Reply directly in DM, in thread in channels',
              ),
            ] as const;
        }
      }),
    [t],
  );

  const handleSelectMode = useCallback(
    (replyMode: ReplyModeId) => {
      void onUpdate(
        () =>
          client.updateChannelSettings(channelId, {
            userId,
            replyMode,
          }),
        onClose,
      );
    },
    [channelId, client, onClose, onUpdate, userId],
  );

  return (
    <SecondarySection inSheet>
      {replyModes.map(([replyMode, label]) => (
        <ReplyModeRow
          key={replyMode}
          mode={replyMode}
          label={label}
          selected={replyMode === currentReplyMode}
          disabled={busy}
          onSelect={handleSelectMode}
        />
      ))}
    </SecondarySection>
  );
});

/* ── Main ChannelSettings Component ───────────────────────────────────────── */

export interface ChannelSettingsProps {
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

export const ChannelSettings = memo(function ChannelSettings({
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
  const { t } = useTranslation();
  const { currentUserId: userId } = useBubaiAuth();
  const participantMap = useBubaiParticipantMap();
  const participants = useBubaiParticipants();
  const { client, refreshBootstrap, removeChannel, subscribeWsEvents } =
    useBubaiActions();
  const tokens = useSecondaryTokens();
  const copy = useCopyFeedback();
  const toast = useToast();
  const router = useRouter();
  const sheetScroll = useSheetScrollOffset();

  const [panel, setPanel] = useState<Panel | null>(null);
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

  const title = useMemo(
    () =>
      regular
        ? channel.name
        : groupDmLabel(channel.dmKey, userId, participants) ||
          peer?.name ||
          channel.topic ||
          channel.name,
    [
      channel.dmKey,
      channel.name,
      channel.topic,
      participants,
      peer?.name,
      regular,
      userId,
    ],
  );

  const subtitle = useMemo(() => {
    if (regular) {
      return (
        channel.topic || t('chat:channel.membersCount', { count: members.length })
      );
    }
    if (groupDm) return t('chat:channel.membersCount', { count: members.length });
    return t('common:nav.dm');
  }, [channel.topic, groupDm, members.length, regular, t]);

  const membersById = useMemo(() => {
    const map = new Map<string, ChannelMemberRow>();
    for (let i = 0; i < members.length; i += 1) {
      const m = members[i];
      const key = m.agentId || m.userId;
      if (key) map.set(key, m);
    }
    return map;
  }, [members]);

  const memberPeople = useMemo<Participant[]>(() => {
    const result: Participant[] = [];
    for (let i = 0; i < members.length; i += 1) {
      const row = members[i];
      const memberId = row.agentId || row.userId;
      if (!memberId) continue;
      const role = row.agentId ? 'agent' : 'human';
      const candidate = participantMap.get(memberId);
      const known = candidate && candidate.role === role ? candidate : undefined;
      result.push(
        known ??
          ({ id: memberId, name: memberId, role, status: 'offline' } as Participant),
      );
    }
    return result;
  }, [members, participantMap]);

  const previewMembers = useMemo(
    () => memberPeople.slice(0, 3),
    [memberPeople],
  );

  const run = useCallback(
    async (operation: () => Promise<unknown>, after?: () => void) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      try {
        await operation();
        after?.();
      } catch (error) {
        toast(
          t('common:feedback.actionFailed', {
            defaultValue: 'Action failed: {reason}',
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
    [t, toast],
  );

  const update = useCallback(
    async (operation: () => Promise<unknown>, after?: () => void) =>
      run(async () => {
        await operation();
        await refreshBootstrap();
      }, after),
    [refreshBootstrap, run],
  );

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
      } else if (
        event.type === 'schedule.deleted' &&
        event.payload.channelId === id
      ) {
        setSchedules((prev) =>
          prev.filter((s) => s.id !== event.payload.scheduleId),
        );
      }
    });
    return unsubscribe;
  }, [id, subscribeWsEvents]);

  const activeSchedulesCount = useMemo(
    () => schedules.filter((s) => s.enabled).length,
    [schedules],
  );

  const closePanel = useCallback(() => {
    setPanel((current) => (current === 'person' ? returnTo : null));
  }, [returnTo]);

  const dismissAllPanels = useCallback(() => {
    setReturnTo(null);
    setPanel(null);
  }, []);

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

  const showPerson = useCallback((who: Participant) => {
    setPanel((current) => {
      setReturnTo(current === 'members' ? 'members' : null);
      return 'person';
    });
    setPerson(who);
  }, []);

  const changeMember = useCallback(
    (who: Participant, operation: 'add' | 'remove' | 'toggle') => {
      if (!client) return;
      const identity =
        who.role === 'agent' ? { agentId: who.id } : { userId: who.id };
      void run(
        async () => {
          if (operation === 'remove') {
            await client.removeChannelMember(id, identity);
          } else {
            await client.upsertChannelMember(
              id,
              operation === 'toggle'
                ? { ...identity, autoReply: !membersById.get(who.id)?.autoReply }
                : identity,
            );
          }
          setMembers((await client.getChannelMembers(id)).members);
          await refreshBootstrap();
        },
        operation === 'remove' ? closePanel : undefined,
      );
    },
    [client, closePanel, id, membersById, refreshBootstrap, run, setMembers],
  );

  const handleAddMember = useCallback(
    (who: Participant) => changeMember(who, 'add'),
    [changeMember],
  );
  const handleToggleAutoReply = useCallback(
    (who: Participant) => changeMember(who, 'toggle'),
    [changeMember],
  );
  const handleRemoveMember = useCallback(
    (who: Participant) => changeMember(who, 'remove'),
    [changeMember],
  );

  const handleStar = useCallback(() => {
    if (!client) return;
    void update(() =>
      client.placeChannel(id, { userId, starred: !channel.starred }),
    );
  }, [channel.starred, client, id, update, userId]);

  const handleMute = useCallback(() => {
    if (!client) return;
    void update(() => client.muteChannel(id, { userId, muted: !channel.muted }));
  }, [channel.muted, client, id, update, userId]);

  const handleMarkUnread = useCallback(() => {
    if (!client) return;
    void update(() => client.markChannelUnread(id, { userId }), leave);
  }, [client, id, leave, update, userId]);

  const handleTogglePinChannel = useCallback(() => {
    if (!client) return;
    void update(() => client.setChannelPin(id, userId, !channel.pinned));
  }, [channel.pinned, client, id, update, userId]);

  const handleCopyChannelId = useCallback(() => {
    copy(id, t('chat:channel.copiedChannelId', 'Channel ID copied'));
  }, [copy, id, t]);

  const handleHideChannel = useCallback(() => {
    if (!client) return;
    void update(async () => {
      await client.hideChannel(id, { userId, hidden: true });
      removeChannel(id);
    }, leave);
  }, [client, id, leave, removeChannel, update, userId]);

  const handleArchiveChannel = useCallback(() => {
    if (!client) return;
    Alert.alert(
      t('chat:channel.archiveConfirmTitle', 'Archive this channel?'),
      undefined,
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('chat:channel.archiveAction', 'Archive'),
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
      ],
    );
  }, [client, id, leave, t, update, userId]);

  const handleDeleteChannel = useCallback(() => {
    if (!client) return;
    Alert.alert(
      t(
        'chat:channel.deleteConfirmTitle',
        'Permanently delete this channel and its messages?',
      ),
      undefined,
      [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.delete'),
          style: 'destructive',
          onPress: () =>
            void update(async () => {
              await client.deleteChannel(id, userId);
              removeChannel(id);
            }, leave),
        },
      ],
    );
  }, [client, id, leave, removeChannel, t, update, userId]);

  const handleOpenEdit = useCallback(() => setPanel('edit'), []);
  const handleOpenDmAdd = useCallback(() => setPanel('dmAdd'), []);
  const handleOpenMembers = useCallback(() => setPanel('members'), []);
  const handleOpenAddMember = useCallback(
    () => setPanel(groupDm ? 'dmAdd' : 'add'),
    [groupDm],
  );
  const handleOpenGroups = useCallback(() => setPanel('groups'), []);
  const handleOpenPins = useCallback(() => setPanel('pins'), []);
  const handleOpenReplies = useCallback(() => setPanel('replies'), []);
  const handleOpenSchedules = useCallback(() => {
    void refreshSchedules();
    setPanel('schedules');
  }, [refreshSchedules]);

  const handleOpenPeerAgent = useCallback(() => {
    if (peer) openAgent(peer);
  }, [openAgent, peer]);

  const handleDmMemberOpen = useCallback(
    (next: Channel) => {
      if (next.id === id) setPanel(null);
      else router.replace({ pathname: '/channel/[id]', params: { id: next.id } });
      void refreshBootstrap().catch(() => {});
    },
    [id, refreshBootstrap, router],
  );

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      iconBox: {
        backgroundColor: tokens.cardBg,
        borderColor: tokens.cardBorder,
      },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
    }),
    [tokens.cardBg, tokens.cardBorder, tokens.inkPrimary, tokens.inkSecondary, tokens.pageBg],
  );

  const panelTitles = useMemo<Record<Panel, string>>(
    () => ({
      edit: t('chat:channel.editChannel', 'Edit channel'),
      members: t('chat:channel.members', 'Members'),
      add: t('chat:channel.addMembers', 'Add members'),
      dmAdd: t('chat:channel.addMembers', 'Add members'),
      groups: t('chat:channel.moveToGroup', 'Move to group'),
      replies: t('chat:channel.replyMode', 'Reply mode'),
      pins: t('chat:channel.pinnedMessages', 'Pinned messages'),
      schedules: t('agents:schedule.title'),
      person: t('chat:channel.member', 'Member'),
    }),
    [t],
  );

  if (!client) return null;

  const needsKeyboard =
    panel === 'edit' ||
    panel === 'groups' ||
    panel === 'members' ||
    panel === 'add' ||
    panel === 'dmAdd';
  const showBackInSheet = panel === 'person' && returnTo === 'members';

  return (
    <SafeAreaView
      style={[styles.root, dynamicStyles.root]}
      edges={['top', 'bottom']}
    >
      <View
        style={styles.flexOne}
        collapsable={false}
        accessibilityElementsHidden={panel !== null}
        importantForAccessibility={panel ? 'no-hide-descendants' : 'auto'}
      >
        <SecondaryHeader
          variant="back"
          title={
            regular
              ? t('chat:channel.channelDetails', 'Channel details')
              : t('chat:channel.conversationDetails', 'Conversation details')
          }
          leftLabel={t('chat:channel.closeDetails', 'Close channel details')}
          onLeftPress={close}
        />

        <ScrollView
          contentContainerStyle={styles.detailContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* Compact Identity */}
          <View style={styles.identity}>
            {peer ? (
              <BuzzAvatar
                name={title}
                uri={peer.avatarUrl}
                isAgent={peer.role === 'agent'}
                size={48}
                backgroundColor={tokens.rowPressedBg}
              />
            ) : (
              <View style={[styles.symbolBox, dynamicStyles.iconBox]}>
                {groupDm ? (
                  <Ionicons name="people" size={22} color={tokens.inkPrimary} />
                ) : channel.visibility === 'private' ? (
                  <Ionicons
                    name="lock-closed-outline"
                    size={20}
                    color={tokens.inkPrimary}
                  />
                ) : (
                  <Text style={[styles.hashSymbol, dynamicStyles.inkPrimary]}>
                    #
                  </Text>
                )}
              </View>
            )}
            <View style={styles.identityBody}>
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={[buzzTypography.title, dynamicStyles.inkPrimary]}
              >
                {title}
              </Text>
              <Text
                numberOfLines={1}
                style={[buzzTypography.caption, dynamicStyles.inkSecondary]}
              >
                {subtitle}
              </Text>
            </View>
          </View>

          {/* 3 Equal-Width Quick Tiles */}
          <View style={styles.quickRow}>
            <QuickTile
              icon={channel.starred ? 'star' : 'star-outline'}
              label={
                channel.starred
                  ? t('chat:channel.unstar', 'Unstar')
                  : t('chat:channel.star', 'Star')
              }
              active={Boolean(channel.starred)}
              disabled={busy}
              onPress={handleStar}
            />
            <QuickTile
              icon={
                channel.muted
                  ? 'notifications-outline'
                  : 'notifications-off-outline'
              }
              label={
                channel.muted
                  ? t('chat:channel.unmuteShort', 'Unmute')
                  : t('chat:channel.muteShort', 'Mute')
              }
              active={Boolean(channel.muted)}
              disabled={busy}
              onPress={handleMute}
            />
            {regular ? (
              <QuickTile
                icon="pencil-outline"
                label={t('common:actions.edit')}
                onPress={handleOpenEdit}
              />
            ) : (
              <QuickTile
                icon="person-add-outline"
                label={t('common:actions.add')}
                onPress={handleOpenDmAdd}
              />
            )}
          </View>

          {/* Section 1: Members */}
          {regular || groupDm ? (
            <SecondarySection
              title={t('chat:channel.membersCount', { count: members.length })}
              headerTestID="channel-member-list"
              headerAccessibilityLabel={t(
                'chat:channel.viewMembers',
                'View channel members',
              )}
              onHeaderPress={handleOpenMembers}
              dividerInset={60}
            >
              <SecondaryRow
                icon="add-circle-outline"
                title={t('chat:channel.addMembers', 'Add members')}
                onPress={handleOpenAddMember}
              />
              {previewMembers.map((who) => (
                <MemberRow
                  key={`${who.role}:${who.id}`}
                  who={who}
                  ownerId={ownerId}
                  userId={userId}
                  onOpenAgent={openAgent}
                  onShowPerson={showPerson}
                />
              ))}
              {memberPeople.length > 3 && (
                <SecondaryRow
                  icon="people-outline"
                  title={t('chat:channel.viewAllMembers', {
                    defaultValue: 'View all {count} members',
                    count: members.length,
                  })}
                  onPress={handleOpenMembers}
                />
              )}
            </SecondarySection>
          ) : (
            <SecondarySection title={t('chat:channel.members', 'Members')}>
              {peer?.role === 'agent' && (
                <SecondaryRow
                  icon="person-circle-outline"
                  title={t('chat:channel.agentProfile', 'Agent profile')}
                  onPress={handleOpenPeerAgent}
                />
              )}
              <SecondaryRow
                icon="people-outline"
                title={t('chat:channel.members', 'Members')}
                onPress={handleOpenMembers}
              />
            </SecondarySection>
          )}

          {/* Section 2: Channel Settings & Content */}
          <SecondarySection
            title={t(
              'chat:channel.settingsAndContent',
              'Channel settings & content',
            )}
          >
            <SecondaryRow
              icon="folder-open-outline"
              title={t('chat:channel.moveToGroup', 'Move to group')}
              onPress={handleOpenGroups}
            />
            <SecondaryRow
              icon="push-outline"
              title={
                channel.pinned
                  ? t('chat:channel.unpinConversation', 'Unpin conversation')
                  : t('chat:channel.pinConversation', 'Pin conversation')
              }
              showChevron={false}
              disabled={busy}
              onPress={handleTogglePinChannel}
            />
            <SecondaryRow
              icon="pin-outline"
              title={t('chat:channel.pinnedMessages', 'Pinned messages')}
              value={pins.length > 0 ? String(pins.length) : undefined}
              valueTabular
              onPress={handleOpenPins}
            />
            <SecondaryRow
              icon="time-outline"
              title={t('agents:schedule.title')}
              value={
                activeSchedulesCount > 0
                  ? String(activeSchedulesCount)
                  : undefined
              }
              valueTabular
              onPress={handleOpenSchedules}
            />
            {regular && (
              <SecondaryRow
                icon="chatbubbles-outline"
                title={t('chat:channel.replyMode', 'Reply mode')}
                onPress={handleOpenReplies}
              />
            )}
            <SecondaryRow
              icon="mail-outline"
              title={t('chat:channel.markUnread', 'Mark as unread')}
              showChevron={false}
              disabled={busy}
              onPress={handleMarkUnread}
            />
            <SecondaryRow
              icon="copy-outline"
              title={t('chat:channel.copyChannelId', 'Copy channel ID')}
              showChevron={false}
              onPress={handleCopyChannelId}
            />
          </SecondarySection>

          {/* Section 3: Management & Danger */}
          <SecondarySection
            title={t(
              'chat:channel.managementAndDanger',
              'Management & danger zone',
            )}
            style={styles.dangerSection}
          >
            <SecondaryRow
              icon="eye-off-outline"
              title={t('chat:channel.hide', 'Hide')}
              showChevron={false}
              disabled={busy}
              onPress={handleHideChannel}
            />
            {regular && (
              <SecondaryRow
                icon="archive-outline"
                title={t('chat:channel.archiveChannel', 'Archive channel')}
                showChevron={false}
                disabled={busy}
                onPress={handleArchiveChannel}
              />
            )}
            {regular && (
              <SecondaryRow
                icon="trash-outline"
                title={t('chat:channel.deleteChannel', 'Delete channel')}
                destructive
                showChevron={false}
                disabled={busy}
                onPress={handleDeleteChannel}
              />
            )}
          </SecondarySection>
        </ScrollView>
      </View>

      {/* Single 120Hz Reanimated BuzzBottomSheet for all 9 subpanels */}
      <BuzzBottomSheet
        visible={panel !== null}
        onClose={dismissAllPanels}
        backdropLabel={t('chat:channel.closePanel', 'Close panel')}
        keyboardAvoiding={needsKeyboard}
        scrollOffsetRef={sheetScroll.scrollOffsetRef}
        scrollAtTop={sheetScroll.atTop}
        surfaceColor={tokens.sheetBg}
        sheetStyle={styles.panelSheet}
        header={
          <SecondarySheetHeader
            title={panel ? panelTitles[panel] : ''}
            onBack={showBackInSheet ? closePanel : undefined}
            onClose={closePanel}
            closeTestID="sheet-close"
          />
        }
      >
        <ScrollView
          key={panel ?? 'closed'}
          keyboardShouldPersistTaps="handled"
          onScroll={sheetScroll.onScroll}
          scrollEventThrottle={sheetScroll.scrollEventThrottle}
          contentContainerStyle={styles.sheetContent}
        >
          {panel === 'dmAdd' && (
            <DmMemberPicker
              client={client}
              channel={channel}
              participants={participants}
              onOpen={handleDmMemberOpen}
            />
          )}
          {panel === 'edit' && (
            <ChannelEditPanel
              client={client}
              channel={channel}
              userId={userId}
              busy={busy}
              onUpdate={update}
              onClose={closePanel}
            />
          )}
          {(panel === 'members' || panel === 'add') && (
            <ChannelMembersPanel
              mode={panel}
              participants={participants}
              memberPeople={memberPeople}
              membersById={membersById}
              ownerId={ownerId}
              userId={userId}
              busy={busy}
              onAddMember={handleAddMember}
              onOpenAgent={openAgent}
              onShowPerson={showPerson}
            />
          )}
          {panel === 'person' && person && (
            <ChannelPersonPanel
              person={person}
              ownerId={ownerId}
              autoReply={Boolean(membersById.get(person.id)?.autoReply)}
              busy={busy}
              onOpenActivity={openActivity}
              onOpenAgent={openAgent}
              onToggleAutoReply={handleToggleAutoReply}
              onRemoveMember={handleRemoveMember}
            />
          )}
          {panel === 'pins' && (
            <ChannelPinsPanel pins={pins} participantMap={participantMap} />
          )}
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
            <ChannelRepliesPanel
              client={client}
              channelId={id}
              currentReplyMode={channel.replyMode}
              userId={userId}
              busy={busy}
              onUpdate={update}
              onClose={closePanel}
            />
          )}
          {panel === 'groups' && (
            <ChannelGroupsPanel
              client={client}
              channelId={id}
              currentGroupId={channel.groupId}
              userId={userId}
              busy={busy}
              onUpdate={update}
              onClose={closePanel}
            />
          )}
        </ScrollView>
      </BuzzBottomSheet>
    </SafeAreaView>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  flexOne: {
    flex: 1,
  },
  detailContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xxs,
    paddingBottom: buzzGrid.xl,
    gap: buzzGrid.xs,
  },
  identity: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 2,
    paddingVertical: buzzGrid.half,
  },
  identityBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  symbolBox: {
    width: 48,
    height: 48,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hashSymbol: {
    fontSize: 22,
    fontWeight: '700',
  },
  quickRow: {
    flexDirection: 'row',
    gap: 10,
  },
  quickTile: {
    flex: 1,
    height: 60,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: buzzGrid.xxs,
  },
  quickTileLabel: {
    fontWeight: '500',
  },
  memberRowWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  memberMenuHit: {
    width: 44,
    height: 44,
    marginRight: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  memberMenuCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dangerSection: {
    marginTop: buzzGrid.xxs,
  },
  panelSheet: {
    maxHeight: '86%',
  },
  sheetContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.twelve,
    paddingBottom: buzzGrid.sm,
  },
  panelStack: {
    gap: buzzGrid.twelve,
  },
  fieldGroup: {
    gap: 6,
  },
  input: {
    minHeight: 46,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.twelve,
  },
  multiline: {
    minHeight: 96,
    paddingVertical: 10,
    textAlignVertical: 'top',
  },
  sheetPrimaryBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinRow: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: 4,
  },
  pinSender: {
    fontWeight: '600',
  },
  personHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.half,
    paddingVertical: buzzGrid.half,
  },
  personName: {
    flex: 1,
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.82,
  },
});
