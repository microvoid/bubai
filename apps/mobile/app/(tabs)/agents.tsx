import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Stack, useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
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
  const { width, fontScale } = useWindowDimensions();
  const [showArchived, setShowArchived] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const agents = participants.filter((person) => person.role === 'agent');
  const archivedCount = agents.filter((agent) => agent.archived).length;
  const visibleAgents = agents.filter(
    (agent) => showArchived || !agent.archived,
  );
  const gridWidth = width - 28;
  const columns = Math.max(
    1,
    Math.min(4, Math.floor((gridWidth + 12) / (160 * fontScale + 12))),
  );
  const cardWidth = Math.floor((gridWidth - (columns - 1) * 12) / columns);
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
      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            tintColor={colors.onSurfaceVariant}
          />
        }
      >
        {visibleAgents.length === 0 && (
          <Text
            style={[
              buzzTypography.body,
              styles.empty,
              { color: colors.onSurfaceVariant },
            ]}
          >
            你还没有添加智能体。
          </Text>
        )}
        <View style={styles.grid}>
          {visibleAgents.map((agent) => (
            <Pressable
              key={agent.id}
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
                styles.card,
                {
                  width: cardWidth,
                  minHeight: 214 * Math.max(1, fontScale),
                  backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                  borderColor: colors.outlineVariant,
                },
              ]}
            >
              {!!agent.avatarUrl && (
                <Image
                  accessible={false}
                  source={{ uri: agent.avatarUrl }}
                  blurRadius={20}
                  style={styles.portraitBackdrop}
                />
              )}
              <View style={styles.cardMain}>
                <BuzzAvatar
                  name={agent.name}
                  uri={agent.avatarUrl}
                  size={104}
                  isAgent
                  backgroundColor={colors.surfaceContainerLow}
                />
                <Text
                  style={[
                    buzzTypography.titleSmall,
                    styles.center,
                    { color: colors.onSurface },
                  ]}
                  numberOfLines={1}
                >
                  {agent.name}
                </Text>
              </View>
              <Text
                style={[
                  buzzTypography.bodySmall,
                  styles.subtitle,
                  { color: colors.onSurfaceVariant },
                ]}
                numberOfLines={2}
              >
                {agent.archived
                  ? '已归档'
                  : agent.description?.trim() ||
                    agent.cliId ||
                    (agent.status === 'online' ? '在线' : '离线')}
              </Text>
            </Pressable>
          ))}
        </View>
        {archivedCount > 0 && (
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
        )}
      </ScrollView>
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
  scroll: { paddingHorizontal: 14, paddingBottom: 24, paddingTop: 6 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    alignItems: 'center',
    overflow: 'hidden',
  },
  cardMain: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    width: '100%',
  },
  portraitBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: '68%',
    opacity: 0.24,
  },
  subtitle: {
    minHeight: 44,
    textAlign: 'center',
    textAlignVertical: 'center',
    paddingTop: 10,
  },
  center: { textAlign: 'center' },
  empty: { textAlign: 'center', padding: 16 },
  archived: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
});
