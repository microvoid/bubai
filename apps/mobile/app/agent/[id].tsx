import { Ionicons } from '@expo/vector-icons';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import type { AgentDetail, AgentSchedule } from '@buzz-botmux/chat-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useCopyFeedback, useToast } from '@/components/CopyFeedback';
import { NavigationGlass } from '@/components/NavigationGlass';
import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

type AgentTab = 'overview' | 'channels' | 'schedules' | 'activity';

function formatRelativeTime(ts?: number | string | null): string {
  if (!ts) return '';
  const ms = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return '刚刚';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const days = Math.floor(hr / 24);
  return `${days} 天前`;
}

function stripMarkdownPreview(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => (alt.trim() ? `[${alt.trim()}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\((?:https?|file|mailto|bubai-[a-z-]+):[^)]+\)/gi, '$1')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export default function AgentProfileScreen() {
  const { id, channelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { colors, mode } = useBuzzTheme();
  const {
    client,
    currentUserId,
    participants,
    refreshBootstrap,
    serverUrl,
    activeOrgId,
  } = useBubai();
  const copy = useCopyFeedback();
  const toast = useToast();

  const [tab, setTab] = useState<AgentTab>('overview');
  const [menuOpen, setMenuOpen] = useState(false);
  const [openingDm, setOpeningDm] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<'description' | 'instructions' | null>(null);

  const queryKey = ['agent-profile', serverUrl, activeOrgId, currentUserId, id] as const;
  const details = useQuery({
    queryKey,
    queryFn: async () => (await client!.getAgentDetail(id, currentUserId)).agent,
    enabled: Boolean(client && id),
  });

  const schedulesQuery = useQuery({
    queryKey: ['agent-schedules', serverUrl, activeOrgId, id],
    queryFn: async () => (await client!.listAgentSchedules(id)).schedules,
    enabled: Boolean(client && id && tab === 'schedules'),
  });

  const fallbackParticipant = participants.find((item) => item.role === 'agent' && item.id === id);
  const detail: AgentDetail | undefined = details.data;
  const agentName = detail?.name ?? fallbackParticipant?.name ?? '智能体';
  const agentAvatar = detail?.avatarUrl ?? fallbackParticipant?.avatarUrl;
  const agentStatus = detail?.status ?? fallbackParticipant?.status ?? 'offline';
  const agentCliId = detail?.cliId ?? fallbackParticipant?.cliId ?? 'gateway';
  const agentArchived = detail?.archived ?? fallbackParticipant?.archived ?? false;

  const [draftDescription, setDraftDescription] = useState('');
  const [draftInstructions, setDraftInstructions] = useState('');

  useEffect(() => {
    if (detail) {
      setDraftDescription(detail.description ?? '');
      setDraftInstructions(detail.systemPrompt ?? '');
    }
  }, [detail?.id, detail?.description, detail?.systemPrompt]);

  const isDirty = Boolean(
    detail &&
      (draftDescription !== (detail.description ?? '') ||
        draftInstructions !== (detail.systemPrompt ?? '')),
  );

  const primarySession = useMemo(() => {
    if (!detail?.sessions?.length) return undefined;
    if (channelId) {
      const match = detail.sessions.find((s) => s.channelId === channelId);
      if (match) return match;
    }
    return detail.sessions[0];
  }, [channelId, detail?.sessions]);

  const activityBadgeCount =
    (detail?.sessions?.length ?? 0) + (detail?.pendingAsks?.length ?? 0);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        details.refetch(),
        tab === 'schedules' ? schedulesQuery.refetch() : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const openDm = async () => {
    if (!client || !id || openingDm) return;
    setOpeningDm(true);
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const result = await client.openDm({
        userId: currentUserId,
        targetId: id,
        targetRole: 'agent',
        targetName: agentName,
      });
      void refreshBootstrap();
      router.push({ pathname: '/channel/[id]', params: { id: result.channel.id } });
    } catch (err) {
      toast(`打开私聊失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOpeningDm(false);
    }
  };

  const saveOverview = async () => {
    if (!client || !detail || !isDirty || saving) return;
    setSaving(true);
    try {
      const { agent: updated } = await client.updateAgent(detail.id, {
        description: draftDescription.trim(),
        systemPrompt: draftInstructions,
      });
      queryClient.setQueryData(queryKey, updated);
      void refreshBootstrap();
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      toast('已保存智能体配置');
    } catch (err) {
      toast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const toggleArchive = () => {
    if (!client || !detail) return;
    const nextArchived = !detail.archived;
    const run = async () => {
      try {
        const { agent: updated } = await client.updateAgent(detail.id, {
          archived: nextArchived,
        });
        queryClient.setQueryData(queryKey, updated);
        void refreshBootstrap();
        toast(nextArchived ? '已归档智能体' : '已恢复智能体');
      } catch (err) {
        toast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (nextArchived) {
      Alert.alert('归档此智能体？', '归档后会从常规列表折叠，已有会话不受影响，随时可恢复。', [
        { text: '取消', style: 'cancel' },
        { text: '归档', style: 'destructive', onPress: () => void run() },
      ]);
    } else {
      void run();
    }
  };

  const runScheduleNow = async (schedule: AgentSchedule) => {
    if (!client || runningScheduleId) return;
    setRunningScheduleId(schedule.id);
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      await client.runScheduleNow(schedule.id);
      toast('已触发执行');
    } catch (err) {
      toast(`触发失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunningScheduleId(null);
    }
  };

  const tabItems: Array<{ id: AgentTab; label: string; count?: number }> = [
    { id: 'overview', label: '概览' },
    { id: 'channels', label: '频道', count: detail?.channels?.length || undefined },
    { id: 'schedules', label: '定时任务', count: schedulesQuery.data?.length || undefined },
    { id: 'activity', label: '动态', count: activityBadgeCount || undefined },
  ];

  const close = () => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]} edges={['top', 'bottom']}>
      <Stack.Screen options={{ headerShown: false }} />

      {/* Top Navigation Bar */}
      <View style={styles.topBar}>
        <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回"
            testID="agent-profile-back"
            onPress={close}
            style={({ pressed }) => [
              styles.iconBtn,
              Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
            ]}
          >
            <Ionicons name="chevron-back" size={22} color={colors.onSurface} />
          </Pressable>
        </NavigationGlass>

        <View style={{ flex: 1 }} />

        <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="更多操作"
            testID="agent-manage"
            onPress={() => setMenuOpen(true)}
            style={({ pressed }) => [
              styles.iconBtn,
              Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
            ]}
          >
            <Ionicons name="ellipsis-horizontal" size={20} color={colors.onSurface} />
          </Pressable>
        </NavigationGlass>
      </View>

      <KeyboardAvoidingView
        style={styles.root}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
              tintColor={colors.onSurfaceVariant}
            />
          }
        >
          {/* Web-Parity Left-Aligned Hero Identity */}
          <View style={styles.hero}>
            <View style={styles.heroTop}>
              <BuzzAvatar
                name={agentName}
                uri={agentAvatar}
                size={56}
                isAgent
                status={agentStatus === 'online' ? 'online' : 'offline'}
                backgroundColor={colors.surfaceContainerLow}
              />
              <View style={styles.heroInfo}>
                <View style={styles.nameRow}>
                  <Text
                    numberOfLines={1}
                    style={[buzzTypography.title, styles.heroName, { color: colors.onSurface }]}
                  >
                    {agentName}
                  </Text>
                  {agentArchived && <BuzzBadge label="已归档" tone="neutral" />}
                </View>
                <View style={styles.metaRow}>
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: agentStatus === 'online' ? colors.success : colors.onSurfaceVariant },
                    ]}
                  />
                  <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                    {agentStatus === 'online' ? '在线' : '离线'}
                  </Text>
                  <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant, opacity: 0.5 }]}>
                    ·
                  </Text>
                  <Ionicons name="hardware-chip-outline" size={13} color={colors.onSurfaceVariant} />
                  <Text
                    numberOfLines={1}
                    style={[buzzTypography.caption, { color: colors.onSurfaceVariant, flexShrink: 1 }]}
                  >
                    {agentCliId}
                  </Text>
                </View>
                {!!detail?.workingDir && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="复制工作目录"
                    onPress={() => copy(detail.workingDir!, '已复制工作目录')}
                    style={({ pressed }) => [
                      styles.pathPill,
                      {
                        backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
                      },
                    ]}
                  >
                    <Ionicons name="folder-outline" size={12} color={colors.onSurfaceVariant} />
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="middle"
                      style={[styles.monoSmall, { color: colors.onSurfaceVariant, flexShrink: 1 }]}
                    >
                      {detail.workingDir}
                    </Text>
                    <Ionicons name="copy-outline" size={11} color={colors.onSurfaceVariant} />
                  </Pressable>
                )}
              </View>
            </View>

            {/* Primary & Secondary Action Pills */}
            <View style={styles.actionRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="发消息"
                testID="agent-message"
                disabled={openingDm}
                onPress={() => void openDm()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: colors.primary,
                    opacity: openingDm ? 0.65 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Ionicons name="chatbubble-outline" size={16} color={colors.onPrimary} />
                <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>
                  {openingDm ? '正在打开…' : '发消息'}
                </Text>
              </Pressable>

              {primarySession && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="打开终端"
                  onPress={() =>
                    router.push(
                      `/terminal/${encodeURIComponent(primarySession.sessionId)}?agentId=${encodeURIComponent(id)}`,
                    )
                  }
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  <Ionicons name="terminal-outline" size={15} color={colors.onSurface} />
                  <Text style={[buzzTypography.label, { color: colors.onSurface }]}>终端</Text>
                </Pressable>
              )}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制智能体 ID"
                testID="agent-copy-id"
                onPress={() => copy(id, '已复制智能体 ID')}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                    borderColor: colors.outlineVariant,
                  },
                ]}
              >
                <Ionicons name="copy-outline" size={15} color={colors.onSurface} />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>复制 ID</Text>
              </Pressable>
            </View>
          </View>

          {/* 4-Tab Horizontal Pill Navigation */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.tabStrip}
          >
            {tabItems.map((item) => {
              const selected = tab === item.id;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  testID={'agent-tab-' + item.id}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    setTab(item.id);
                  }}
                  style={({ pressed }) => [
                    styles.tabPill,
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
                      },
                    ]}
                  >
                    {item.label}
                  </Text>
                  {!!item.count && (
                    <Text
                      style={[
                        buzzTypography.micro,
                        styles.tabular,
                        {
                          color: selected ? colors.onPrimary : colors.onSurfaceVariant,
                          opacity: selected ? 0.85 : 0.9,
                        },
                      ]}
                    >
                      {item.count}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </ScrollView>

          {/* Loading / Error State */}
          {!detail && details.isLoading ? (
            <ActivityIndicator style={{ marginTop: 40 }} color={colors.onSurfaceVariant} />
          ) : !detail && details.isError ? (
            <Pressable onPress={() => void details.refetch()} style={styles.emptyBox}>
              <Ionicons name="alert-circle-outline" size={24} color={colors.error} />
              <Text style={[buzzTypography.body, { color: colors.onSurface }]}>
                无法加载智能体详情，点按重试
              </Text>
            </Pressable>
          ) : null}

          {/* TAB 1: OVERVIEW */}
          {detail && tab === 'overview' && (
            <View style={styles.tabBody}>
              <View style={styles.sectionBlock}>
                <Text style={[buzzTypography.sectionLabel, styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                  简介与指令
                </Text>
                <View
                  style={[
                    styles.card,
                    {
                      backgroundColor: colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  <View style={styles.fieldBlock}>
                    <Text style={[buzzTypography.caption, styles.fieldLabel, { color: colors.onSurfaceVariant }]}>
                      简介
                    </Text>
                    <TextInput
                      value={draftDescription}
                      onChangeText={(text) => setDraftDescription(text.slice(0, 280))}
                      onFocus={() => setFocusedField('description')}
                      onBlur={() => setFocusedField(null)}
                      placeholder="这个智能体擅长协助处理什么？"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={[
                        styles.input,
                        {
                          color: colors.onSurface,
                          backgroundColor: colors.surface,
                          borderColor: focusedField === 'description' ? colors.primary : colors.outlineVariant,
                        },
                      ]}
                    />
                  </View>

                  <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

                  <View style={styles.fieldBlock}>
                    <Text style={[buzzTypography.caption, styles.fieldLabel, { color: colors.onSurfaceVariant }]}>
                      系统指令
                    </Text>
                    <TextInput
                      value={draftInstructions}
                      onChangeText={setDraftInstructions}
                      onFocus={() => setFocusedField('instructions')}
                      onBlur={() => setFocusedField(null)}
                      multiline
                      placeholder="设定该智能体的角色定位、回复风格与协作规范…"
                      placeholderTextColor={colors.onSurfaceVariant}
                      style={[
                        styles.input,
                        styles.textarea,
                        {
                          color: colors.onSurface,
                          backgroundColor: colors.surface,
                          borderColor: focusedField === 'instructions' ? colors.primary : colors.outlineVariant,
                        },
                      ]}
                    />
                  </View>

                  {isDirty && (
                    <View style={styles.saveBar}>
                      <Pressable
                        disabled={saving}
                        onPress={() => {
                          setDraftDescription(detail.description ?? '');
                          setDraftInstructions(detail.systemPrompt ?? '');
                        }}
                        style={({ pressed }) => [
                          styles.secondaryBtn,
                          {
                            backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
                            borderColor: colors.outlineVariant,
                          },
                        ]}
                      >
                        <Text style={[buzzTypography.caption, { color: colors.onSurface }]}>重置</Text>
                      </Pressable>
                      <Pressable
                        disabled={saving}
                        onPress={() => void saveOverview()}
                        style={({ pressed }) => [
                          styles.primaryBtn,
                          {
                            backgroundColor: colors.primary,
                            opacity: saving ? 0.65 : pressed ? 0.85 : 1,
                          },
                        ]}
                      >
                        <Text style={[buzzTypography.caption, { color: colors.onPrimary, fontWeight: '600' }]}>
                          {saving ? '保存中…' : '保存修改'}
                        </Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              </View>

              <View style={styles.sectionBlock}>
                <Text style={[buzzTypography.sectionLabel, styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                  运行环境
                </Text>
                <View
                  style={[
                    styles.card,
                    {
                      backgroundColor: colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  <View style={styles.infoRow}>
                    <View style={[styles.rowIconBox, { backgroundColor: colors.surfaceContainerLow }]}>
                      <Ionicons name="hardware-chip-outline" size={16} color={colors.onSurface} />
                    </View>
                    <View style={styles.infoRowBody}>
                      <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                        Runtime / CLI
                      </Text>
                      <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                        {detail.cliId}
                      </Text>
                    </View>
                    <BuzzBadge
                      label={detail.status === 'online' ? '在线' : '离线'}
                      tone={detail.status === 'online' ? 'success' : 'neutral'}
                    />
                  </View>

                  <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

                  <Pressable
                    disabled={!detail.workingDir}
                    onPress={() => detail.workingDir && copy(detail.workingDir, '已复制工作目录')}
                    style={({ pressed }) => [
                      styles.infoRow,
                      pressed && detail.workingDir && { backgroundColor: colors.surfaceContainerLow },
                    ]}
                  >
                    <View style={[styles.rowIconBox, { backgroundColor: colors.surfaceContainerLow }]}>
                      <Ionicons name="folder-outline" size={16} color={colors.onSurface} />
                    </View>
                    <View style={styles.infoRowBody}>
                      <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                        工作目录
                      </Text>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={[styles.monoSmall, { color: colors.onSurfaceVariant }]}
                      >
                        {detail.workingDir || '未配置'}
                      </Text>
                    </View>
                    {!!detail.workingDir && (
                      <Ionicons name="copy-outline" size={15} color={colors.onSurfaceVariant} />
                    )}
                  </Pressable>

                  <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />

                  <Pressable
                    onPress={() => copy(detail.id, '已复制 Agent ID')}
                    style={({ pressed }) => [
                      styles.infoRow,
                      pressed && { backgroundColor: colors.surfaceContainerLow },
                    ]}
                  >
                    <View style={[styles.rowIconBox, { backgroundColor: colors.surfaceContainerLow }]}>
                      <Ionicons name="key-outline" size={16} color={colors.onSurface} />
                    </View>
                    <View style={styles.infoRowBody}>
                      <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                        Agent ID
                      </Text>
                      <Text numberOfLines={1} style={[styles.monoSmall, { color: colors.onSurfaceVariant }]}>
                        {detail.id}
                      </Text>
                    </View>
                    <Ionicons name="copy-outline" size={15} color={colors.onSurfaceVariant} />
                  </Pressable>
                </View>
              </View>
            </View>
          )}

          {/* TAB 2: CHANNELS */}
          {detail && tab === 'channels' && (
            <View style={styles.tabBody}>
              {detail.channels.length === 0 ? (
                <View style={styles.emptyBox}>
                  <View style={[styles.emptyIcon, { backgroundColor: colors.surfaceContainerLow }]}>
                    <Ionicons name="chatbubbles-outline" size={22} color={colors.onSurfaceVariant} />
                  </View>
                  <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                    暂未加入任何频道
                  </Text>
                  <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                    可在高级管理中将智能体添加到协作频道
                  </Text>
                </View>
              ) : (
                <View
                  style={[
                    styles.card,
                    {
                      backgroundColor: colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  {detail.channels.map((ch, idx) => (
                    <React.Fragment key={ch.channelId}>
                      {idx > 0 && <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />}
                      <Pressable
                        onPress={() =>
                          router.push({ pathname: '/channel/[id]', params: { id: ch.channelId } })
                        }
                        style={({ pressed }) => [
                          styles.infoRow,
                          pressed && { backgroundColor: colors.surfaceContainerLow },
                        ]}
                      >
                        <View style={[styles.rowIconBox, { backgroundColor: colors.surfaceContainerLow }]}>
                          <Text style={{ fontSize: 15, fontWeight: '700', color: colors.onSurfaceVariant }}>
                            {ch.kind === 'dm' ? '@' : '#'}
                          </Text>
                        </View>
                        <View style={styles.infoRowBody}>
                          <Text
                            numberOfLines={1}
                            style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}
                          >
                            {ch.name}
                          </Text>
                          {!!ch.topic && (
                            <Text
                              numberOfLines={1}
                              style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                            >
                              {ch.topic}
                            </Text>
                          )}
                        </View>
                        <BuzzBadge
                          label={ch.autoReply || ch.kind === 'dm' ? '自动回复' : '@提及'}
                          tone={ch.autoReply ? 'success' : 'neutral'}
                        />
                        <Ionicons
                          name="chevron-forward"
                          size={15}
                          color={colors.onSurfaceVariant}
                          style={{ opacity: 0.45 }}
                        />
                      </Pressable>
                    </React.Fragment>
                  ))}
                </View>
              )}

              <Pressable
                onPress={() =>
                  router.push({
                    pathname: '/agent/manage/[id]',
                    params: channelId ? { id, channelId } : { id },
                  })
                }
                style={({ pressed }) => [
                  styles.outlineAction,
                  {
                    backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                    borderColor: colors.outlineVariant,
                  },
                ]}
              >
                <Ionicons name="settings-outline" size={16} color={colors.onSurface} />
                <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                  管理频道成员与回复策略
                </Text>
              </Pressable>
            </View>
          )}

          {/* TAB 3: SCHEDULES */}
          {detail && tab === 'schedules' && (
            <View style={styles.tabBody}>
              {schedulesQuery.isLoading ? (
                <ActivityIndicator style={{ marginTop: 32 }} color={colors.onSurfaceVariant} />
              ) : !schedulesQuery.data?.length ? (
                <View style={styles.emptyBox}>
                  <View style={[styles.emptyIcon, { backgroundColor: colors.surfaceContainerLow }]}>
                    <Ionicons name="time-outline" size={22} color={colors.onSurfaceVariant} />
                  </View>
                  <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                    暂无定时任务
                  </Text>
                  <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                    为该智能体配置的周期或定时任务会显示在这里
                  </Text>
                </View>
              ) : (
                <View
                  style={[
                    styles.card,
                    {
                      backgroundColor: colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ]}
                >
                  {schedulesQuery.data.map((sched, idx) => (
                    <React.Fragment key={sched.id}>
                      {idx > 0 && <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />}
                      <View style={styles.scheduleRow}>
                        <View style={styles.infoRowBody}>
                          <View style={styles.scheduleTop}>
                            <Text
                              numberOfLines={1}
                              style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '600', flex: 1 }]}
                            >
                              {sched.title || sched.prompt.slice(0, 32)}
                            </Text>
                            <BuzzBadge
                              label={sched.enabled ? '已启用' : '已暂停'}
                              tone={sched.enabled ? 'success' : 'neutral'}
                            />
                          </View>
                          <Text
                            numberOfLines={2}
                            style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                          >
                            {sched.prompt}
                          </Text>
                          <View style={styles.scheduleFooter}>
                            <Text style={[styles.monoSmall, { color: colors.onSurfaceVariant }]}>
                              {sched.cronExpr || (sched.intervalSec ? `每 ${Math.max(1, Math.round(sched.intervalSec / 60))} 分钟` : '单次')}
                            </Text>
                            <Pressable
                              disabled={runningScheduleId === sched.id}
                              onPress={() => void runScheduleNow(sched)}
                              style={({ pressed }) => [
                                styles.runBtn,
                                {
                                  backgroundColor: pressed ? colors.surfaceContainer : colors.surfaceContainerLow,
                                },
                              ]}
                            >
                              <Ionicons name="play" size={11} color={colors.onSurface} />
                              <Text style={[buzzTypography.micro, { color: colors.onSurface }]}>
                                {runningScheduleId === sched.id ? '触发中…' : '立即运行'}
                              </Text>
                            </Pressable>
                          </View>
                        </View>
                      </View>
                    </React.Fragment>
                  ))}
                </View>
              )}
            </View>
          )}

          {/* TAB 4: ACTIVITY */}
          {detail && tab === 'activity' && (
            <View style={styles.tabBody}>
              {detail.sessions.length > 0 && (
                <View style={styles.sectionBlock}>
                  <Text style={[buzzTypography.sectionLabel, styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                    终端会话（{detail.sessions.length}）
                  </Text>
                  <View
                    style={[
                      styles.card,
                      {
                        backgroundColor: colors.surfaceContainerLowest,
                        borderColor: colors.outlineVariant,
                      },
                    ]}
                  >
                    {detail.sessions.map((s, idx) => {
                      const state = s.state || s.status || 'active';
                      const live = state !== 'closed' && state !== 'offline';
                      return (
                        <React.Fragment key={s.sessionId}>
                          {idx > 0 && <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />}
                          <Pressable
                            onPress={() =>
                              router.push(
                                `/terminal/${encodeURIComponent(s.sessionId)}?agentId=${encodeURIComponent(detail.id)}`,
                              )
                            }
                            style={({ pressed }) => [
                              styles.infoRow,
                              pressed && { backgroundColor: colors.surfaceContainerLow },
                            ]}
                          >
                            <View style={[styles.rowIconBox, { backgroundColor: colors.surfaceContainerLow }]}>
                              <Ionicons name="terminal-outline" size={16} color={colors.onSurface} />
                            </View>
                            <View style={styles.infoRowBody}>
                              <Text
                                numberOfLines={1}
                                style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}
                              >
                                {s.channelName ? `#${s.channelName}` : s.title || s.sessionId.slice(0, 10)}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[styles.monoSmall, { color: colors.onSurfaceVariant }]}
                              >
                                {s.workingDir || s.sessionId}
                              </Text>
                            </View>
                            <BuzzBadge label={live ? '运行中' : '已结束'} tone={live ? 'success' : 'neutral'} />
                          </Pressable>
                        </React.Fragment>
                      );
                    })}
                  </View>
                </View>
              )}

              <View style={styles.sectionBlock}>
                <Text style={[buzzTypography.sectionLabel, styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                  近期消息（{detail.recentMessages.length}）
                </Text>
                {detail.recentMessages.length === 0 ? (
                  <View style={styles.emptyBox}>
                    <View style={[styles.emptyIcon, { backgroundColor: colors.surfaceContainerLow }]}>
                      <Ionicons name="pulse-outline" size={22} color={colors.onSurfaceVariant} />
                    </View>
                    <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                      暂无近期活动
                    </Text>
                  </View>
                ) : (
                  <View
                    style={[
                      styles.card,
                      {
                        backgroundColor: colors.surfaceContainerLowest,
                        borderColor: colors.outlineVariant,
                      },
                    ]}
                  >
                    {detail.recentMessages.slice(0, 15).map((msg, idx) => (
                      <React.Fragment key={msg.id}>
                        {idx > 0 && <View style={[styles.divider, { backgroundColor: colors.outlineVariant }]} />}
                        <Pressable
                          onPress={() =>
                            router.push({
                              pathname: '/channel/[id]',
                              params: { id: msg.channelId, messageId: msg.id },
                            })
                          }
                          style={({ pressed }) => [
                            styles.msgRow,
                            pressed && { backgroundColor: colors.surfaceContainerLow },
                          ]}
                        >
                          <View style={styles.msgHeader}>
                            <Text
                              numberOfLines={1}
                              style={[buzzTypography.caption, { color: colors.onSurfaceVariant, fontWeight: '600' }]}
                            >
                              #{msg.channelName}
                            </Text>
                            <Text style={[buzzTypography.timestamp, { color: colors.onSurfaceVariant }]}>
                              {formatRelativeTime(msg.createdAt)}
                            </Text>
                          </View>
                          <Text
                            numberOfLines={2}
                            style={[buzzTypography.bodySmall, { color: colors.onSurface }]}
                          >
                            {stripMarkdownPreview(msg.content)}
                          </Text>
                        </Pressable>
                      </React.Fragment>
                    ))}
                  </View>
                )}
              </View>
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      {menuOpen && (
        <WorkspaceMenu
          position="top-right"
          close={() => setMenuOpen(false)}
          items={[
            {
              label: '高级管理与模型配置',
              icon: 'options-outline',
              onPress: () => {
                setMenuOpen(false);
                router.push({
                  pathname: '/agent/manage/[id]',
                  params: channelId ? { id, channelId } : { id },
                });
              },
            },
            {
              label: '复制 Agent ID',
              icon: 'copy-outline',
              onPress: () => {
                setMenuOpen(false);
                copy(id, '已复制 Agent ID');
              },
            },
            ...(detail
              ? [
                  {
                    label: detail.archived ? '恢复智能体' : '归档智能体',
                    icon: (detail.archived ? 'refresh-outline' : 'archive-outline') as keyof typeof Ionicons.glyphMap,
                    onPress: () => {
                      setMenuOpen(false);
                      toggleArchive();
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 6,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scroll: {
    paddingBottom: 40,
  },
  hero: {
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 14,
    gap: 14,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 14,
  },
  heroInfo: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  heroName: {
    fontSize: 21,
    lineHeight: 26,
    fontWeight: '700',
    flexShrink: 1,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  pathPill: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: buzzRadii.xs,
    maxWidth: '100%',
    marginTop: 2,
  },
  monoSmall: {
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    fontSize: 12,
    lineHeight: 16,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  primaryBtn: {
    minHeight: 38,
    paddingHorizontal: 16,
    borderRadius: buzzRadii.pill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  secondaryBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  tabStrip: {
    paddingHorizontal: 18,
    paddingVertical: 6,
    gap: 8,
    alignItems: 'center',
  },
  tabPill: {
    minHeight: 34,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  tabBody: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 18,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionTitle: {
    paddingHorizontal: 4,
  },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 14,
  },
  fieldBlock: {
    padding: 14,
    gap: 6,
  },
  fieldLabel: {
    fontWeight: '600',
  },
  input: {
    borderRadius: buzzRadii.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    lineHeight: 21,
  },
  textarea: {
    minHeight: 96,
    textAlignVertical: 'top',
  },
  saveBar: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 56,
  },
  rowIconBox: {
    width: 32,
    height: 32,
    borderRadius: buzzRadii.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoRowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  outlineAction: {
    minHeight: 46,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  scheduleRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  scheduleTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  scheduleFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  runBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: buzzRadii.pill,
  },
  msgRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 4,
  },
  msgHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  emptyBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 44,
    gap: 8,
  },
  emptyIcon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
});
