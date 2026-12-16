import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import type { AuthUserSummary } from './AuthContext';
import { authClient } from './auth-client';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen, StudioBrandMark } from './OnboardingScreen';

export function InviteLanding({
  inviteId,
  user,
  onAccepted,
  onRejected,
}: {
  inviteId: string;
  user: AuthUserSummary;
  onAccepted: () => Promise<void>;
  onRejected: () => void;
}) {
  const { t } = useTranslation(['auth']);
  const [inviteInfo, setInviteInfo] = useState<{
    id: string;
    organizationName?: string;
    inviterEmail?: string;
    email?: string;
    role?: string;
  } | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInviteError(null);
    authClient.organization
      .getInvitation({ query: { id: inviteId } })
      .then((res) => {
        if (cancelled) return;
        if (res.error || !res.data) {
          setInviteError(
            res.error?.message || t('auth:invite.invalidOrExpired', 'Invitation is invalid or expired.'),
          );
          setInviteInfo(null);
          return;
        }
        setInviteInfo(
          res.data as {
            id: string;
            organizationName?: string;
            inviterEmail?: string;
            email?: string;
            role?: string;
          },
        );
      })
      .catch(() => {
        if (!cancelled) {
          setInviteError(t('auth:invite.loadFailed', 'Unable to load invitation details.'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [inviteId, user.id, t]);

  const handleAccept = async () => {
    setInviteBusy(true);
    setInviteError(null);
    try {
      const res = await authClient.organization.acceptInvitation({ invitationId: inviteId });
      if (res.error) {
        setInviteError(
          res.error.message || t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
        );
        return;
      }
      await onAccepted();
    } catch (err) {
      setInviteError(
        err instanceof Error
          ? err.message
          : t('auth:invite.acceptFailed', 'Failed to accept invitation.'),
      );
    } finally {
      setInviteBusy(false);
    }
  };

  const handleReject = async () => {
    setInviteBusy(true);
    try {
      await authClient.organization.rejectInvitation({ invitationId: inviteId });
      onRejected();
    } finally {
      setInviteBusy(false);
    }
  };

  return (
    <OnboardingScreen
      screenId="invite"
      labelledBy="auth-invite-title"
      intro={
        <>
          <div className={styles.brandHeader}>
            <StudioBrandMark size="md" />
            <h1 id="auth-invite-title" className="text-heading text-standard">
              {t('auth:invite.title', 'Workspace invitation')}
            </h1>
          </div>
          <p className="text-body text-subtle">
            {t('auth:signedInAs', 'Signed in as {email}', { email: user.email })}
          </p>
        </>
      }
    >
      <div className={styles.form}>
        <div className={styles.inviteBox}>
          <StudioBrandMark size="md" />
          <div>
            <div className="text-label text-standard">
              {inviteInfo?.organizationName || t('auth:workspace.defaultName', 'BubAI Workspace')}
            </div>
            <div className="text-caption text-subtle">
              {inviteInfo?.inviterEmail
                ? t('auth:invite.invitedBy', 'Invited by {email}', {
                    email: inviteInfo.inviterEmail,
                  })
                : t('auth:invite.clickToJoin', 'Click accept to join this workspace')}
            </div>
          </div>
        </div>

        {inviteError && (
          <p className={styles.errorText} role="alert" data-auth-error="">
            {inviteError}
          </p>
        )}

        <Button
          variant="primary"
          disabled={inviteBusy}
          data-auth-action="accept-invite"
          onClick={() => void handleAccept()}
        >
          {inviteBusy
            ? t('auth:invite.joining', 'Joining...')
            : t('auth:invite.acceptAndEnter', 'Accept and open workspace')}
        </Button>
        <Button
          variant="outline"
          disabled={inviteBusy}
          data-auth-action="reject-invite"
          onClick={() => void handleReject()}
        >
          {t('auth:invite.decline', 'Not now')}
        </Button>
      </div>
    </OnboardingScreen>
  );
}
