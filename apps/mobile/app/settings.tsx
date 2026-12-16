import {
  buzzAccentChoices,
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import {
  BuzzBottomSheet,
  useSheetScrollOffset,
} from '@/components/BuzzBottomSheet';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useCopyFeedback, useToast } from '@/components/CopyFeedback';
import { OwnProfileStatus } from '@/components/ProfileStatus';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  SecondarySegmentedBar,
  SecondarySheetHeader,
  useSecondaryTokens,
  type SecondarySegmentOption,
} from '@/components/SecondarySurface';
import {
  mobileCreateOrganization,
  mobileUpdateOwnProfile,
} from '@/services/auth';
import {
  useLocale,
  LOCALE_META,
  SUPPORTED_LOCALES,
  type LocalePreference,
} from '@/i18n';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiParticipant,
  useBubaiWsState,
} from '@/store/BubaiProvider';
import { type ThemePreference, useBuzzTheme } from '@/theme/ThemeProvider';
import { useTranslation } from 'react-i18next';

const WS_STATE_TONE = {
  connecting: 'warning',
  open: 'success',
  reconnecting: 'warning',
  closed: 'danger',
} as const;

type AccentChoice = (typeof buzzAccentChoices)[number];
type AccentId = AccentChoice['id'];

const AccentSwatch = memo(function AccentSwatch({
  choice,
  mode,
  selected,
  ringColor,
  onSelect,
}: {
  choice: AccentChoice;
  mode: 'light' | 'dark';
  selected: boolean;
  ringColor: string;
  onSelect: (id: AccentId) => void;
}) {
  const handlePress = useCallback(() => {
    if (!selected) {
      void Haptics.selectionAsync().catch(() => {});
    }
    onSelect(choice.id);
  }, [choice.id, onSelect, selected]);

  const dynamicStyles = useMemo(
    () => ({
      ring: {
        borderColor: selected ? ringColor : 'transparent',
      },
      dot: {
        backgroundColor: mode === 'dark' ? choice.dark : choice.light,
      },
    }),
    [choice.dark, choice.light, mode, ringColor, selected],
  );

  const accessibilityState = useMemo(() => ({ selected }), [selected]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={choice.name}
      accessibilityState={accessibilityState}
      onPress={handlePress}
      style={styles.swatchTarget}
    >
      <View style={[styles.swatchRing, dynamicStyles.ring]}>
        <View style={[styles.swatchDot, dynamicStyles.dot]} />
      </View>
    </Pressable>
  );
});

