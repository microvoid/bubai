import type { AgentDetail, BotmuxSession, BubaiClient } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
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
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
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
  BuzzBottomSheet,
  useSheetScrollOffset,
} from '@/components/BuzzBottomSheet';
import { BuzzBadge } from '@/components/BuzzComponents';
import { BuzzPageModal } from '@/components/BuzzPageModal';
import { useCopyFeedback, useToast } from '@/components/CopyFeedback';
import {
  SecondaryEmptyState,
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  SecondarySegmentedBar,
  SecondarySheetHeader,
  useSecondaryTokens,
  type SecondarySegmentOption,
} from '@/components/SecondarySurface';
import { displayLabel } from '@/services/displayLabels';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiSelector,
  type BubaiStateSnapshot,
} from '@/store/BubaiProvider';

type ManageTab = 'info' | 'channels' | 'runtime';
type SessionOp = 'restart' | 'close' | 'resume';
type AgentChannelItem = AgentDetail['channels'][number];

interface SelectableChannel {
  id: string;
  name: string;
}

const TERMINAL_BTN_HIT_SLOP = { top: 4, bottom: 4, left: 4, right: 4 } as const;

function selectJoinableChannels(state: BubaiStateSnapshot): SelectableChannel[] {
  const result: SelectableChannel[] = [];
  for (let i = 0; i < state.channels.length; i += 1) {
    const c = state.channels[i];
    if (c.kind !== 'dm' && !c.archived) {
      result.push({ id: c.id, name: c.name });
    }
  }
  return result;
}

function selectableChannelsEqual(
  a: SelectableChannel[],
  b: SelectableChannel[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name) return false;
  }
  return true;
}

function sessionState(s: BotmuxSession): string {
  return (s.state || s.status || 'active').toLowerCase();
}

function sessionScore(s: BotmuxSession): number {
  return s.lastActivityAt ?? s.lastMessageAt ?? s.spawnedAt ?? 0;
}

/* ── Subview 1: Basic Config ──────────────────────────────────────────────── */

const ManageInfoTab = memo(function ManageInfoTab({
  agent,
  archiving,
  onOpenInstructions,
  onOpenEdit,
  onCopyWorkingDir,
  onToggleArchive,
}: {
  agent: AgentDetail;
  archiving: boolean;
  onOpenInstructions: () => void;
  onOpenEdit: () => void;
  onCopyWorkingDir: (dir: string) => void;
  onToggleArchive: () => void;
}) {
  const { t } = useTranslation();
  const isOnline = agent.status === 'online';
  const hasInstructions = Boolean(agent.systemPrompt?.trim());

  const handleInstructionsPress = useCallback(() => {
    if (hasInstructions) {
      onOpenInstructions();
    } else {
      onOpenEdit();
    }
  }, [hasInstructions, onOpenEdit, onOpenInstructions]);

  const handleCopyDir = useCallback(() => {
    if (!agent.workingDir) return;
    onCopyWorkingDir(agent.workingDir);
  }, [agent.workingDir, onCopyWorkingDir]);

  return (
    <View style={styles.tabBody}>
      <SecondarySection
        title={t('agents:profile.aboutAndInstructions', 'About & Instructions')}
      >
        <SecondaryRow
          title={t('agents:profile.description', 'Description')}
          subtitle={
            agent.description?.trim() ||
            t('agents:manage.notSetTapToEdit', 'Not set, tap to edit')
          }
          subtitleLines={2}
          onPress={onOpenEdit}
        />
        <SecondaryRow
          title={t('agents:profile.instructions', 'System instructions')}
          subtitle={
            agent.systemPrompt?.trim() ||
            t('agents:profile.notSetTapToAdd', 'Not set, tap to add')
          }
          subtitleLines={3}
          onPress={handleInstructionsPress}
        />
      </SecondarySection>

      <SecondarySection title={t('agents:profile.runtime', 'Runtime')}>
        <SecondaryRow
          title={t('agents:manage.runtimeCli', 'Runtime / CLI')}
          subtitle={agent.cliId}
          showChevron={false}
          trailing={
            <BuzzBadge
              label={
                isOnline ? t('agents:status.online') : t('agents:status.offline')
              }
              tone={isOnline ? 'success' : 'neutral'}
            />
          }
        />
        <SecondaryRow
          title={t('agents:profile.workingDir', 'Working directory')}
          subtitle={
            agent.workingDir || t('agents:profile.notConfigured', 'Not configured')
          }
          trailingIcon={agent.workingDir ? 'copy-outline' : undefined}
          showChevron={false}
          onPress={agent.workingDir ? handleCopyDir : undefined}
        />
      </SecondarySection>

      <SecondarySection style={styles.dangerSection}>
        <SecondaryRow
          title={
            agent.archived
              ? t('agents:profile.restoreAgent', 'Restore agent')
              : t('agents:profile.archiveAgent', 'Archive agent')
          }
          icon={agent.archived ? 'refresh-outline' : 'archive-outline'}
          destructive={!agent.archived}
          showChevron={false}
          disabled={archiving}
          onPress={onToggleArchive}
        />
      </SecondarySection>
    </View>
  );
});

/* ── Subview 2: Channels ──────────────────────────────────────────────────── */

