import React, { useState } from 'react';
import { Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { mobileCommunityRoster } from '@/services/auth';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useToast } from '@/components/CopyFeedback';
import { useBubai } from '@/store/BubaiProvider';
import { useActivity } from '@/store/useActivity';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { useVoiceShortcut } from './VoiceShortcut';
import { NavigationGlass } from './NavigationGlass';
import type { ChannelOrder } from '@/services/activityViews';
import { iosWorkspaceDockHeight, WorkspaceMenu, type WorkspaceMenuItem } from './WorkspaceMenu';

type Icon = React.ComponentProps<typeof Ionicons>['name'];
export type MessagesFilter = 'all' | 'unread' | 'active' | 'channels' | 'dms';
const messageFilters: ReadonlyArray<{
  key: MessagesFilter;
  label: string;
}> = [
  { key: 'all', label: '全部' },
  { key: 'unread', label: '未读' },
  { key: 'active', label: '活跃会话' },
  { key: 'channels', label: '频道' },
  { key: 'dms', label: '私聊' },
];
function Tool({
  icon,
  label,
  onPress,
  id,
  badge,
  initial,
}: {
  icon?: Icon;
  label: string;
  onPress: () => void;
  id?: string;
  badge?: boolean;
  initial?: string;
}) {
  const { colors, mode } = useBuzzTheme();
  return (
    <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
      <Pressable
        testID={id}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={onPress}
        style={({ pressed }) => [styles.tool, Platform.OS !== 'ios' && pressed && { opacity: 0.65 }]}
      >
        {initial ? (
          <View style={[styles.avatar, { backgroundColor: colors.surfaceContainerLow }]}>
            <Text style={{ color: colors.onSurface, fontSize: 15, fontWeight: '600' }}>{initial}</Text>
          </View>
        ) : (
          icon && <Ionicons name={icon} size={22} color={colors.onSurface} />
        )}
        {badge && <View style={[styles.badge, { backgroundColor: colors.error }]} />}
      </Pressable>
    </NavigationGlass>
  );
}