const OrganizationRow = memo(function OrganizationRow({
  id,
  name,
  active,
  disabled,
  onSelect,
}: {
  id: string;
  name: string;
  active: boolean;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  const tokens = useSecondaryTokens();
  const handlePress = useCallback(() => {
    onSelect(id);
  }, [id, onSelect]);

  return (
    <SecondaryRow
      title={name}
      icon="layers-outline"
      trailingIcon={active ? 'checkmark' : undefined}
      trailingIconColor={active ? tokens.primaryFill : undefined}
      showChevron={false}
      selected={active}
      disabled={disabled}
      onPress={handlePress}
    />
  );
});

const DisplayNameSheet = memo(function DisplayNameSheet({
  initialName,
  busy,
  onClose,
  onSave,
}: {
  initialName: string;
  busy: boolean;
  onClose: () => void;
  onSave: (nextName: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [draft, setDraft] = useState(initialName);
  const [focused, setFocused] = useState(false);

  const trimmed = draft.trim();
  const canSave = !busy && trimmed.length > 0;

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handleSubmit = useCallback(() => {
    if (!canSave) return;
    onSave(trimmed);
  }, [canSave, onSave, trimmed]);

  const dynamicStyles = useMemo(
    () => ({
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
    }),
    [focused, tokens.cardBorder, tokens.inkPrimary, tokens.inputBg, tokens.primaryFill],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('settings:profile.closeDisplayName', 'Close display name editor')}
      header={
        <SecondarySheetHeader
          title={t('settings:profile.displayName', 'Display name')}
          actionText={t('common:actions.save')}
          actionLabel={t('settings:profile.saveDisplayName', 'Save display name')}
          actionDisabled={!canSave}
          onAction={handleSubmit}
        />
      }
    >
      <View style={styles.sheetBody}>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onSubmitEditing={handleSubmit}
          returnKeyType="done"
          autoFocus
          editable={!busy}
          placeholder={t('settings:profile.displayName', 'Display name')}
          placeholderTextColor={tokens.inkSecondary}
          accessibilityLabel={t('settings:profile.newDisplayName', 'New display name')}
          style={[buzzTypography.body, styles.sheetInput, dynamicStyles.input]}
        />
      </View>
    </BuzzBottomSheet>
  );
});

const CreateCommunitySheet = memo(function CreateCommunitySheet({
  busy,
  onClose,
  onCreate,
}: {
  busy: boolean;
  onClose: () => void;
  onCreate: (name: string) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const [communityName, setCommunityName] = useState('');
  const [focused, setFocused] = useState(false);

  const trimmed = communityName.trim();
  const canCreate = !busy && trimmed.length > 0;

  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handleSubmit = useCallback(() => {
    if (!canCreate) return;
    void onCreate(trimmed).then((ok) => {
      if (ok) setCommunityName('');
    });
  }, [canCreate, onCreate, trimmed]);

  const dynamicStyles = useMemo(
    () => ({
      input: {
        color: tokens.inkPrimary,
        backgroundColor: tokens.inputBg,
        borderColor: focused ? tokens.primaryFill : tokens.cardBorder,
        borderWidth: focused ? 1.5 : StyleSheet.hairlineWidth,
      },
      submitBtn: {
        backgroundColor: tokens.primaryFill,
      },
      submitText: {
        color: tokens.primaryInk,
      },
    }),
    [
      focused,
      tokens.cardBorder,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.primaryInk,
    ],
  );

  const submitPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.sheetPrimaryBtn,
      dynamicStyles.submitBtn,
      !canCreate && styles.disabled,
      pressed && canCreate && styles.pressedFade,
    ],
    [canCreate, dynamicStyles.submitBtn],
  );

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      keyboardAvoiding
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('settings:workspace.closeCreate', 'Close create workspace')}
      header={
        <SecondarySheetHeader title={t('auth:workspace.createTitle')} onClose={onClose} />
      }
    >
      <View style={styles.sheetBody}>
        <TextInput
          value={communityName}
          onChangeText={setCommunityName}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onSubmitEditing={handleSubmit}
          returnKeyType="done"
          autoFocus
          editable={!busy}
          placeholder={t('auth:workspace.nameLabel')}
          placeholderTextColor={tokens.inkSecondary}
          accessibilityLabel={t('auth:workspace.nameLabel')}
          style={[buzzTypography.body, styles.sheetInput, dynamicStyles.input]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('common:actions.create')}
          accessibilityState={{ disabled: !canCreate, busy }}
          disabled={!canCreate}
          onPress={handleSubmit}
          style={submitPressableStyle}
        >
          <Text style={[buzzTypography.label, dynamicStyles.submitText]}>
            {busy ? t('settings:workspace.creating', 'Creating...') : t('common:actions.create')}
          </Text>
        </Pressable>
      </View>
    </BuzzBottomSheet>
  );
});