const ManageChannelRow = memo(function ManageChannelRow({
  channel,
  onOpenChannel,
  onToggleAutoReply,
  onRemoveChannel,
}: {
  channel: AgentChannelItem;
  onOpenChannel: (channelId: string) => void;
  onToggleAutoReply: (channelId: string, enabled: boolean) => void;
  onRemoveChannel: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleOpen = useCallback(() => {
    onOpenChannel(channel.channelId);
  }, [channel.channelId, onOpenChannel]);

  const handleToggle = useCallback(
    (enabled: boolean) => {
      onToggleAutoReply(channel.channelId, enabled);
    },
    [channel.channelId, onToggleAutoReply],
  );

  const handleRemove = useCallback(() => {
    onRemoveChannel(channel.channelId);
  }, [channel.channelId, onRemoveChannel]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      pressed: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const channelPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.channelInfoBtn,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  const renderRemoveIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View style={[styles.iconCircle, pressed && dynamicStyles.pressed]}>
        <Ionicons name="trash-outline" size={18} color={tokens.inkSecondary} />
      </View>
    ),
    [dynamicStyles.pressed, tokens.inkSecondary],
  );

  return (
    <View style={styles.channelRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('agents:manage.openChannelLabel', {
          defaultValue: 'Open channel {name}',
          name: channel.name,
        })}
        onPress={handleOpen}
        style={channelPressableStyle}
      >
        <Text
          numberOfLines={1}
          style={[buzzTypography.titleSmall, dynamicStyles.inkPrimary]}
        >
          #{channel.name}
        </Text>
        <Text style={[buzzTypography.caption, dynamicStyles.inkSecondary]}>
          {t('agents:channels.autoReply', 'Auto-reply')}
        </Text>
      </Pressable>

      <Switch
        accessibilityLabel={t('agents:manage.autoReplyToggleLabel', {
          defaultValue: 'Auto-reply in {name}',
          name: channel.name,
        })}
        value={channel.autoReply}
        onValueChange={handleToggle}
      />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('agents:manage.removeFromChannelLabel', {
          defaultValue: 'Remove from channel {name}',
          name: channel.name,
        })}
        onPress={handleRemove}
        style={styles.actionHitTarget}
      >
        {renderRemoveIcon}
      </Pressable>
    </View>
  );
});

const ManageChannelsTab = memo(function ManageChannelsTab({
  channels,
  hasUnjoinedChannels,
  onOpenAddChannel,
  onOpenChannel,
  onToggleAutoReply,
  onRemoveChannel,
}: {
  channels: readonly AgentChannelItem[];
  hasUnjoinedChannels: boolean;
  onOpenAddChannel: () => void;
  onOpenChannel: (channelId: string) => void;
  onToggleAutoReply: (channelId: string, enabled: boolean) => void;
  onRemoveChannel: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.tabBody}>
      {hasUnjoinedChannels && (
        <SecondarySection>
          <SecondaryRow
            title={t('agents:manage.addToChannel', 'Add to channel')}
            icon="add-circle-outline"
            onPress={onOpenAddChannel}
          />
        </SecondarySection>
      )}

      {channels.length === 0 ? (
        <SecondaryEmptyState
          icon="chatbubbles-outline"
          title={t('agents:channels.emptyTitle', 'No channels joined yet')}
          description={t(
            'agents:manage.channelsEmptyDesc',
            'Add this agent to a channel to manage auto-reply here.',
          )}
          actionLabel={
            hasUnjoinedChannels
              ? t('agents:manage.addToChannel', 'Add to channel')
              : undefined
          }
          onAction={hasUnjoinedChannels ? onOpenAddChannel : undefined}
        />
      ) : (
        <SecondarySection
          title={t('agents:manage.joinedChannelsSection', {
            defaultValue: 'Joined channels · {count}',
            count: channels.length,
          })}
        >
          {channels.map((ch) => (
            <ManageChannelRow
              key={ch.channelId}
              channel={ch}
              onOpenChannel={onOpenChannel}
              onToggleAutoReply={onToggleAutoReply}
              onRemoveChannel={onRemoveChannel}
            />
          ))}
        </SecondarySection>
      )}
    </View>
  );
});

/* ── Subview 3: Terminal Sessions ─────────────────────────────────────────── */

