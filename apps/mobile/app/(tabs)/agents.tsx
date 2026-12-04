import { Ionicons } from '@expo/vector-icons';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Stack, useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { useToast } from '@/components/CopyFeedback';
import { RoundClose, useCloseProfileScreen } from '@/components/ProfileSurface';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function AgentsScreen() {
  const router = useRouter();
  const close = useCloseProfileScreen();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const { participants, refreshBootstrap } = useBubai();
  const [showArchived, setShowArchived] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const agents = participants.filter((person) => person.role === 'agent');
  const archivedCount = agents.filter((agent) => agent.archived).length;
  const visibleAgents = agents.filter(
    (agent) => showArchived || !agent.archived,
  );

  const refresh = async () => {
    setRefreshing(true);
    try {
      await refreshBootstrap();
    } catch (err) {
      toast(`无法刷新智能体：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.header}>
        <RoundClose onPress={close} />
        <Text
          accessibilityRole="header"
          style={[buzzTypography.title, { color: colors.onSurface }]}
        >
          智能体
        </Text>
      </View>
      <FlatList
        data={visibleAgents}
        keyExtractor={(agent) => agent.id}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            tintColor={colors.onSurfaceVariant}
          />
        }
        renderItem={({ item: agent }) => {
          const subtitle = agent.archived
            ? '已归档'
            : agent.description?.trim() ||
              agent.cliId ||
              (agent.status === 'online' ? '在线' : '离线');
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={agent.name}
              testID={'agent-card-' + agent.id}
              onPress={() =>
                router.push({
                  pathname: '/agent/[id]',
                  params: { id: agent.id },
                })
              }
              style={({ pressed }) => [
                styles.row,
                pressed && { backgroundColor: colors.surfaceContainerLow },
              ]}
            >
              <BuzzAvatar
                name={agent.name}
                uri={agent.avatarUrl}
                size={42}
                isAgent
                status={agent.status === 'online' ? 'online' : 'offline'}
                backgroundColor={colors.surfaceContainerLow}
              />
              <View style={styles.rowBody}>
                <Text
                  style={[
                    buzzTypography.body,
                    styles.name,
                    { color: colors.onSurface },
                  ]}
                  numberOfLines={1}
                >
                  {agent.name}
                </Text>
                <Text
                  style={[
                    buzzTypography.caption,
                    { color: colors.onSurfaceVariant },
                  ]}
                  numberOfLines={1}
                >
                  {subtitle}
                </Text>
              </View>
              <Ionicons
                name="chevron-forward"
                size={16}
                color={colors.onSurfaceVariant}
                style={styles.chevron}
              />
            </Pressable>
          );
        }}
        ListEmptyComponent={
          <Text
            style={[
              buzzTypography.body,
              styles.empty,
              { color: colors.onSurfaceVariant },
            ]}
          >
            你还没有添加智能体。
          </Text>
        }
        ListFooterComponent={
          archivedCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              style={styles.archived}
              onPress={() => setShowArchived(!showArchived)}
            >
              <Text
                style={[
                  buzzTypography.bodySmall,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                {showArchived ? '隐藏已归档' : '查看已归档'}（{archivedCount}）
              </Text>
            </Pressable>
          ) : null
        }
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    paddingHorizontal: 16,
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  list: {
    paddingHorizontal: 12,
    paddingTop: 4,
    paddingBottom: 28,
  },
  row: {
    minHeight: 62,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: buzzRadii.md,
  },
  rowBody: {
    flex: 1,
    gap: 2,
  },
  name: {
    fontWeight: '600',
  },
  chevron: {
    opacity: 0.45,
  },
  empty: {
    textAlign: 'center',
    padding: 20,
  },
  archived: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
});
