import type { Participant } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Platform,
  Pressable,
  RefreshControl,
  SectionList,
  StyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
  type SectionListData,
  type SectionListRenderItemInfo,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useToast } from '@/components/CopyFeedback';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  SecondaryHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { useBubaiActions, useBubaiParticipants } from '@/store/BubaiProvider';

interface AgentSection {
  key: 'online' | 'offline';
  title: string;
  offline: boolean;
  data: readonly Participant[];
}

const agentKeyExtractor = (agent: Participant) => agent.id;

const AgentSeparator = memo(function AgentSeparator() {
  return <SecondaryDivider inset={68} />;
});

const AgentSectionHeader = memo(function AgentSectionHeader({
  title,
  isSecondSection,
}: {
  title: string;
  isSecondSection: boolean;
}) {
  const tokens = useSecondaryTokens();
  const textStyle = useMemo(
    () => ({ color: tokens.inkSecondary }),
    [tokens.inkSecondary],
  );

  return (
    <View
      style={[
        styles.sectionHeaderWrap,
        isSecondSection && styles.sectionHeaderSpaced,
      ]}
    >
      <Text style={[buzzTypography.sectionLabel, textStyle]}>{title}</Text>
    </View>
  );
});

const AgentRow = memo(function AgentRow({
  agent,
  dimmed,
  onOpenAgent,
}: {
  agent: Participant;
  dimmed: boolean;
  onOpenAgent: (agentId: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const isOnline = agent.status === 'online';
  const subtitle =
    agent.description?.trim() ||
    (isOnline ? t('agents:status.online') : t('agents:status.offline'));

  const handlePress = useCallback(() => {
    onOpenAgent(agent.id);
  }, [agent.id, onOpenAgent]);

  const dynamicStyles = useMemo(
    () => ({
      pressed: { backgroundColor: tokens.rowPressedBg },
      name: { color: tokens.inkPrimary },
      subtitle: { color: tokens.inkSecondary },
      cliTagBg: { backgroundColor: tokens.rowPressedBg },
      cliTagText: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary, tokens.rowPressedBg],
  );

  const rowPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.row,
      pressed && dynamicStyles.pressed,
    ],
    [dynamicStyles.pressed],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={agent.name}
      testID={`agent-card-${agent.id}`}
      onPress={handlePress}
      style={rowPressableStyle}
    >
      <View style={[styles.rowInner, dimmed && styles.rowDimmed]}>
        <BuzzAvatar
          name={agent.name}
          uri={agent.avatarUrl}
          size={40}
          isAgent
          status={isOnline ? 'online' : 'offline'}
          backgroundColor={tokens.rowPressedBg}
        />
        <View style={styles.rowBody}>
          <View style={styles.titleRow}>
            <Text
              style={[
                buzzTypography.titleSmall,
                styles.name,
                dynamicStyles.name,
              ]}
              numberOfLines={1}
            >
              {agent.name}
            </Text>
            {agent.archived ? (
              <BuzzBadge label={t('agents:status.archived', 'Archived')} tone="neutral" />
            ) : Boolean(agent.cliId) ? (
              <View style={[styles.cliTag, dynamicStyles.cliTagBg]}>
                <Text
                  numberOfLines={1}
                  style={[styles.cliTagText, dynamicStyles.cliTagText]}
                >
                  {agent.cliId}
                </Text>
              </View>
            ) : null}
          </View>
          <Text
            style={[buzzTypography.caption, dynamicStyles.subtitle]}
            numberOfLines={1}
          >
            {subtitle}
          </Text>
        </View>
      </View>
      <Ionicons
        name="chevron-forward"
        size={16}
        color={tokens.inkSecondary}
        style={styles.chevron}
      />
    </Pressable>
  );
});

const AgentsScreen = memo(function AgentsScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const close = useCloseProfileScreen();
  const tokens = useSecondaryTokens();
  const toast = useToast();
  const participants = useBubaiParticipants();
  const { refreshBootstrap } = useBubaiActions();

  const [showArchived, setShowArchived] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const { archivedCount, sections } = useMemo(() => {
    let archived = 0;
    const online: Participant[] = [];
    const offline: Participant[] = [];

    for (let i = 0; i < participants.length; i += 1) {
      const person = participants[i];
      if (person.role !== 'agent') continue;
      if (person.archived) archived += 1;
      if (!showArchived && person.archived) continue;
      if (person.status === 'online') {
        online.push(person);
      } else {
        offline.push(person);
      }
    }

    const nextSections: AgentSection[] = [];
    if (online.length > 0) {
      nextSections.push({
        key: 'online',
        title: t('agents:sections.online', {
          defaultValue: 'Online · {count}',
          count: online.length,
        }),
        offline: false,
        data: online,
      });
    }
    if (offline.length > 0) {
      nextSections.push({
        key: 'offline',
        title: t('agents:sections.offline', {
          defaultValue: 'Offline · {count}',
          count: offline.length,
        }),
        offline: true,
        data: offline,
      });
    }

    return { archivedCount: archived, sections: nextSections };
  }, [participants, showArchived, t]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void refreshBootstrap()
      .catch((err) => {
        toast(
          t('agents:errors.refreshFailed', {
            defaultValue: 'Unable to refresh agents: {message}',
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        setRefreshing(false);
      });
  }, [refreshBootstrap, t, toast]);

  const handleOpenAgent = useCallback(
    (agentId: string) => {
      router.push({
        pathname: '/agent/[id]',
        params: { id: agentId },
      });
    },
    [router],
  );

  const handleToggleArchived = useCallback(() => {
    setShowArchived((prev) => !prev);
  }, []);

  const renderAgentItem = useCallback(
    ({ item, section }: SectionListRenderItemInfo<Participant, AgentSection>) => (
      <AgentRow
        agent={item}
        dimmed={section.offline}
        onOpenAgent={handleOpenAgent}
      />
    ),
    [handleOpenAgent],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<Participant, AgentSection> }) => (
      <AgentSectionHeader
        title={section.title}
        isSecondSection={section.key === 'offline' && sections.length > 1}
      />
    ),
    [sections.length],
  );

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      archivedText: { color: tokens.inkSecondary },
      pressedBg: { backgroundColor: tokens.rowPressedBg },
    }),
    [tokens.inkSecondary, tokens.pageBg, tokens.rowPressedBg],
  );

  const archivedBtnStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.archivedBtn,
      pressed && dynamicStyles.pressedBg,
    ],
    [dynamicStyles.pressedBg],
  );

  const listEmpty = useMemo(
    () => (
      <SecondaryEmptyState
        icon="sparkles-outline"
        title={t('agents:empty.title', 'No agents yet')}
        description={t(
          'agents:empty.description',
          'Connected or added agents will appear here.',
        )}
      />
    ),
    [t],
  );

  const listFooter = useMemo(() => {
    if (archivedCount <= 0) return null;
    return (
      <View style={styles.footerWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showArchived }}
          onPress={handleToggleArchived}
          style={archivedBtnStyle}
        >
          <Text style={[buzzTypography.bodySmall, dynamicStyles.archivedText]}>
            {showArchived
              ? t('agents:archived.hide', {
                  defaultValue: 'Hide archived ({count})',
                  count: archivedCount,
                })
              : t('agents:archived.show', {
                  defaultValue: 'Show archived ({count})',
                  count: archivedCount,
                })}
          </Text>
        </Pressable>
      </View>
    );
  }, [
    archivedBtnStyle,
    archivedCount,
    dynamicStyles.archivedText,
    handleToggleArchived,
    showArchived,
    t,
  ]);

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="close"
        title={t('agents:title')}
        leftTestID="workspace-back"
        onLeftPress={close}
      />

      <SectionList
        sections={sections}
        keyExtractor={agentKeyExtractor}
        renderItem={renderAgentItem}
        renderSectionHeader={renderSectionHeader}
        ItemSeparatorComponent={AgentSeparator}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={styles.list}
        initialNumToRender={16}
        maxToRenderPerBatch={10}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={tokens.inkSecondary}
          />
        }
        ListEmptyComponent={listEmpty}
        ListFooterComponent={listFooter}
      />
    </SafeAreaView>
  );
});

export default AgentsScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  list: {
    paddingBottom: buzzGrid.lg,
    flexGrow: 1,
  },
  sectionHeaderWrap: {
    paddingHorizontal: buzzGrid.xs + buzzGrid.half,
    paddingTop: buzzGrid.twelve,
    paddingBottom: 6,
  },
  sectionHeaderSpaced: {
    paddingTop: buzzGrid.sm,
  },
  row: {
    minHeight: 60,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 10,
  },
  rowInner: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.twelve,
  },
  rowDimmed: {
    opacity: 0.72,
  },
  rowBody: {
    flex: 1,
    gap: 2,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  name: {
    flexShrink: 1,
  },
  cliTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: buzzRadii.xs,
    maxWidth: '42%',
  },
  cliTagText: {
    fontSize: 11,
    lineHeight: 14,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
  },
  chevron: {
    opacity: 0.5,
  },
  footerWrap: {
    alignItems: 'center',
    paddingTop: buzzGrid.xs,
  },
  archivedBtn: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xs,
    borderRadius: buzzRadii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