const ManageSessionRow = memo(function ManageSessionRow({
  session,
  isCurrent,
  disabled,
  onOpenTerminal,
  onOpenActions,
}: {
  session: BotmuxSession;
  isCurrent: boolean;
  disabled: boolean;
  onOpenTerminal: (sessionId: string) => void;
  onOpenActions: (session: BotmuxSession) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const st = sessionState(session);
  const isLive = st !== 'closed' && st !== 'offline';
  const title = session.channelName
    ? `#${session.channelName}`
    : session.title || session.sessionId.slice(0, 8);
  const shortId = session.sessionId.slice(0, 12);

  const handleOpenTerminal = useCallback(() => {
    onOpenTerminal(session.sessionId);
  }, [onOpenTerminal, session.sessionId]);

  const handleOpenActions = useCallback(() => {
    onOpenActions(session);
  }, [onOpenActions, session]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      terminalBtn: { backgroundColor: tokens.rowPressedBg },
      pressedCircle: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const terminalBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.terminalBtn,
      dynamicStyles.terminalBtn,
      pressed && styles.pressedFade,
    ],
    [dynamicStyles.terminalBtn],
  );

  const renderMoreIcon = useCallback(
    ({ pressed }: PressableStateCallbackType) => (
      <View
        style={[
          styles.iconCircle,
          pressed && !disabled && dynamicStyles.pressedCircle,
        ]}
      >
        <Ionicons
          name="ellipsis-horizontal"
          size={19}
          color={tokens.inkSecondary}
        />
      </View>
    ),
    [disabled, dynamicStyles.pressedCircle, tokens.inkSecondary],
  );

  return (
    <View style={styles.sessionRow}>
      <View style={styles.sessionInfo}>
        <View style={styles.sessionTitleRow}>
          <Text
            numberOfLines={1}
            style={[
              buzzTypography.titleSmall,
              styles.sessionTitle,
              dynamicStyles.inkPrimary,
            ]}
          >
            {isCurrent
              ? t('agents:manage.currentChannelSession', {
                  defaultValue: '{title} · Current channel',
                  title,
                })
              : title}
          </Text>
          <BuzzBadge
            label={displayLabel(st)}
            tone={isLive ? 'success' : 'neutral'}
          />
        </View>
        <Text
          numberOfLines={1}
          style={[styles.monoSmall, dynamicStyles.inkSecondary]}
        >
          {shortId}
        </Text>
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('agents:manage.openTerminalLabel', {
          defaultValue: 'Open terminal {title}',
          title,
        })}
        hitSlop={TERMINAL_BTN_HIT_SLOP}
        onPress={handleOpenTerminal}
        style={terminalBtnStyle}
      >
        <Text style={[buzzTypography.label, dynamicStyles.inkPrimary]}>
          {t('agents:terminal.shortLabel', 'Terminal')}
        </Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('agents:manage.moreActionsLabel', {
          defaultValue: 'More actions for {title}',
          title,
        })}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={handleOpenActions}
        style={[styles.actionHitTarget, disabled && styles.disabled]}
      >
        {renderMoreIcon}
      </Pressable>
    </View>
  );
});

const ManageRuntimeTab = memo(function ManageRuntimeTab({
  sessions,
  activeChannelId,
  busy,
  onOpenTerminal,
  onOpenSessionActions,
}: {
  sessions: readonly BotmuxSession[];
  activeChannelId?: string;
  busy: boolean;
  onOpenTerminal: (sessionId: string) => void;
  onOpenSessionActions: (session: BotmuxSession) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.tabBody}>
      {sessions.length === 0 ? (
        <SecondaryEmptyState
          icon="terminal-outline"
          title={t('agents:manage.noSessionsTitle', 'No terminal sessions')}
          description={t(
            'agents:manage.noSessionsDesc',
            'Sessions started by this agent in channels will appear here.',
          )}
        />
      ) : (
        <SecondarySection
          title={t('agents:terminal.sessionsSection', {
            defaultValue: 'Terminal sessions · {count}',
            count: sessions.length,
          })}
        >
          {sessions.map((s) => (
            <ManageSessionRow
              key={s.sessionId}
              session={s}
              isCurrent={Boolean(
                activeChannelId && s.channelId === activeChannelId,
              )}
              disabled={busy}
              onOpenTerminal={onOpenTerminal}
              onOpenActions={onOpenSessionActions}
            />
          ))}
        </SecondarySection>
      )}
    </View>
  );
});

/* ── On-Demand Sheets & Modals ────────────────────────────────────────────── */

