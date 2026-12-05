import { displayLabel } from '@/services/displayLabels';
import type { AgentDetail, BotmuxSession } from '@buzz-botmux/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBadge, BuzzSectionGroup } from '@/components/BuzzComponents';
import { BuzzPageModal } from '@/components/BuzzPageModal';
import { NavigationGlass } from '@/components/NavigationGlass';
import { stripMarkdownPreview } from '@/services/messageContent';
import { useToast } from '@/components/CopyFeedback';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

type ProfileTab = 'info' | 'channels' | 'runtime';

function sessionState(s: BotmuxSession): string {
  return (s.state || s.status || 'active').toLowerCase();
}

function sessionScore(s: BotmuxSession): number {
  return s.lastActivityAt ?? s.lastMessageAt ?? s.spawnedAt ?? 0;
}

export default function AgentDetailScreen() {
  const { id: rawId, channelId: rawChannelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const agentId = Array.isArray(rawId) ? rawId[0] : rawId || '';
  const activeChannelId = Array.isArray(rawChannelId) ? rawChannelId[0] : rawChannelId;

  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors, accent, mode } = useBuzzTheme();
  const toast = useToast();
  const { client, currentUserId, channels, refreshBootstrap } = useBubai();

  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<ProfileTab>('info');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Edit modal
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editFocused, setEditFocused] = useState<'name' | 'desc' | 'avatar' | 'prompt' | null>(null);
  const [editDesc, setEditDesc] = useState('');
  const [editAvatar, setEditAvatar] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [saving, setSaving] = useState(false);

  // Instructions modal & History modal & Add-to-channel modal
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [historyModal, setHistoryModal] = useState<{
    sessionId: string;
    loading: boolean;
    content: string | null;
  } | null>(null);
  const [addChannelOpen, setAddChannelOpen] = useState(false);

  const loadAgent = useCallback(async () => {
    if (!client || !agentId) return;
    setError(null);
    try {
      const { agent: detail } = await client.getAgentDetail(agentId, currentUserId);
      setAgent(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载 Agent 详情失败');
    } finally {
      setLoading(false);
    }
  }, [agentId, client, currentUserId]);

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
          (s.channelId === activeChannelId || (channelSid && s.sessionId === channelSid)),
      );
    return [...agent.sessions].sort((a, b) => {
      const am = isCurrent(a) ? 1 : 0;
      const bm = isCurrent(b) ? 1 : 0;
      if (am !== bm) return bm - am;
      const al = sessionState(a) !== 'closed' && sessionState(a) !== 'offline' ? 1 : 0;
      const bl = sessionState(b) !== 'closed' && sessionState(b) !== 'offline' ? 1 : 0;
      if (al !== bl) return bl - al;
      return sessionScore(b) - sessionScore(a);
    });
  }, [activeChannelId, agent]);

  const primarySession = sortedSessions[0];

  const unjoinedChannels = useMemo(() => {
    if (!agent) return [];
    const joined = new Set(agent.channels.map((c) => c.channelId));
    return channels.filter((c) => c.kind !== 'dm' && !c.archived && !joined.has(c.id));
  }, [agent, channels]);

  const openEdit = () => {
    if (!agent) return;
    setEditName(agent.name);
    setEditDesc(agent.description);
    setEditAvatar(agent.avatarUrl);
    setEditPrompt(agent.systemPrompt);
    setEditOpen(true);
  };

  const handleSaveEdit = async () => {
    if (!client || !agent) return;
    setSaving(true);
    try {
      const { agent: updated } = await client.updateAgent(agent.id, {
        displayName: editName.trim() || null,
        description: editDesc.trim().slice(0, 280) || null,
        avatarUrl: editAvatar.trim() || null,
        systemPrompt: editPrompt,
      });
      setAgent(updated);
      setEditOpen(false);
      void refreshBootstrap();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : '操作失败'}`);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleArchive = () => {
    if (!client || !agent) return;
    const nextArchived = !agent.archived;
    const run = async () => {
      setSaving(true);
      try {
        const { agent: updated } = await client.updateAgent(agent.id, { archived: nextArchived });
        setAgent(updated);
        void refreshBootstrap();
      } finally {
        setSaving(false);
      }
    };
    if (nextArchived) {
      Alert.alert('归档此智能体？', '归档后会从常规列表折叠，会保留已有会话，随时可恢复。', [
        { text: '取消', style: 'cancel' },
        { text: '归档', style: 'destructive', onPress: () => void run() },
      ]);
    } else {
      void run();
    }
  };

  const handleOpenDm = async () => {
    if (!client || !agent) return;
    setBusyKey('dm');
    try {
      const { channel } = await client.openDm({
        userId: currentUserId,
        targetId: agent.id,
        targetRole: 'agent',
        targetName: agent.name,
      });
      void refreshBootstrap();
      router.push(`/channel/${encodeURIComponent(channel.id)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleSessionOp = async (sessionId: string, op: 'restart' | 'close' | 'resume') => {
    if (!client) return;
    setBusyKey(`${sessionId}:${op}`);
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      await client.sessionAction(sessionId, op);
      await loadAgent();
      void refreshBootstrap();
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenHistory = async (sessionId: string) => {
    if (!client) return;
    setHistoryModal({ sessionId, loading: true, content: null });
    try {
      const data = await client.getSessionHistory(sessionId);
      setHistoryModal({
        sessionId,
        loading: false,
        content: JSON.stringify(data, null, 2),
      });
    } catch (err) {
      setHistoryModal({
        sessionId,
        loading: false,
        content: err instanceof Error ? err.message : '无法加载会话历史',
      });
    }
  };

  const handleAddToChannel = async (channelId: string) => {
    if (!client || !agent) return;
    setBusyKey(`add:${channelId}`);
    try {
      await client.upsertChannelMember(channelId, { agentId: agent.id, autoReply: false });
      setAddChannelOpen(false);
      await loadAgent();
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleAutoReply = async (channelId: string, enabled: boolean) => {
    if (!client || !agent) return;
    await client.upsertChannelMember(channelId, { agentId: agent.id, autoReply: enabled });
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
  };

  const handleRemoveChannel = async (channelId: string) => {
    if (!client || !agent) return;
    await client.removeChannelMember(channelId, { agentId: agent.id });
    await loadAgent();
  };

  const primaryState = primarySession ? sessionState(primarySession) : 'offline';

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: colors.surface, paddingTop: insets.top, paddingBottom: insets.bottom },
      ]}
    >
      {/* Top Bar */}
      <View style={[styles.header, { borderBottomColor: colors.outline }]}>
        <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
          <Pressable
            onPress={() => router.back()}
            style={({ pressed }) => [styles.iconBtn, Platform.OS !== 'ios' && pressed && { opacity: 0.65 }]}
            hitSlop={8}
          >
            <Ionicons name="chevron-back" size={22} color={colors.onSurface} />
          </Pressable>
        </NavigationGlass>
        <Text style={[buzzTypography.titleSmall, { color: colors.onSurface, flex: 1 }]}>
          智能体资料
        </Text>
        {agent && (
          <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerLow}>
            <Pressable
              onPress={openEdit}
              style={({ pressed }) => [styles.iconBtn, Platform.OS !== 'ios' && pressed && { opacity: 0.65 }]}
              hitSlop={6}
            >
              <Ionicons name="pencil-outline" size={19} color={colors.onSurface} />
            </Pressable>
          </NavigationGlass>
        )}
      </View>

      {loading && !agent ? (
        <View style={styles.center}>
          <ActivityIndicator color={colors.onSurfaceVariant} />
        </View>
      ) : error && !agent ? (
        <View style={styles.center}>
          <Text style={[buzzTypography.bodySmall, { color: colors.error }]}>{error}</Text>
        </View>
      ) : agent ? (
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={async () => {
                setRefreshing(true);
                await loadAgent();
                setRefreshing(false);
              }}
              tintColor={colors.onSurfaceVariant}
            />
          }
        >
          {/* Hero */}
          <View style={styles.hero}>
            <View style={styles.heroTop}>
              <BuzzAvatar
                name={agent.name}
                uri={agent.avatarUrl || undefined}
                size={56}
                isAgent
                status={agent.status}
                backgroundColor={colors.surfaceContainerLow}
              />
              <View style={styles.heroInfo}>
                <View style={styles.badgeRow}>
                  <Text numberOfLines={1} style={[buzzTypography.title, { color: colors.onSurface, flexShrink: 1 }]}>
                    {agent.name}
                  </Text>
                  {agent.archived && <BuzzBadge label="已归档" tone="warning" />}
                </View>
                <View style={styles.badgeRow}>
                  <BuzzBadge
                    label={agent.status === 'online' ? '在线' : '离线'}
                    tone={agent.status === 'online' ? 'success' : 'neutral'}
                  />
                  <BuzzBadge label={agent.cliId} />
                </View>
              </View>
            </View>
            {!!agent.description && (
              <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                {agent.description}
              </Text>
            )}

            {/* Primary Action Pills */}
            <View style={styles.actionTiles}>
              <Pressable
                onPress={() => void handleOpenDm()}
                disabled={busyKey === 'dm'}
                style={({ pressed }) => [
                  styles.tile,
                  {
                    backgroundColor: colors.primary,
                    borderColor: colors.primary,
                    opacity: busyKey === 'dm' ? 0.65 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Ionicons name="chatbubble-outline" size={15} color={colors.onPrimary} />
                <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>发消息</Text>
              </Pressable>

              <Pressable
                disabled={!primarySession}
                onPress={() =>
                  primarySession &&
                  router.push(
                    `/terminal/${encodeURIComponent(primarySession.sessionId)}?agentId=${encodeURIComponent(agent.id)}`,
                  )
                }
                style={({ pressed }) => [
                  styles.tile,
                  {
                    backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                    borderColor: colors.outlineVariant,
                    opacity: primarySession ? 1 : 0.45,
                  },
                ]}
              >
                <Ionicons name="terminal-outline" size={15} color={colors.onSurface} />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>终端</Text>
              </Pressable>

              <Pressable
                disabled={!primarySession || busyKey !== null}
                onPress={() => primarySession && void handleSessionOp(primarySession.sessionId, 'restart')}
                style={({ pressed }) => [
                  styles.tile,
                  {
                    backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                    borderColor: colors.outlineVariant,
                    opacity: primarySession ? 1 : 0.45,
                  },
                ]}
              >
                <Ionicons name="refresh-outline" size={15} color={colors.onSurface} />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>重启</Text>
              </Pressable>

              <Pressable
                disabled={!primarySession || busyKey !== null}
                onPress={() =>
                  primarySession &&
                  void handleSessionOp(
                    primarySession.sessionId,
                    primaryState === 'closed' ? 'resume' : 'close',
                  )
                }
                style={({ pressed }) => [
                  styles.tile,
                  {
                    backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                    borderColor: colors.outlineVariant,
                    opacity: primarySession ? 1 : 0.45,
                  },
                ]}
              >
                <Ionicons
                  name={primaryState === 'closed' ? 'play-outline' : 'stop-outline'}
                  size={15}
                  color={colors.onSurface}
                />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                  {primaryState === 'closed' ? '继续' : '停止'}
                </Text>
              </Pressable>
            </View>
          </View>

          {/* Horizontal Pill Tab Bar */}
          <View style={styles.tabBar}>
            {(
              [
                { id: 'info', label: '信息' },
                { id: 'channels', label: `频道 ${agent.channels.length}` },
                { id: 'runtime', label: `运行记录 ${sortedSessions.length}` },
              ] as const
            ).map((item) => {
              const selected = tab === item.id;
              return (
                <Pressable
                  key={item.id}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setTab(item.id);
                  }}
                  style={({ pressed }) => [
                    styles.tabBtn,
                    {
                      backgroundColor: selected
                        ? colors.primary
                        : pressed
                          ? colors.surfaceContainerLow
                          : colors.surfaceContainerLowest,
                      borderColor: selected ? colors.primary : colors.outlineVariant,
                    },
                  ]}
                >
                  <Text
                    style={[
                      buzzTypography.caption,
                      {
                        color: selected ? colors.onPrimary : colors.onSurface,
                        fontWeight: selected ? '600' : '500',
                        fontVariant: ['tabular-nums'],
                      },
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* INFO TAB */}
          {tab === 'info' && (
            <>
              {agent.recentMessages.length > 0 && (
                <BuzzSectionGroup title="最近动态">
                  {agent.recentMessages.slice(0, 3).map((msg, idx) => (
                    <TouchableOpacity
                      key={msg.id}
                      onPress={() => router.push(`/channel/${encodeURIComponent(msg.channelId)}`)}
                      style={[
                        styles.row,
                        idx > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: colors.outlineVariant,
                        },
                      ]}
                    >
                      <View style={{ flex: 1, gap: 3 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant, fontWeight: '600' }]}>
                            #{msg.channelName}
                          </Text>
                          <Text style={[buzzTypography.timestamp, { color: colors.onSurfaceVariant }]}>
                            {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </Text>
                        </View>
                        <Text
                          style={[buzzTypography.bodySmall, { color: colors.onSurface }]}
                          numberOfLines={2}
                        >
                          {stripMarkdownPreview(msg.content)}
                        </Text>
                      </View>
                      <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} style={{ opacity: 0.45 }} />
                    </TouchableOpacity>
                  ))}
                </BuzzSectionGroup>
              )}

              <BuzzSectionGroup title="信息">
                <TouchableOpacity
                  onPress={() =>
                    agent.systemPrompt.trim() ? setInstructionsOpen(true) : openEdit()
                  }
                  style={styles.row}
                >
                  <Ionicons name="document-text-outline" size={18} color={colors.onSurfaceVariant} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                      智能体指令
                    </Text>
                    <Text
                      style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                      numberOfLines={2}
                    >
                      {agent.systemPrompt.trim() || 'No instruction set. Tap to add…'}
                    </Text>
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} />
                </TouchableOpacity>

                <View
                  style={[
                    styles.row,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.outline },
                  ]}
                >
                  <Ionicons name="hardware-chip-outline" size={18} color={colors.onSurfaceVariant} />
                  <View style={{ flex: 1 }}>
                    <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                      运行环境 / CLI
                    </Text>
                    <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                      {agent.cliId}
                    </Text>
                  </View>
                </View>

                <View
                  style={[
                    styles.row,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.outline },
                  ]}
                >
                  <Ionicons name="folder-outline" size={18} color={colors.onSurfaceVariant} />
                  <View style={{ flex: 1 }}>
                    <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                      工作目录
                    </Text>
                    <Text
                      style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                      numberOfLines={1}
                    >
                      {agent.workingDir || '—'}
                    </Text>
                  </View>
                </View>
              </BuzzSectionGroup>

              <BuzzSectionGroup title="管理">
                <TouchableOpacity onPress={openEdit} style={styles.row}>
                  <Ionicons name="pencil-outline" size={18} color={colors.onSurfaceVariant} />
                  <Text style={[buzzTypography.titleSmall, { color: colors.onSurface, flex: 1 }]}>
                    编辑智能体资料
                  </Text>
                  <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} />
                </TouchableOpacity>

                <TouchableOpacity
                  disabled={saving}
                  onPress={handleToggleArchive}
                  style={[
                    styles.row,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.outline },
                  ]}
                >
                  <Ionicons
                    name={agent.archived ? 'archive-outline' : 'archive'}
                    size={18}
                    color={agent.archived ? colors.onSurfaceVariant : colors.error}
                  />
                  <Text
                    style={[
                      buzzTypography.titleSmall,
                      { color: agent.archived ? colors.onSurface : colors.error, flex: 1 },
                    ]}
                  >
                    {agent.archived ? '取消归档' : '归档智能体'}
                  </Text>
                </TouchableOpacity>
              </BuzzSectionGroup>
            </>
          )}

          {/* CHANNELS TAB */}
          {tab === 'channels' && (
            <BuzzSectionGroup>
              {unjoinedChannels.length > 0 && (
                <TouchableOpacity
                  onPress={() => setAddChannelOpen(true)}
                  style={styles.row}
                >
                  <Ionicons name="add-circle-outline" size={20} color={colors.tertiary} />
                  <Text style={[buzzTypography.titleSmall, { color: colors.tertiary, flex: 1 }]}>
                    添加到频道
                  </Text>
                </TouchableOpacity>
              )}
              {agent.channels.length === 0 ? (
                <View style={styles.emptyRow}>
                  <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                    尚未加入任何频道
                  </Text>
                </View>
              ) : (
                agent.channels.map((ch, idx) => (
                  <View
                    key={ch.channelId}
                    style={[
                      styles.row,
                      (idx > 0 || unjoinedChannels.length > 0) && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: colors.outline,
                      },
                    ]}
                  >
                    <TouchableOpacity
                      style={{ flex: 1 }}
                      onPress={() => router.push(`/channel/${encodeURIComponent(ch.channelId)}`)}
                    >
                      <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                        #{ch.name}
                      </Text>
                      <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
                        自动响应
                      </Text>
                    </TouchableOpacity>
                    <Switch
                      value={ch.autoReply}
                      onValueChange={(v) => void handleToggleAutoReply(ch.channelId, v)}
                    />
                    <Pressable
                      onPress={() => void handleRemoveChannel(ch.channelId)}
                      hitSlop={8}
                      style={{ paddingLeft: 6 }}
                    >
                      <Ionicons name="trash-outline" size={17} color={colors.onSurfaceVariant} />
                    </Pressable>
                  </View>
                ))
              )}
            </BuzzSectionGroup>
          )}

          {/* RUNTIME TAB */}
          {tab === 'runtime' && (
            <BuzzSectionGroup title={`Botmux Sessions (${sortedSessions.length})`}>
              {sortedSessions.length === 0 ? (
                <View style={styles.emptyRow}>
                  <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                    暂无关联的 Botmux Session
                  </Text>
                </View>
              ) : (
                sortedSessions.map((s, idx) => {
                  const st = sessionState(s);
                  const isLive = st !== 'closed' && st !== 'offline';
                  const isCurrent = Boolean(activeChannelId && s.channelId === activeChannelId);
                  return (
                    <View
                      key={s.sessionId}
                      style={[
                        styles.sessionCard,
                        idx > 0 && {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: colors.outline,
                        },
                      ]}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <View style={{ flex: 1 }}>
                          <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                            {s.channelName ? `#${s.channelName}` : s.title || s.sessionId.slice(0, 8)}
                            {isCurrent ? ' · 当前频道' : ''}
                          </Text>
                          <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
                            {s.sessionId}
                          </Text>
                        </View>
                        <BuzzBadge label={displayLabel(st)} tone={isLive ? 'success' : 'neutral'} />
                      </View>

                      <View style={styles.sessionBtns}>
                        <Pressable
                          onPress={() =>
                            router.push(
                              `/terminal/${encodeURIComponent(s.sessionId)}?agentId=${encodeURIComponent(agent.id)}`,
                            )
                          }
                          style={[styles.smallBtn, { backgroundColor: colors.primary }]}
                        >
                          <Text style={[buzzTypography.micro, { color: colors.onPrimary }]}>
                            终端
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => void handleOpenHistory(s.sessionId)}
                          style={[styles.smallBtn, { backgroundColor: colors.surfaceContainerHigh }]}
                        >
                          <Text style={[buzzTypography.micro, { color: colors.onSurface }]}>
                            历史记录
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => void handleSessionOp(s.sessionId, 'restart')}
                          style={[styles.smallBtn, { backgroundColor: colors.surfaceContainerHigh }]}
                        >
                          <Text style={[buzzTypography.micro, { color: colors.onSurface }]}>
                            重启
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() =>
                            void handleSessionOp(s.sessionId, st === 'closed' ? 'resume' : 'close')
                          }
                          style={[styles.smallBtn, { backgroundColor: colors.surfaceContainerHigh }]}
                        >
                          <Text style={[buzzTypography.micro, { color: colors.onSurface }]}>
                            {st === 'closed' ? '继续' : '关闭'}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  );
                })
              )}
            </BuzzSectionGroup>
          )}
        </ScrollView>
      ) : null}

      {/* Edit Agent Modal */}
      <BuzzPageModal
        visible={editOpen}
        onClose={() => setEditOpen(false)}
        title="编辑智能体"
        headerBorder
        keyboardAvoiding
        leftAction={
          <Pressable onPress={() => setEditOpen(false)} style={styles.iconBtn}>
            <Text style={[buzzTypography.label, { color: colors.onSurfaceVariant }]}>取消</Text>
          </Pressable>
        }
        rightAction={
          <Pressable disabled={saving} onPress={() => void handleSaveEdit()} style={styles.iconBtn}>
            <Text style={[buzzTypography.label, { color: colors.tertiary }]}>
              {saving ? '保存中…' : '保存'}
            </Text>
          </Pressable>
        }
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={{ gap: 6 }}>
            <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
              显示名称
            </Text>
            <TextInput
              value={editName}
              onChangeText={setEditName}
              onFocus={() => setEditFocused('name')}
              onBlur={() => setEditFocused(null)}
              style={[
                styles.input,
                buzzTypography.body,
                {
                  backgroundColor: colors.surfaceContainerLowest,
                  borderColor: editFocused === 'name' ? colors.primary : colors.outline,
                  color: colors.onSurface,
                },
              ]}
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
              简介（{editDesc.length}/280）
            </Text>
            <TextInput
              value={editDesc}
              onChangeText={(t) => setEditDesc(t.slice(0, 280))}
              onFocus={() => setEditFocused('desc')}
              onBlur={() => setEditFocused(null)}
              style={[
                styles.input,
                buzzTypography.body,
                {
                  backgroundColor: colors.surfaceContainerLowest,
                  borderColor: editFocused === 'desc' ? colors.primary : colors.outline,
                  color: colors.onSurface,
                },
              ]}
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
              头像链接
            </Text>
            <TextInput
              value={editAvatar}
              onChangeText={setEditAvatar}
              onFocus={() => setEditFocused('avatar')}
              onBlur={() => setEditFocused(null)}
              autoCapitalize="none"
              style={[
                styles.input,
                buzzTypography.body,
                {
                  backgroundColor: colors.surfaceContainerLowest,
                  borderColor: editFocused === 'avatar' ? colors.primary : colors.outline,
                  color: colors.onSurface,
                },
              ]}
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
              系统提示与指令
            </Text>
            <TextInput
              value={editPrompt}
              onChangeText={setEditPrompt}
              onFocus={() => setEditFocused('prompt')}
              onBlur={() => setEditFocused(null)}
              multiline
              textAlignVertical="top"
              style={[
                styles.textarea,
                buzzTypography.bodySmall,
                {
                  backgroundColor: colors.surfaceContainerLowest,
                  borderColor: editFocused === 'prompt' ? colors.primary : colors.outline,
                  color: colors.onSurface,
                },
              ]}
            />
          </View>
        </ScrollView>
      </BuzzPageModal>

      {/* Full Instructions Modal */}
      <BuzzPageModal
        visible={instructionsOpen}
        onClose={() => setInstructionsOpen(false)}
        title="智能体指令"
        closePlacement="right"
        headerBorder
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <Text style={[buzzTypography.body, { color: colors.onSurface }]} selectable>
            {agent?.systemPrompt || '暂无指令'}
          </Text>
        </ScrollView>
      </BuzzPageModal>

      {/* Session History Modal */}
      <BuzzPageModal
        visible={Boolean(historyModal)}
        onClose={() => setHistoryModal(null)}
        title={`Log · ${historyModal?.sessionId.slice(0, 8) ?? ''}`}
        closePlacement="right"
        headerBorder
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {historyModal?.loading ? (
            <ActivityIndicator color={colors.onSurfaceVariant} />
          ) : (
            <Text
              style={{
                fontFamily: Platform.select({
                  ios: 'Menlo',
                  android: 'monospace',
                  default: 'monospace',
                }),
                fontSize: 12,
                color: colors.onSurface,
              }}
              selectable
            >
              {historyModal?.content || '暂无输出'}
            </Text>
          )}
        </ScrollView>
      </BuzzPageModal>

      {/* Add to Channel Modal */}
      <BuzzPageModal
        visible={addChannelOpen}
        onClose={() => setAddChannelOpen(false)}
        title="添加到频道"
        closePlacement="right"
        headerBorder
      >
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <BuzzSectionGroup>
            {unjoinedChannels.map((ch, idx) => (
              <Pressable
                key={ch.id}
                accessibilityRole="button"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  void handleAddToChannel(ch.id);
                }}
                style={({ pressed }) => [
                  styles.row,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors.outline,
                  },
                  pressed && { backgroundColor: colors.surfaceContainerHigh },
                ]}
              >
                <Text style={[buzzTypography.titleSmall, { color: colors.onSurface, flex: 1 }]}>
                  #{ch.name}
                </Text>
                <Ionicons name="add" size={20} color={colors.tertiary} />
              </Pressable>
            ))}
          </BuzzSectionGroup>
        </ScrollView>
      </BuzzPageModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    height: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: { padding: 6 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: {
    padding: buzzGrid.gutter,
    gap: buzzGrid.xs,
    paddingBottom: 40,
  },
  hero: {
    gap: 12,
    paddingBottom: 4,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  heroInfo: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  actionTiles: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  tile: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  tabBar: {
    flexDirection: 'row',
    gap: 8,
  },
  tabBtn: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    minHeight: 52,
  },
  emptyRow: {
    padding: 18,
    alignItems: 'center',
  },
  sessionCard: {
    padding: 14,
    gap: 10,
  },
  sessionBtns: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  smallBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: buzzRadii.pill,
  },
  input: {
    height: 44,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
  },
  textarea: {
    minHeight: 140,
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
});