export function WorkspaceHeader({
  filter,
  selectFilter,
  preview,
  selectPreview,
  order, selectOrder, activeDays, selectDays,
}: {
  filter: MessagesFilter;
  order: ChannelOrder;
  selectOrder: (mode: ChannelOrder) => void;
  activeDays: number;
  selectDays: (days: number) => void;
  preview: number;
  selectPreview: (n: number) => void;
  selectFilter: (f: MessagesFilter) => void;
}) {
  const router = useRouter();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const {
    organizations,
    activeOrgId,
    switchOrganization,
    asks,
    authToken,
    serverUrl,
    currentUserId,
    instance,
  } = useBubai();
  const activity = useActivity();
  const active = organizations.find((org) => org.id === activeOrgId);
  const [menu, setMenu] = useState<'community' | 'more' | 'display' | 'preview' | 'sort' | 'days' | null>(null);
  const roster = useQuery({
    queryKey: ['community-roster', serverUrl, activeOrgId, currentUserId],
    enabled: menu === 'more' && Boolean(serverUrl && activeOrgId && authToken),
    queryFn: () => mobileCommunityRoster(serverUrl!, authToken!, activeOrgId!),
  });
  const openCommunity = Boolean(instance && !instance.authRequired && serverUrl);
  const role = roster.data?.members.find((member) => member.userId === currentUserId)?.role;
  const close = () => setMenu(null);
  const go = (path: '/agents' | '/settings' | '/connect' | '/members' | '/settings?section=appearance') => {
    close();
    router.push(path);
  };
  const items: WorkspaceMenuItem[] =
    menu === 'sort' ? (['alpha', 'recent'] as const).map(value => ({
      label: value === 'alpha' ? '按名称 A–Z' : '最近活动优先', selected: value === order,
      onPress: () => { selectOrder(value); close(); },
    })) : menu === 'days' ? [1, 7, 30, 90].map(days => ({
      label: `近 ${days} 天`, selected: activeDays === days, onPress: () => { selectDays(days); close(); },
    })) : menu === 'preview'
      ? [5, 10, 15, 20, 0].map((n) => ({
          label: n ? String(n) : '全部',
          selected: preview === n,
          onPress: () => {
            selectPreview(n);
            close();
          },
        }))
      : menu === 'display'
        ? [
            ...messageFilters.map((f) => ({
              label: f.label,
              selected: filter === f.key,
              onPress: () => {
                selectFilter(f.key);
                close();
              },
            })),
            { label: '排序', id: 'messages-sort', onPress: () => setMenu('sort') },
            filter === 'active' ? { label: '活跃时间范围', onPress: () => setMenu('days') }
              : { label: '每组显示数量', onPress: () => setMenu('preview') },
          ]
        : menu === 'community'
          ? [
              ...organizations.map((org) => ({
                label: org.name,
                id: org.id,
                icon: 'people-outline' as const,
                selected: activeOrgId === org.id,
                onPress: () => {
                  close();
                  void switchOrganization(org.id).catch((e) =>
                    toast(`切换失败：${e instanceof Error ? e.message : String(e)}`),
                  );
                },
              })),
              // QR scan / custom server URL entry temporarily hidden for Bubai.
              // {
              //   label: '连接服务器',
              //   icon: 'server-outline',
              //   id: 'change-connection',
              //   onPress: () => go('/connect'),
              // },
            ]
          : [
              {
                label: '切换社区',
                icon: 'swap-horizontal',
                id: 'community-menu',
                onPress: () => setMenu('community'),
              },
              ...(openCommunity || (authToken && (role === 'admin' || role === 'owner'))
                ? [
                    {
                      label: '邀请',
                      icon: 'person-add-outline' as const,
                      id: 'workspace-invite',
                      onPress: () => {
                        if (!openCommunity || !serverUrl) return go('/members');
                        close();
                        void Share.share({ message: serverUrl }).catch((e) =>
                          toast(`分享失败：${e instanceof Error ? e.message : String(e)}`),
                        );
                      },
                    },
                  ]
                : []),
              {
                label: '智能体',
                icon: 'hardware-chip-outline',
                onPress: () => go('/agents'),
              },
              {
                label: '外观',
                icon: 'color-palette-outline',
                onPress: () => go('/settings?section=appearance'),
              },
              {
                label: '设置',
                icon: 'settings-outline',
                id: 'settings-tab',
                onPress: () => go('/settings'),
              },
            ];
  return (
    <>
      <View style={styles.header}>
        <Tool
          id="workspace-display"
          icon="ellipsis-horizontal"
          label="显示选项"
          onPress={() => setMenu('display')}
        />
        <View style={{ flex: 1 }} />
        <Tool
          id="activity-tab"
          icon="notifications-outline"
          label="动态"
          onPress={() => router.push('/activity')}
          badge={asks.length > 0 || Boolean(activity.data?.items.some((item) => item.unreadCount > 0))}
        />
        <Tool
          id="workspace-more"
          label={`${active?.name || instance?.name || '社区'}，更多`}
          initial={Array.from(active?.name || instance?.name || 'Bubai')[0]}
          onPress={() => setMenu('more')}
        />
      </View>
      <Text accessibilityRole="header" style={[styles.heading, { color: colors.onSurface }]}>
        消息
      </Text>
      {menu && (
        <WorkspaceMenu
          items={items}
          position={menu === 'more' ? 'top-right' : 'sheet'}
          close={close}
          title={
            menu === 'community'
              ? '切换社区'
              : menu === 'display'
                ? '显示选项'
                : menu === 'preview'
                  ? '每组显示数量'
                  : undefined
          }
        />
      )}
    </>
  );
}
export function WorkspaceDock({ onCreate, menuOpen }: { onCreate: () => void; menuOpen: boolean }) {
  const { colors, mode } = useBuzzTheme();
  const { bottom } = useSafeAreaInsets();
  const router = useRouter();
  const ios = Platform.OS === 'ios';
  const diameter = ios ? iosWorkspaceDockHeight : 54;
  const voice = useVoiceShortcut(diameter);
  return (
    <>
      <NavigationGlass grouped menuOpen={menuOpen} appearance={mode} pointerEvents="box-none"
        style={[styles.dock, { bottom: Math.max(4, bottom), gap: ios ? 16 : 12 }]}>
        {(['search', 'create'] as const).map((action) => (
          <NavigationGlass key={action} appearance={mode} fallbackColor={colors.surfaceContainerLow}>
            <Pressable
              testID={action === 'create' ? 'workspace-new' : 'workspace-search'}
              accessibilityRole="button"
              accessibilityLabel={action === 'create' ? '新建' : '搜索消息'}
              onPress={action === 'create' ? onCreate : () => router.push('/search')}
              style={[styles.dockPress, { width: action === 'create' ? diameter * 2 : diameter, height: diameter }]}
            >
              <Ionicons name={action === 'create' ? 'add' : 'search'} size={22} color={colors.onSurface} />
              {action === 'create' && (
                <Text style={{ color: colors.onSurface, fontWeight: '600', fontSize: 15 }}>新建</Text>
              )}
            </Pressable>
          </NavigationGlass>
        ))}
        {voice.button}
      </NavigationGlass>
      {voice.sheet}
    </>
  );
}
const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 4,
  },
  tool: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badge: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  heading: {
    fontSize: 32,
    fontWeight: '700',
    lineHeight: 40,
    marginHorizontal: 18,
    marginTop: 5,
    marginBottom: 12,
  },
  dock: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
  },
  dockPress: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
});