const EditAgentSheet = memo(function EditAgentSheet({
  agent,
  client,
  onClose,
  onSaved,
  toast,
}: {
  agent: AgentDetail;
  client: BubaiClient | null;
  onClose: () => void;
  onSaved: (updated: AgentDetail) => void;
  toast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();
  const [editName, setEditName] = useState(agent.name);
  const [editDesc, setEditDesc] = useState(agent.description);
  const [editAvatar, setEditAvatar] = useState(agent.avatarUrl);
  const [editPrompt, setEditPrompt] = useState(agent.systemPrompt);
  const [focusedField, setFocusedField] = useState<
    'name' | 'desc' | 'avatar' | 'prompt' | null
  >(null);
  const [saving, setSaving] = useState(false);

  const handleFocusName = useCallback(() => setFocusedField('name'), []);
  const handleFocusDesc = useCallback(() => setFocusedField('desc'), []);
  const handleFocusAvatar = useCallback(() => setFocusedField('avatar'), []);
  const handleFocusPrompt = useCallback(() => setFocusedField('prompt'), []);
  const handleBlur = useCallback(() => setFocusedField(null), []);
  const handleDescChange = useCallback(
    (text: string) => setEditDesc(text.slice(0, 280)),
    [],
  );

  const handleSave = useCallback(() => {
    if (!client || saving) return;
    setSaving(true);
    void client
      .updateAgent(agent.id, {
        displayName: editName.trim() || null,
        description: editDesc.trim().slice(0, 280) || null,
        avatarUrl: editAvatar.trim() || null,
        systemPrompt: editPrompt,
      })
      .then(({ agent: updated }) => {
        onSaved(updated);
        onClose();
        void Haptics.notificationAsync(
          Haptics.NotificationFeedbackType.Success,
        ).catch(() => {});
      })
      .catch((err) => {
        toast(
          t('agents:profile.saveFailed', {
            defaultValue: 'Failed to save: {reason}',
            reason:
              err instanceof Error
                ? err.message
                : t('common:feedback.unexpectedError'),
          }),
        );
      })
      .finally(() => {
        setSaving(false);
      });
  }, [
    agent.id,
    client,
    editAvatar,
    editDesc,
    editName,
    editPrompt,
    onClose,
    onSaved,
    saving,
    t,
    toast,
  ]);

  const dynamicStyles = useMemo(() => {
    const fieldBorder = (field: 'name' | 'desc' | 'avatar' | 'prompt') => ({
      color: tokens.inkPrimary,
      backgroundColor: tokens.inputBg,
      borderColor:
        focusedField === field ? tokens.primaryFill : tokens.cardBorder,
      borderWidth: focusedField === field ? 1.5 : StyleSheet.hairlineWidth,
    });
    return {
      label: { color: tokens.inkSecondary },
      nameInput: fieldBorder('name'),
      descInput: fieldBorder('desc'),
      avatarInput: fieldBorder('avatar'),
      promptInput: fieldBorder('prompt'),
    };
  }, [
    focusedField,
    tokens.cardBorder,
    tokens.inkPrimary,
    tokens.inkSecondary,
    tokens.inputBg,
    tokens.primaryFill,
  ]);

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('agents:manage.closeEditProfile', 'Close edit profile')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      sheetStyle={styles.tallSheet}
      header={
        <SecondarySheetHeader
          title={t('agents:manage.editProfile', 'Edit profile')}
          actionText={
            saving
              ? t('common:status.saving', 'Saving…')
              : t('common:actions.save')
          }
          actionLabel={t('agents:manage.saveProfileLabel', 'Save agent profile')}
          actionDisabled={saving}
          onAction={handleSave}
        />
      }
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetScrollContent}
      >
        <View style={styles.fieldGroup}>
          <Text style={[buzzTypography.caption, dynamicStyles.label]}>
            {t('agents:manage.displayName', 'Display name')}
          </Text>
          <TextInput
            accessibilityLabel={t('agents:manage.displayName', 'Display name')}
            value={editName}
            onChangeText={setEditName}
            onFocus={handleFocusName}
            onBlur={handleBlur}
            editable={!saving}
            placeholder={t('agents:manage.agentNamePlaceholder', 'Agent name')}
            placeholderTextColor={tokens.inkSecondary}
            style={[buzzTypography.body, styles.input, dynamicStyles.nameInput]}
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[buzzTypography.caption, dynamicStyles.label]}>
            {t('agents:manage.descriptionCounter', {
              defaultValue: 'Description ({count}/280)',
              count: editDesc.length,
            })}
          </Text>
          <TextInput
            accessibilityLabel={t('agents:profile.description', 'Description')}
            value={editDesc}
            onChangeText={handleDescChange}
            onFocus={handleFocusDesc}
            onBlur={handleBlur}
            editable={!saving}
            placeholder={t(
              'agents:profile.descriptionPlaceholder',
              'What is this agent good at?',
            )}
            placeholderTextColor={tokens.inkSecondary}
            style={[buzzTypography.body, styles.input, dynamicStyles.descInput]}
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[buzzTypography.caption, dynamicStyles.label]}>
            {t('agents:manage.avatarUrl', 'Avatar URL')}
          </Text>
          <TextInput
            accessibilityLabel={t('agents:manage.avatarUrl', 'Avatar URL')}
            value={editAvatar}
            onChangeText={setEditAvatar}
            onFocus={handleFocusAvatar}
            onBlur={handleBlur}
            editable={!saving}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="https://…"
            placeholderTextColor={tokens.inkSecondary}
            style={[
              buzzTypography.body,
              styles.input,
              dynamicStyles.avatarInput,
            ]}
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[buzzTypography.caption, dynamicStyles.label]}>
            {t('agents:profile.instructions', 'System instructions')}
          </Text>
          <TextInput
            accessibilityLabel={t('agents:profile.instructions', 'System instructions')}
            value={editPrompt}
            onChangeText={setEditPrompt}
            onFocus={handleFocusPrompt}
            onBlur={handleBlur}
            editable={!saving}
            multiline
            textAlignVertical="top"
            placeholder={t(
              'agents:manage.instructionsPlaceholder',
              'Define this agent’s role and response guidelines…',
            )}
            placeholderTextColor={tokens.inkSecondary}
            style={[
              buzzTypography.bodySmall,
              styles.textarea,
              dynamicStyles.promptInput,
            ]}
          />
        </View>
      </ScrollView>
    </BuzzBottomSheet>
  );
});