const LanguageSheet = memo(function LanguageSheet({
  preference,
  systemLocale,
  onClose,
  onSelect,
}: {
  preference: LocalePreference;
  systemLocale: keyof typeof LOCALE_META;
  onClose: () => void;
  onSelect: (pref: LocalePreference) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();
  const systemAutonym = LOCALE_META[systemLocale].autonym;

  return (
    <BuzzBottomSheet
      visible
      onClose={onClose}
      surfaceColor={tokens.sheetBg}
      backdropLabel={t('settings:language.closePicker', 'Close language selector')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      header={
        <SecondarySheetHeader
          title={t('settings:language.title')}
          onClose={onClose}
        />
      }
    >
      <ScrollView
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        style={styles.languageList}
        contentContainerStyle={styles.languageListContent}
        showsVerticalScrollIndicator={false}
      >
        <SecondaryRow
          testID="language-option-system"
          title={t('settings:language.followSystem')}
          subtitle={systemAutonym}
          trailingIcon={preference === 'system' ? 'checkmark' : undefined}
          trailingIconColor={preference === 'system' ? tokens.primaryFill : undefined}
          showChevron={false}
          selected={preference === 'system'}
          onPress={() => onSelect('system')}
        />
        {SUPPORTED_LOCALES.map((code) => {
          const meta = LOCALE_META[code];
          const selected = preference === code;
          return (
            <SecondaryRow
              key={code}
              testID={`language-option-${code}`}
              title={meta.autonym}
              subtitle={meta.englishName !== meta.autonym ? meta.englishName : undefined}
              trailingIcon={selected ? 'checkmark' : undefined}
              trailingIconColor={selected ? tokens.primaryFill : undefined}
              showChevron={false}
              selected={selected}
              onPress={() => onSelect(code)}
            />
          );
        })}
      </ScrollView>
    </BuzzBottomSheet>
  );
});

const SettingsScreen = memo(function SettingsScreen() {
  const { t } = useTranslation();
  const { preference: localePreference, systemLocale } = useLocale();
  const router = useRouter();
  const close = useCloseProfileScreen();
  const { section } = useLocalSearchParams<{ section?: string }>();
  const scrollRef = useRef<ScrollView>(null);
  const tokens = useSecondaryTokens();
  const { mode, preference, accentId, setPreference, setAccentId } = useBuzzTheme();
  const {
    serverUrl,
    currentUserId,
    authUser,
    authToken,
    authRequired,
    organizations,
    activeOrgId,
  } = useBubaiAuth();
  const wsState = useBubaiWsState();
  const ownParticipant = useBubaiParticipant(currentUserId);
  const {
    client,
    reloadAccount,
    switchOrganization,
    signOut,
    notificationRegistration,
    setNotificationsEnabled,
    setLocalePreference,
  } = useBubaiActions();

  const [editingName, setEditingName] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [languageOpen, setLanguageOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const copy = useCopyFeedback();
  const toast = useToast();

  const appearanceOptions = useMemo<readonly SecondarySegmentOption<ThemePreference>[]>(
    () => [
      { id: 'system', label: t('settings:appearance.system') },
      { id: 'light', label: t('settings:appearance.light') },
      { id: 'dark', label: t('settings:appearance.dark') },
    ],
    [t],
  );

  const languageValue = useMemo(() => {
    if (localePreference === 'system') {
      return t('settings:language.followSystemDetected', {
        language: LOCALE_META[systemLocale].autonym,
      });
    }
    return LOCALE_META[localePreference].autonym;
  }, [localePreference, systemLocale, t]);

  const push = useQuery({
    queryKey: ['device-push-enabled', serverUrl, currentUserId],
    queryFn: notificationRegistration,
    enabled: Boolean(authToken),
  });

  const person = ownParticipant?.role === 'human' ? ownParticipant : undefined;
  const name = authUser?.name || person?.name || t('settings:profile.defaultName', 'My profile');
  const avatarUrl = authUser?.image || person?.avatarUrl;
  const online = wsState === 'open';
  const shortUserId = useMemo(() => {
    if (!currentUserId) return '';
    if (currentUserId.length <= 16) return currentUserId;
    return `${currentUserId.slice(0, 8)}…${currentUserId.slice(-4)}`;
  }, [currentUserId]);

  const perform = useCallback(
    async (action: () => Promise<unknown>, errorTitle: string): Promise<boolean> => {
      if (busy) return false;
      setBusy(true);
      try {
        await action();
        return true;
      } catch (err) {
        toast(`${errorTitle}: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, toast],
  );

  const saveProfile = useCallback(
    async (fields: { name?: string; image?: string }) => {
      if (!serverUrl || !authToken) throw new Error(t('server:errors.AUTH_SIGN_IN_REQUIRED'));
      await mobileUpdateOwnProfile(serverUrl, authToken, fields);
      await reloadAccount();
    },
    [authToken, reloadAccount, serverUrl, t],
  );

  const handleChoosePhoto = useCallback(() => {
    if (!authUser) return;
    void perform(async () => {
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
    }, t('settings:profile.avatarFailed', 'Failed to update avatar'));
  }, [authUser, client, perform, saveProfile, serverUrl, t]);

  const handleOpenNameSheet = useCallback(() => setEditingName(true), []);
  const handleCloseNameSheet = useCallback(() => setEditingName(false), []);

  const handleSaveDisplayName = useCallback(
    (nextName: string) => {
      void perform(async () => {
        await saveProfile({ name: nextName });
        setEditingName(false);
      }, t('common:feedback.saveFailed'));
    },
    [perform, saveProfile, t],
  );

  const handleCopyId = useCallback(() => {
    copy(currentUserId, t('settings:profile.idCopied', 'Account ID copied'));
  }, [copy, currentUserId, t]);

  const handleSwitchOrganization = useCallback(
    (orgId: string) => {
      void perform(() => switchOrganization(orgId), t('settings:workspace.switchFailed', 'Failed to switch workspace'));
    },
    [perform, switchOrganization, t],
  );

  const handleOpenCreateSheet = useCallback(() => setCreateOpen(true), []);
  const handleCloseCreateSheet = useCallback(() => setCreateOpen(false), []);
  const handleOpenLanguageSheet = useCallback(() => setLanguageOpen(true), []);
  const handleCloseLanguageSheet = useCallback(() => setLanguageOpen(false), []);

  const handleSelectLanguage = useCallback(
    (pref: LocalePreference) => {
      setLanguageOpen(false);
      void Haptics.selectionAsync().catch(() => {});
      void setLocalePreference(pref).then(() => {
        toast(t('settings:language.updated'));
      });
    },
    [setLocalePreference, t, toast],
  );

  const handleCreateCommunity = useCallback(
    async (trimmedName: string) => {
      return perform(async () => {
        if (!authToken || !serverUrl) return;
        const org = await mobileCreateOrganization(serverUrl, authToken, trimmedName);
        await switchOrganization(org.id);
        await reloadAccount();
        setCreateOpen(false);
      }, t('settings:workspace.createFailed', 'Failed to create workspace'));
    },
    [authToken, perform, reloadAccount, serverUrl, switchOrganization, t],
  );

  const handleOpenMembers = useCallback(() => {
    router.push('/(tabs)/members');
  }, [router]);

  const handleOpenDevice = useCallback(() => {
    router.push('/device');
  }, [router]);

  const handleTogglePush = useCallback(
    (enabled: boolean) => {
      void perform(async () => {
        await setNotificationsEnabled(enabled);
        await push.refetch();
      }, t('settings:notifications.updateFailed', 'Failed to update notifications'));
    },
    [perform, push, setNotificationsEnabled, t],
  );

  const handleAppearanceLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (section === 'appearance') {
        scrollRef.current?.scrollTo({
          y: event.nativeEvent.layout.y,
          animated: false,
        });
      }
    },
    [section],
  );

  const handleSignOut = useCallback(() => {
    void perform(async () => {
      await signOut();
      // On strict servers, losing the session already removes the protected native stack.
      if (!authRequired) router.replace('/connect');
    }, t('settings:account.signOutFailed', 'Failed to sign out'));
  }, [authRequired, perform, router, signOut, t]);

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
      cameraBadge: {
        backgroundColor: tokens.primaryFill,
        borderColor: tokens.cardBg,
      },
      onlineDot: {
        backgroundColor: online ? tokens.statusOnline : tokens.inkSecondary,
      },
    }),
    [
      online,
      tokens.cardBg,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.pageBg,
      tokens.primaryFill,
      tokens.statusOnline,
    ],
  );

  const avatarPressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.avatarWrap,
      pressed && Boolean(authUser) && !busy && styles.pressedFade,
    ],
    [authUser, busy],
  );

  const wsLabel =
    wsState === 'open'
      ? t('common:status.connected')
      : wsState === 'connecting'
        ? t('common:status.connecting')
        : wsState === 'reconnecting'
          ? t('settings:connection.reconnecting', 'Reconnecting...')
          : t('common:status.disconnected');
  const wsTone = WS_STATE_TONE[wsState];

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="close"
        title={t('settings:title')}
        leftTestID="workspace-back"
        onLeftPress={close}
      />

      <ScrollView
        ref={scrollRef}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.content}
      >
        <SecondarySection>
          <View style={styles.identityRow}>
            <Pressable
              accessibilityRole={authUser ? 'button' : undefined}
              accessibilityLabel={authUser ? t('settings:profile.editAvatar', 'Edit avatar') : undefined}
              accessibilityState={authUser ? { disabled: !authUser || busy } : undefined}
              disabled={!authUser || busy}
              onPress={handleChoosePhoto}
              style={avatarPressableStyle}
            >
              <BuzzAvatar
                name={name}
                uri={avatarUrl}
                size={52}
                backgroundColor={tokens.rowPressedBg}
              />
              {Boolean(authUser) && (
                <View style={[styles.cameraBadge, dynamicStyles.cameraBadge]}>
                  <Ionicons name="camera" size={10} color={tokens.primaryInk} />
                </View>
              )}
            </Pressable>

            <View style={styles.identityMeta}>
              <View style={styles.identityNameRow}>
                <Text
                  accessibilityRole="header"
                  numberOfLines={1}
                  style={[styles.identityName, dynamicStyles.inkPrimary]}
                >
                  {name}
                </Text>
                <View
                  accessible
                  accessibilityLabel={online ? t('common:status.online') : t('common:status.offline')}
                  style={[
                    styles.onlineDot,
                    dynamicStyles.onlineDot,
                    !online && styles.offlineDot,
                  ]}
                />
              </View>
              {Boolean(authUser?.email) && (
                <Text
                  numberOfLines={1}
                  style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}
                >
                  {authUser?.email}
                </Text>
              )}
            </View>
          </View>

          {Boolean(authToken && client) && (
            <OwnProfileStatus
              key={currentUserId}
              participantStatus={person?.customStatus}
            />
          )}
        </SecondarySection>

        {Boolean(authUser || currentUserId) && (
          <SecondarySection title={t('settings:tabs.account')}>
            {Boolean(authUser) && (
              <SecondaryRow
                testID="profile-display-name"
                title={t('settings:profile.displayName', 'Display name')}
                value={name}
                disabled={busy}
                onPress={handleOpenNameSheet}
              />
            )}
            {Boolean(currentUserId) && (
              <SecondaryRow
                testID="profile-copy-id"
                title={t('settings:profile.copyId', 'Copy account ID')}
                value={shortUserId}
                valueTabular
                trailingIcon="copy-outline"
                showChevron={false}
                onPress={handleCopyId}
              />
            )}
          </SecondarySection>
        )}

        {Boolean(authUser) && (
          <SecondarySection title={t('settings:tabs.workspace')}>
            {organizations.map((org) => (
              <OrganizationRow
                key={org.id}
                id={org.id}
                name={org.name}
                active={activeOrgId === org.id}
                disabled={busy}
                onSelect={handleSwitchOrganization}
              />
            ))}
            <SecondaryRow
              title={t('auth:workspace.createTitle')}
              icon="add-circle-outline"
              disabled={busy}
              onPress={handleOpenCreateSheet}
            />
            <SecondaryRow
              testID="community-members-toggle"
              title={t('settings:workspace.membersAndInvites', 'Members & invites')}
              icon="people-outline"
              onPress={handleOpenMembers}
            />
            <SecondaryRow
              title={t('settings:workspace.cliDeviceAuth', 'CLI device authorization')}
              icon="terminal-outline"
              onPress={handleOpenDevice}
            />
          </SecondarySection>
        )}

        <View onLayout={handleAppearanceLayout}>
          <SecondarySection title={t('settings:tabs.general')}>
            <SecondaryRow
              testID="settings-language-row"
              title={t('settings:language.title')}
              icon="language-outline"
              value={languageValue}
              onPress={handleOpenLanguageSheet}
            />
            {Boolean(authToken) && (
              <SecondaryRow
                title={t('settings:notifications.pushEnabled')}
                icon="notifications-outline"
                showChevron={false}
                trailing={
                  <Switch
                    accessibilityLabel={t('settings:notifications.pushEnabled')}
                    value={push.data === true}
                    disabled={busy || push.isLoading}
                    onValueChange={handleTogglePush}
                  />
                }
              />
            )}
            <View style={styles.appearanceBlock}>
              <Text style={[styles.appearanceTitle, dynamicStyles.inkPrimary]}>
                {t('settings:appearance.title')}
              </Text>
              <SecondarySegmentedBar
                variant="segmented"
                options={appearanceOptions}
                value={preference}
                onChange={setPreference}
              />
              <View style={styles.swatches}>
                {buzzAccentChoices.map((choice) => (
                  <AccentSwatch
                    key={choice.id}
                    choice={choice}
                    mode={mode}
                    selected={accentId === choice.id}
                    ringColor={tokens.inkPrimary}
                    onSelect={setAccentId}
                  />
                ))}
              </View>
            </View>
          </SecondarySection>
        </View>

        <SecondarySection title={t('settings:connection.title', 'Connection')}>
          <SecondaryRow
            title={t('settings:connection.server', 'BubAI server')}
            subtitle={serverUrl || t('settings:connection.notConfigured', 'Not configured')}
            showChevron={false}
            trailing={<BuzzBadge label={wsLabel} tone={wsTone} />}
          />
        </SecondarySection>

        {Boolean(authUser) && (
          <SecondarySection style={styles.dangerSection}>
            <SecondaryRow
              title={t('auth:signOut')}
              icon="log-out-outline"
              destructive
              showChevron={false}
              disabled={busy}
              onPress={handleSignOut}
            />
          </SecondarySection>
        )}
      </ScrollView>

      {editingName && (
        <DisplayNameSheet
          initialName={name}
          busy={busy}
          onClose={handleCloseNameSheet}
          onSave={handleSaveDisplayName}
        />
      )}

      {createOpen && (
        <CreateCommunitySheet
          busy={busy}
          onClose={handleCloseCreateSheet}
          onCreate={handleCreateCommunity}
        />
      )}

      {languageOpen && (
        <LanguageSheet
          preference={localePreference}
          systemLocale={systemLocale}
          onClose={handleCloseLanguageSheet}
          onSelect={handleSelectLanguage}
        />
      )}
    </SafeAreaView>
  );
});

export default SettingsScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xxs,
    paddingBottom: buzzGrid.lg,
    gap: buzzGrid.xs,
  },
  identityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 14,
    gap: 14,
  },
  avatarWrap: {
    width: 52,
    height: 52,
    position: 'relative',
  },
  cameraBadge: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  identityMeta: {
    flex: 1,
    gap: 2,
  },
  identityNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  identityName: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    flexShrink: 1,
  },
  onlineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  offlineDot: {
    opacity: 0.45,
  },
  appearanceBlock: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.twelve,
    paddingBottom: buzzGrid.xxs,
    gap: 6,
  },
  appearanceTitle: {
    fontSize: buzzTypography.body.fontSize,
    lineHeight: buzzTypography.body.lineHeight,
    fontWeight: '500',
  },
  swatches: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingTop: 2,
  },
  swatchTarget: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchRing: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchDot: {
    width: 26,
    height: 26,
    borderRadius: 13,
  },
  dangerSection: {
    marginTop: buzzGrid.xxs,
  },
  sheetBody: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    paddingBottom: buzzGrid.xs,
    gap: buzzGrid.twelve,
  },
  sheetInput: {
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.md,
  },
  sheetPrimaryBtn: {
    minHeight: 48,
    borderRadius: buzzRadii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  languageList: {
    maxHeight: 420,
  },
  languageListContent: {
    paddingBottom: buzzGrid.xs,
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.72,
  },
});
