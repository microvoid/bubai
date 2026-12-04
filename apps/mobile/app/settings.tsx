import { useCopyFeedback, useToast } from '@/components/CopyFeedback';
import { buzzAccentChoices, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { type ReactNode, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { OwnProfileStatus } from '@/components/ProfileStatus';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzButton, BuzzInput } from '@/components/BuzzComponents';
import { CommunityMembers } from '@/components/CommunityMembers';
import {
  PresenceBadge,
  RoundClose,
  useCloseProfileScreen,
} from '@/components/ProfileSurface';
import {
  mobileCreateOrganization,
  mobileUpdateOwnProfile,
} from '@/services/auth';
import { useBubai } from '@/store/BubaiProvider';
import { type ThemePreference, useBuzzTheme } from '@/theme/ThemeProvider';

const modes: Array<{ id: ThemePreference; label: string }> = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
];

function Group({ children }: { children: ReactNode }) {
  const { colors } = useBuzzTheme();
  return (
    <View style={[styles.group, { backgroundColor: colors.surfaceContainerLowest, borderColor: colors.outlineVariant }]}>
      {children}
    </View>
  );
}

function Row({
  label,
  value,
  onPress,
  icon,
  disabled,
  testID,
  danger,
}: {
  label: string;
  value?: string | null;
  onPress?: () => void;
  icon?: keyof typeof Ionicons.glyphMap;
  disabled?: boolean;
  testID?: string;
  danger?: boolean;
}) {
  const { colors } = useBuzzTheme();
  return (
    <Pressable
      testID={testID}
      accessibilityRole={onPress ? 'button' : undefined}
      disabled={disabled || !onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        pressed && onPress && { backgroundColor: colors.surfaceContainerLow },
        disabled && { opacity: 0.55 },
      ]}
    >
      <View style={{ flex: 1 }}>
        <Text
          style={[
            buzzTypography.body,
            { color: danger ? colors.error : colors.onSurface },
          ]}
        >
          {label}
        </Text>
        {!!value && (
          <Text
            style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
            numberOfLines={2}
          >
            {value}
          </Text>
        )}
      </View>
      {!!onPress && (
        <Ionicons
          name={icon ?? 'chevron-forward'}
          size={18}
          color={colors.onSurfaceVariant}
        />
      )}
    </Pressable>
  );
}