const InstructionsSheet = memo(function InstructionsSheet({
  visible,
  systemPrompt,
  onClose,
  onDismissed,
  onRequestEdit,
}: {
  visible: boolean;
  systemPrompt: string;
  onClose: () => void;
  onDismissed: () => void;
  onRequestEdit: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();

  const textStyle = useMemo(
    () => ({ color: tokens.inkPrimary }),
    [tokens.inkPrimary],
  );

  return (
    <BuzzBottomSheet
      visible={visible}
      onClose={onClose}
      onDismissed={onDismissed}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t(
        'agents:manage.closeInstructions',
        'Close system instructions',
      )}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      sheetStyle={styles.tallSheet}
      header={
        <SecondarySheetHeader
          title={t('agents:profile.instructions', 'System instructions')}
          actionText={t('common:actions.edit')}
          actionLabel={t(
            'agents:profile.editInstructions',
            'Edit system instructions',
          )}
          onAction={onRequestEdit}
        />
      }
    >
      <ScrollView
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetScrollContent}
      >
        <Text style={[buzzTypography.body, textStyle]} selectable>
          {systemPrompt || t('agents:manage.noInstructions', 'No instructions')}
        </Text>
      </ScrollView>
    </BuzzBottomSheet>
  );
});

const AddChannelRow = memo(function AddChannelRow({
  channel,
  onSelect,
}: {
  channel: SelectableChannel;
  onSelect: (channelId: string) => void;
}) {
  const handlePress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    onSelect(channel.id);
  }, [channel.id, onSelect]);

  return (
    <SecondaryRow
      title={`#${channel.name}`}
      trailingIcon="add"
      showChevron={false}
      onPress={handlePress}
    />
  );
});

const AddChannelSheet = memo(function AddChannelSheet({
  channels,
  onClose,
  onSelectChannel,
}: {
  channels: readonly SelectableChannel[];
  onClose: () => void;
  onSelectChannel: (channelId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('agents:manage.closeAddChannel', 'Close channel picker')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      sheetStyle={styles.tallSheet}
      header={
        <SecondarySheetHeader
          title={t('agents:manage.addToChannel', 'Add to channel')}
          onClose={onClose}
        />
      }
    >
      <ScrollView
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetScrollContent}
      >
        <SecondarySection inSheet>
          {channels.map((ch) => (
            <AddChannelRow
              key={ch.id}
              channel={ch}
              onSelect={onSelectChannel}
            />
          ))}
        </SecondarySection>
      </ScrollView>
    </BuzzBottomSheet>
  );
});

const SessionActionsSheet = memo(function SessionActionsSheet({
  visible,
  session,
  busy,
  onClose,
  onDismissed,
  onRequestHistory,
  onSessionOp,
}: {
  visible: boolean;
  session: BotmuxSession;
  busy: boolean;
  onClose: () => void;
  onDismissed: () => void;
  onRequestHistory: (sessionId: string) => void;
  onSessionOp: (sessionId: string, op: SessionOp) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const st = sessionState(session);
  const isClosed = st === 'closed';
  const title = session.channelName
    ? `#${session.channelName}`
    : session.title || session.sessionId.slice(0, 8);

  const handleHistory = useCallback(() => {
    onRequestHistory(session.sessionId);
  }, [onRequestHistory, session.sessionId]);

  const handleRestart = useCallback(() => {
    onClose();
    onSessionOp(session.sessionId, 'restart');
  }, [onClose, onSessionOp, session.sessionId]);

  const handleToggleState = useCallback(() => {
    onClose();
    onSessionOp(session.sessionId, isClosed ? 'resume' : 'close');
  }, [isClosed, onClose, onSessionOp, session.sessionId]);

  return (
    <BuzzBottomSheet
      visible={visible}
      onClose={onClose}
      onDismissed={onDismissed}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t(
        'agents:manage.closeSessionActions',
        'Close session actions',
      )}
      header={<SecondarySheetHeader title={title} onClose={onClose} />}
    >
      <View style={styles.sheetBody}>
        <SecondarySection inSheet>
          <SecondaryRow
            title={t('agents:manage.viewSessionLog', 'View session log')}
            icon="document-text-outline"
            disabled={busy}
            onPress={handleHistory}
          />
          <SecondaryRow
            title={t('agents:manage.restartSession', 'Restart session')}
            icon="refresh-outline"
            showChevron={false}
            disabled={busy}
            onPress={handleRestart}
          />
          <SecondaryRow
            title={
              isClosed
                ? t('agents:manage.resumeSession', 'Resume session')
                : t('agents:manage.stopSession', 'Stop session')
            }
            icon={isClosed ? 'play-outline' : 'stop-outline'}
            destructive={!isClosed}
            showChevron={false}
            disabled={busy}
            onPress={handleToggleState}
          />
        </SecondarySection>
      </View>
    </BuzzBottomSheet>
  );
});

