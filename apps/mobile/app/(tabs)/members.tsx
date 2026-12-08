import { Stack, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CommunityMembers } from '@/components/CommunityMembers';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryEmptyState,
  SecondaryHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { useBubaiAuth } from '@/store/BubaiProvider';

const CommunityRoster = memo(function CommunityRoster() {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const { authToken, activeOrgId } = useBubaiAuth();
  const close = useCloseProfileScreen();
  const router = useRouter();

  const [canManage, setCanManage] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);

  const hasCommunity = Boolean(authToken && activeOrgId);
  const showInviteAction = hasCommunity && canManage;

  const handleOpenInvite = useCallback(() => {
    setInviteOpen(true);
  }, []);

  const handleCloseInvite = useCallback(() => {
    setInviteOpen(false);
  }, []);

  const handleSignIn = useCallback(() => {
    router.push('/connect?resume=1');
  }, [router]);

  const rootStyle = useMemo(
    () => ({ backgroundColor: tokens.pageBg }),
    [tokens.pageBg],
  );

  return (
    <SafeAreaView style={[styles.root, rootStyle]}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="close"
        title={t('settings:members.title', 'Community Members')}
        leftTestID="workspace-back"
        onLeftPress={close}
        actionIcon={showInviteAction ? 'person-add-outline' : undefined}
        actionLabel={
          showInviteAction
            ? t('settings:members.inviteAction', 'Invite members')
            : undefined
        }
        actionTestID={showInviteAction ? 'members-invite-open' : undefined}
        onAction={showInviteAction ? handleOpenInvite : undefined}
      />

      {hasCommunity ? (
        <CommunityMembers
          inviteSheetOpen={inviteOpen}
          onInviteSheetClose={handleCloseInvite}
          onCanManageChange={setCanManage}
        />
      ) : (
        <View style={styles.emptyWrap}>
          <SecondaryEmptyState
            icon="people-outline"
            title={
              authToken
                ? t(
                    'settings:members.selectCommunityTitle',
                    'Select a community first',
                  )
                : t(
                    'settings:members.signInTitle',
                    'Sign in to view community members',
                  )
            }
            description={
              authToken
                ? t(
                    'settings:members.selectCommunityDescription',
                    'Switch to or join a community to manage members and invitations.',
                  )
                : t(
                    'settings:members.signInDescription',
                    'Sign in to view the member list, roles, and pending invitations.',
                  )
            }
            actionLabel={
              !authToken ? t('auth:goToSignIn', 'Go to sign in') : undefined
            }
            onAction={!authToken ? handleSignIn : undefined}
          />
        </View>
      )}
    </SafeAreaView>
  );
});

export default CommunityRoster;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  emptyWrap: {
    flex: 1,
    justifyContent: 'center',
  },
});