export default function SettingsScreen() {
  const router = useRouter();
  const close = useCloseProfileScreen();
  const { section } = useLocalSearchParams<{ section?: string }>();
  const scroll = useRef<ScrollView>(null);
  const { colors, mode, preference, accentId, setPreference, setAccentId } =
    useBuzzTheme();
  const {
    client,
    serverUrl,
    currentUserId,
    participants,
    authUser,
    authToken,
    authRequired,
    reloadAccount,
    organizations,
    activeOrgId,
    switchOrganization,
    signOut,
    wsState,
    notificationRegistration,
    setNotificationsEnabled,
  } = useBubai();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const copy = useCopyFeedback();
  const toast = useToast();
  const [communityName, setCommunityName] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const push = useQuery({
    queryKey: ['device-push-enabled', serverUrl, currentUserId],
    queryFn: notificationRegistration,
    enabled: Boolean(authToken),
  });
  const person = participants.find(
    (p) => p.role === 'human' && p.id === currentUserId,
  );
  const name = authUser?.name || person?.name || '我的资料';
  const avatarUrl = authUser?.image || person?.avatarUrl;
  const online = wsState === 'open';
  async function perform(action: () => Promise<unknown>, errorTitle: string) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (err) {
      toast(`${errorTitle}：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }
  async function saveProfile(fields: { name?: string; image?: string }) {
    if (!serverUrl || !authToken) throw new Error('请先登录');
    await mobileUpdateOwnProfile(serverUrl, authToken, fields);
    await reloadAccount();
  }
  async function choosePhoto() {
    if (!client || !serverUrl) return;
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
    });
    const photo = result.canceled ? null : result.assets[0];
    if (!photo) return;
    const data = new FormData();
    data.append('file', {
      uri: photo.uri,
      type: photo.mimeType || 'image/jpeg',
      name: photo.fileName || 'profile.jpg',
    } as unknown as Blob);
    const attachment = await client.uploadFile(data);
    await saveProfile({ image: attachment.url });
  }
  return (
    <SafeAreaView
      style={[styles.root, { backgroundColor: colors.surfaceContainerHigh }]}
    >
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.header}>
        <RoundClose onPress={close} background={colors.surface} />
      </View>
      <ScrollView
        ref={scroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
      >
        <View style={styles.identity}>
          <BuzzAvatar
            name={name}
            uri={avatarUrl}
            size={128}
            backgroundColor={colors.surfaceContainerLow}
          />
          <Text
            accessibilityRole="header"
            style={[
              buzzTypography.title,
              styles.center,
              { color: colors.onSurface },
            ]}
          >
            {name}
          </Text>
          <PresenceBadge online={online} />
          <OwnProfileStatus key={currentUserId} participantStatus={person?.customStatus} />
        </View>
        <Group>
          {authUser && <Row label={authUser.email} value="当前账号" />}
          <Row
            label="复制账号 ID"
            testID="profile-copy-id"
            icon="copy-outline"
            onPress={() => copy(currentUserId, '已复制账号 ID')}
          />
        </Group>
        {authUser && (
          <Group>
            <Row
              label="显示名称"
              onPress={() => setNameDraft(name)}
              disabled={busy}
              testID="profile-display-name"
            />
            {nameDraft !== null && (
              <View style={styles.form}>
                <BuzzInput
                  value={nameDraft}
                  onChangeText={setNameDraft}
                  autoFocus
                  placeholder="显示名称"
                  accessibilityLabel="新的显示名称"
                />
                <View style={styles.formActions}>
                  <BuzzButton
                    title="取消"
                    onPress={() => setNameDraft(null)}
                    disabled={busy}
                  />
                  <BuzzButton
                    title="保存"
                    disabled={busy || !nameDraft.trim()}
                    onPress={() =>
                      void perform(async () => {
                        await saveProfile({ name: nameDraft.trim() });
                        setNameDraft(null);
                      }, '保存失败')
                    }
                  />
                </View>
              </View>
            )}
            <Row
              label="编辑头像"
              onPress={() => void perform(choosePhoto, '更新头像失败')}
              disabled={busy}
            />
          </Group>
        )}
        {authToken && (
          <Group>
            <View style={styles.row}>
              <Text
                style={[
                  buzzTypography.body,
                  { color: colors.onSurface, flex: 1 },
                ]}
              >
                推送通知
              </Text>
              <Switch
                accessibilityLabel="推送通知"
                value={push.data === true}
                disabled={busy || push.isLoading}
                onValueChange={(enabled) =>
                  void perform(async () => {
                    await setNotificationsEnabled(enabled);
                    await push.refetch();
                  }, '更新通知失败')
                }
              />
            </View>
          </Group>
        )}

        <Group>
          <Row
            label="Bubai 服务器"
            value={serverUrl || '尚未配置'}
            // Server switch entry temporarily hidden for Bubai.
            // onPress={() => router.push('/connect')}
          />
          <Row
            label="服务连接"
            value={
              {
                connecting: '连接中',
                open: '已连接',
                reconnecting: '重新连接中',
                closed: '已断开',
              }[wsState]
            }
          />
        </Group>
        <View
          onLayout={(event) => {
            if (section === 'appearance')
              scroll.current?.scrollTo({
                y: event.nativeEvent.layout.y,
                animated: false,
              });
          }}
        >
          <Group>
            <Text
              style={[
                buzzTypography.titleSmall,
                styles.groupTitle,
                { color: colors.onSurface },
              ]}
            >
              外观
            </Text>
            <View style={styles.modes}>
              {modes.map((opt) => (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: preference === opt.id }}
                  onPress={() => setPreference(opt.id)}
                  style={[
                    styles.mode,
                    {
                      backgroundColor:
                        preference === opt.id
                          ? colors.primary
                          : colors.surfaceContainerLow,
                    },
                  ]}
                >
                  <Text
                    style={[
                      buzzTypography.label,
                      {
                        color:
                          preference === opt.id
                            ? colors.onPrimary
                            : colors.onSurface,
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <View style={styles.swatches}>
              {buzzAccentChoices.map((choice) => (
                <Pressable
                  key={choice.id}
                  accessibilityRole="button"
                  accessibilityLabel={choice.name}
                  accessibilityState={{ selected: accentId === choice.id }}
                  onPress={() => setAccentId(choice.id)}
                  style={styles.swatchTarget}
                >
                  <View
                    style={[
                      styles.swatch,
                      {
                        backgroundColor:
                          mode === 'dark' ? choice.dark : choice.light,
                        borderColor:
                          accentId === choice.id
                            ? colors.onSurface
                            : 'transparent',
                      },
                    ]}
                  />
                </Pressable>
              ))}
            </View>
          </Group>
        </View>

        {authUser && (
          <>
            <Group>
              <Row
                label="退出登录"
                icon="log-out-outline"
                danger
                disabled={busy}
                onPress={() =>
                  void perform(async () => {
                    await signOut();
                    // On strict servers, losing the session already removes the protected native stack.
                    if (!authRequired) router.replace('/connect');
                  }, '退出失败')
                }
              />
            </Group>
            <Group>
              {organizations.map((org) => (
                <Row
                  key={org.id}
                  label={org.name}
                  icon={
                    activeOrgId === org.id ? 'checkmark' : 'chevron-forward'
                  }
                  disabled={busy}
                  onPress={() =>
                    void perform(
                      () => switchOrganization(org.id),
                      '切换社区失败',
                    )
                  }
                />
              ))}
              <Row
                label="创建社区"
                onPress={() => setCreateOpen(!createOpen)}
              />
              {createOpen && (
                <View style={styles.form}>
                  <BuzzInput
                    placeholder="新社区名称"
                    value={communityName}
                    onChangeText={setCommunityName}
                  />
                  <BuzzButton
                    title="确认创建"
                    disabled={busy || !communityName.trim()}
                    onPress={() =>
                      void perform(async () => {
                        if (!authToken || !serverUrl) return;
                        const org = await mobileCreateOrganization(
                          serverUrl,
                          authToken,
                          communityName.trim(),
                        );
                        await switchOrganization(org.id);
                        await reloadAccount();
                        setCommunityName('');
                        setCreateOpen(false);
                      }, '创建失败')
                    }
                  />
                </View>
              )}
              <CommunityMembers />
              <Row
                label="CLI 设备授权"
                onPress={() => router.push('/device')}
              />
            </Group>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { minHeight: 64, paddingHorizontal: 16, justifyContent: 'center' },
  content: { paddingHorizontal: 20, paddingBottom: 28, gap: 12 },
  identity: { alignItems: 'center', gap: 8, paddingVertical: 16 },
  center: { textAlign: 'center' },
  group: { borderRadius: 18, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  groupTitle: { paddingTop: 14, paddingHorizontal: 16 },
  row: {
    minHeight: 52,
    paddingHorizontal: 16,
    paddingVertical: 13,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  form: { paddingHorizontal: 14, paddingBottom: 12, gap: 8 },
  formActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  modes: { padding: 8, flexDirection: 'row', gap: 6 },
  mode: {
    padding: 8,
    minHeight: 42,
    alignItems: 'center',
    justifyContent: 'center',
    flex: 1,
    borderRadius: 12,
  },
  swatches: {
    paddingHorizontal: 8,
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-around',
    paddingBottom: 6,
  },
  swatchTarget: {
    minWidth: 36,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
  },
  swatch: { width: 28, height: 28, borderRadius: 14, borderWidth: 2 },
});