const SessionHistoryModal = memo(function SessionHistoryModal({
  sessionId,
  client,
  onClose,
}: {
  sessionId: string;
  client: BubaiClient | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [loading, setLoading] = useState(true);
  const [content, setContent] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (!client) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setContent(null);
    client
      .getSessionHistory(sessionId)
      .then((data) => {
        if (!active) return;
        setContent(JSON.stringify(data, null, 2));
      })
      .catch((err) => {
        if (!active) return;
        setContent(
          err instanceof Error
            ? err.message
            : t(
                'agents:manage.loadSessionLogFailed',
                'Unable to load session log',
              ),
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, sessionId, t]);

  const outputStyle = useMemo(
    () => ({ color: tokens.inkPrimary }),
    [tokens.inkPrimary],
  );

  return (
    <BuzzPageModal
      visible
      onClose={onClose}
      title={t('agents:manage.sessionLogTitle', {
        defaultValue: 'Session log · {id}',
        id: sessionId.slice(0, 8),
      })}
      closePlacement="right"
      headerBorder
    >
      <ScrollView contentContainerStyle={styles.sheetScrollContent}>
        {loading ? (
          <ActivityIndicator
            style={styles.loader}
            color={tokens.inkSecondary}
          />
        ) : (
          <Text style={[styles.logOutput, outputStyle]} selectable>
            {content || t('agents:manage.noOutput', 'No output')}
          </Text>
        )}
      </ScrollView>
    </BuzzPageModal>
  );
});

/* ── Screen Root ──────────────────────────────────────────────────────────── */

const AgentManageScreen = memo(function AgentManageScreen() {
  const { id: rawId, channelId: rawChannelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const agentId = Array.isArray(rawId) ? rawId[0] : rawId || '';
  const activeChannelId = Array.isArray(rawChannelId)
    ? rawChannelId[0]
    : rawChannelId;

  const router = useRouter();
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const copy = useCopyFeedback();
  const { currentUserId } = useBubaiAuth();
  const { client, refreshBootstrap } = useBubaiActions();
  const joinableChannels = useBubaiSelector(
    selectJoinableChannels,
    selectableChannelsEqual,
  );

  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<ManageTab>('info');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);

  const [editOpen, setEditOpen] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [addChannelOpen, setAddChannelOpen] = useState(false);
  const [actionSession, setActionSession] = useState<BotmuxSession | null>(
    null,
  );
  const [actionSheetVisible, setActionSheetVisible] = useState(false);
  const [historySessionId, setHistorySessionId] = useState<string | null>(null);
  const pendingEditAfterInstructionsRef = useRef(false);
  const pendingHistorySessionIdRef = useRef<string | null>(null);

  const loadAgent = useCallback(async () => {
    if (!client || !agentId) return;
    setError(null);
    try {
      const { agent: detail } = await client.getAgentDetail(
        agentId,
        currentUserId,
      );
      setAgent(detail);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('agents:manage.loadDetailFailed', 'Failed to load agent details'),
      );
    } finally {
      setLoading(false);
    }
  }, [agentId, client, currentUserId, t]);

  useEffect(() => {
    setLoading(true);
    void loadAgent();
  }, [loadAgent]);

  const sortedSessions = useMemo(() => {
    if (!agent) return [];
    const channelSid = activeChannelId
      ? agent.channels.find((c) => c.channelId === activeChannelId)?.sessionId
      : undefined;
    const isCurrent = (s: BotmuxSession) =>
      Boolean(
        activeChannelId &&
          (s.channelId === activeChannelId ||
            (channelSid && s.sessionId === channelSid)),
      );
    return [...agent.sessions].sort((a, b) => {
      const am = isCurrent(a) ? 1 : 0;
      const bm = isCurrent(b) ? 1 : 0;
      if (am !== bm) return bm - am;
      const al =
        sessionState(a) !== 'closed' && sessionState(a) !== 'offline' ? 1 : 0;
      const bl =
        sessionState(b) !== 'closed' && sessionState(b) !== 'offline' ? 1 : 0;
      if (al !== bl) return bl - al;
      return sessionScore(b) - sessionScore(a);
    });
  }, [activeChannelId, agent]);

  const unjoinedChannels = useMemo(() => {
    if (!agent) return [];
    const joined = new Set(agent.channels.map((c) => c.channelId));
    return joinableChannels.filter((c) => !joined.has(c.id));
  }, [agent, joinableChannels]);

  const segmentOptions = useMemo<readonly SecondarySegmentOption<ManageTab>[]>(
    () => [
      { id: 'info', label: t('agents:manage.tabs.info', 'General') },
      {
        id: 'channels',
        label: t('agents:manage.tabs.channels', {
          defaultValue: 'Channels · {count}',
          count: agent?.channels.length ?? 0,
        }),
      },
      {
        id: 'runtime',
        label: t('agents:manage.tabs.sessions', {
          defaultValue: 'Sessions · {count}',
          count: sortedSessions.length,
        }),
      },
    ],
    [agent?.channels.length, sortedSessions.length, t],
  );

  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void loadAgent().finally(() => {
      setRefreshing(false);
    });
  }, [loadAgent]);

  const handleRetry = useCallback(() => {
    setLoading(true);
    void loadAgent();
  }, [loadAgent]);

  const openEdit = useCallback(() => {
    if (!agent) return;
    setEditOpen(true);
  }, [agent]);

  const closeEdit = useCallback(() => setEditOpen(false), []);

  const handleEditSaved = useCallback(
    (updated: AgentDetail) => {
      setAgent(updated);
      void refreshBootstrap();
    },
    [refreshBootstrap],
  );

  const handleCopyWorkingDir = useCallback(
    (dir: string) => {
      copy(dir, t('agents:profile.copiedWorkingDir', 'Working directory copied'));
    },
    [copy, t],
  );

  const handleToggleArchive = useCallback(() => {
    if (!client || !agent) return;
    const nextArchived = !agent.archived;
    const run = async () => {
      setArchiving(true);
      try {
        const { agent: updated } = await client.updateAgent(agent.id, {
          archived: nextArchived,
        });
        setAgent(updated);
        void refreshBootstrap();
        toast(
          nextArchived
            ? t('agents:profile.archivedToast', 'Agent archived')
            : t('agents:profile.restoredToast', 'Agent restored'),
        );
      } catch (err) {
        toast(
          t('agents:profile.actionFailed', {
            defaultValue: 'Action failed: {reason}',
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        setArchiving(false);
      }
    };
    if (nextArchived) {
      Alert.alert(
        t('agents:profile.archiveConfirmTitle', 'Archive this agent?'),
        t(
          'agents:profile.archiveConfirmBody',
          'Archived agents are hidden from the main list. Existing sessions remain intact and can be restored anytime.',
        ),
        [
          { text: t('common:actions.cancel'), style: 'cancel' },
          {
            text: t('agents:profile.archive', 'Archive'),
            style: 'destructive',
            onPress: () => void run(),
          },
        ],
      );
    } else {
      void run();
    }
  }, [agent, client, refreshBootstrap, t, toast]);

  const handleSessionOp = useCallback(
    (sessionId: string, op: SessionOp) => {
      if (!client) return;
      setBusyKey(`${sessionId}:${op}`);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      void client
        .sessionAction(sessionId, op)
        .then(() => loadAgent())
        .then(() => {
          void refreshBootstrap();
        })
        .catch((err) => {
          toast(
            t('agents:profile.actionFailed', {
              defaultValue: 'Action failed: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          setBusyKey(null);
        });
    },
    [client, loadAgent, refreshBootstrap, t, toast],
  );

  const handleAddToChannel = useCallback(
    (channelId: string) => {
      if (!client || !agent) return;
      setBusyKey(`add:${channelId}`);
      void client
        .upsertChannelMember(channelId, { agentId: agent.id, autoReply: false })
        .then(() => {
          setAddChannelOpen(false);
          return loadAgent();
        })
        .catch((err) => {
          toast(
            t('agents:manage.addFailed', {
              defaultValue: 'Failed to add: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          setBusyKey(null);
        });
    },
    [agent, client, loadAgent, t, toast],
  );

  const handleToggleAutoReply = useCallback(
    (channelId: string, enabled: boolean) => {
      if (!client || !agent) return;
      void client
        .upsertChannelMember(channelId, { agentId: agent.id, autoReply: enabled })
        .then(() => {
          setAgent((prev) =>
            prev
              ? {
                  ...prev,
                  channels: prev.channels.map((ch) =>
                    ch.channelId === channelId ? { ...ch, autoReply: enabled } : ch,
                  ),
                }
              : prev,
          );
        })
        .catch((err) => {
          toast(
            t('agents:manage.updateFailed', {
              defaultValue: 'Failed to update: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        });
    },
    [agent, client, t, toast],
  );

  const handleRemoveChannel = useCallback(
    (channelId: string) => {
      if (!client || !agent) return;
      void client
        .removeChannelMember(channelId, { agentId: agent.id })
        .then(() => loadAgent())
        .catch((err) => {
          toast(
            t('agents:manage.removeFailed', {
              defaultValue: 'Failed to remove: {reason}',
              reason: err instanceof Error ? err.message : String(err),
            }),
          );
        });
    },
    [agent, client, loadAgent, t, toast],
  );

  const handleOpenChannel = useCallback(
    (channelId: string) => {
      router.push(`/channel/${encodeURIComponent(channelId)}`);
    },
    [router],
  );

  const handleOpenTerminal = useCallback(
    (sessionId: string) => {
      if (!agent) return;
      router.push(
        `/terminal/${encodeURIComponent(sessionId)}?agentId=${encodeURIComponent(agent.id)}`,
      );
    },
    [agent, router],
  );

  const openInstructions = useCallback(() => {
    pendingEditAfterInstructionsRef.current = false;
    setInstructionsOpen(true);
  }, []);
  const closeInstructions = useCallback(() => setInstructionsOpen(false), []);
  const requestEditFromInstructions = useCallback(() => {
    pendingEditAfterInstructionsRef.current = true;
    setInstructionsOpen(false);
  }, []);
  const handleInstructionsDismissed = useCallback(() => {
    if (pendingEditAfterInstructionsRef.current) {
      pendingEditAfterInstructionsRef.current = false;
      setEditOpen(true);
    }
  }, []);
  const openAddChannel = useCallback(() => setAddChannelOpen(true), []);
  const closeAddChannel = useCallback(() => setAddChannelOpen(false), []);
  const openSessionActions = useCallback((session: BotmuxSession) => {
    pendingHistorySessionIdRef.current = null;
    setActionSession(session);
    setActionSheetVisible(true);
  }, []);
  const closeSessionActions = useCallback(() => setActionSheetVisible(false), []);
  const requestHistoryFromActions = useCallback((sessionId: string) => {
    pendingHistorySessionIdRef.current = sessionId;
    setActionSheetVisible(false);
  }, []);
  const handleSessionActionsDismissed = useCallback(() => {
    setActionSession(null);
    const pendingSid = pendingHistorySessionIdRef.current;
    if (pendingSid) {
      pendingHistorySessionIdRef.current = null;
      setHistorySessionId(pendingSid);
    }
  }, []);
  const closeHistory = useCallback(() => setHistorySessionId(null), []);

  const rootStyle = useMemo(
    () => ({ backgroundColor: tokens.pageBg }),
    [tokens.pageBg],
  );

  return (
    <SafeAreaView style={[styles.root, rootStyle]} edges={['top', 'bottom']}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="back"
        title={t('agents:profile.advancedSettings', 'Advanced')}
        subtitle={agent?.name}
        onLeftPress={handleBack}
        actionIcon={agent ? 'pencil-outline' : undefined}
        actionLabel={
          agent ? t('agents:manage.editProfile', 'Edit profile') : undefined
        }
        onAction={agent ? openEdit : undefined}
        showBorder
      />

      {loading && !agent ? (
        <View style={styles.center}>
          <ActivityIndicator color={tokens.inkSecondary} />
        </View>
      ) : error && !agent ? (
        <View style={styles.center}>
          <SecondaryEmptyState
            icon="alert-circle-outline"
            title={t(
              'agents:manage.loadErrorTitle',
              'Unable to load agent settings',
            )}
            description={error}
            actionLabel={t('common:actions.retry')}
            actionVariant="secondary"
            onAction={handleRetry}
          />
        </View>
      ) : agent ? (
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={handleRefresh}
              tintColor={tokens.inkSecondary}
            />
          }
        >
          <SecondarySegmentedBar
            variant="segmented"
            options={segmentOptions}
            value={tab}
            onChange={setTab}
          />

          {tab === 'info' && (
            <ManageInfoTab
              agent={agent}
              archiving={archiving}
              onOpenInstructions={openInstructions}
              onOpenEdit={openEdit}
              onCopyWorkingDir={handleCopyWorkingDir}
              onToggleArchive={handleToggleArchive}
            />
          )}

          {tab === 'channels' && (
            <ManageChannelsTab
              channels={agent.channels}
              hasUnjoinedChannels={unjoinedChannels.length > 0}
              onOpenAddChannel={openAddChannel}
              onOpenChannel={handleOpenChannel}
              onToggleAutoReply={handleToggleAutoReply}
              onRemoveChannel={handleRemoveChannel}
            />
          )}

          {tab === 'runtime' && (
            <ManageRuntimeTab
              sessions={sortedSessions}
              activeChannelId={activeChannelId}
              busy={busyKey !== null}
              onOpenTerminal={handleOpenTerminal}
              onOpenSessionActions={openSessionActions}
            />
          )}
        </ScrollView>
      ) : null}

      {editOpen && agent && (
        <EditAgentSheet
          agent={agent}
          client={client}
          onClose={closeEdit}
          onSaved={handleEditSaved}
          toast={toast}
        />
      )}

      {agent && (
        <InstructionsSheet
          visible={instructionsOpen}
          systemPrompt={agent.systemPrompt}
          onClose={closeInstructions}
          onDismissed={handleInstructionsDismissed}
          onRequestEdit={requestEditFromInstructions}
        />
      )}

      {addChannelOpen && agent && (
        <AddChannelSheet
          channels={unjoinedChannels}
          onClose={closeAddChannel}
          onSelectChannel={handleAddToChannel}
        />
      )}

      {actionSession !== null && (
        <SessionActionsSheet
          visible={actionSheetVisible}
          session={actionSession}
          busy={busyKey !== null}
          onClose={closeSessionActions}
          onDismissed={handleSessionActionsDismissed}
          onRequestHistory={requestHistoryFromActions}
          onSessionOp={handleSessionOp}
        />
      )}

      {historySessionId !== null && (
        <SessionHistoryModal
          sessionId={historySessionId}
          client={client}
          onClose={closeHistory}
        />
      )}
    </SafeAreaView>
  );
});

export default AgentManageScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrollContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.twelve,
    paddingBottom: buzzGrid.xl,
    gap: buzzGrid.xs,
  },
  tabBody: {
    gap: buzzGrid.xs,
  },
  dangerSection: {
    marginTop: buzzGrid.xxs,
  },
  channelRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: buzzGrid.xs,
    paddingRight: buzzGrid.xxs,
    gap: buzzGrid.xxs,
  },
  channelInfoBtn: {
    flex: 1,
    minHeight: 56,
    justifyContent: 'center',
    paddingVertical: 10,
    paddingRight: buzzGrid.xxs,
    marginLeft: -buzzGrid.xs,
    paddingLeft: buzzGrid.xs,
    gap: 2,
  },
  sessionRow: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: buzzGrid.xs,
    paddingRight: buzzGrid.xxs,
    paddingVertical: 10,
    gap: buzzGrid.xxs,
  },
  sessionInfo: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  sessionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  sessionTitle: {
    flexShrink: 1,
  },
  monoSmall: {
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontSize: 12,
    lineHeight: 16,
  },
  terminalBtn: {
    minHeight: 36,
    paddingHorizontal: buzzGrid.twelve,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionHitTarget: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tallSheet: {
    maxHeight: '86%',
  },
  sheetBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.xs,
  },
  sheetScrollContent: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.sm,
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
  textarea: {
    minHeight: 132,
    borderRadius: buzzRadii.md,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: 10,
  },
  loader: {
    marginTop: 24,
  },
  logOutput: {
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
    fontSize: 12,
    lineHeight: 18,
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.78,
  },
});
