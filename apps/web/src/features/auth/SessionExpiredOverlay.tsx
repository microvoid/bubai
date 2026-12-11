import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AuthForm } from './AuthForms';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen } from './OnboardingScreen';

export function SessionExpiredOverlay({
  emailAndPasswordEnabled,
  lockedEmail,
  onAuthenticated,
  onSwitchAccount,
}: {
  emailAndPasswordEnabled: boolean;
  lockedEmail: string;
  onAuthenticated: () => void;
  onSwitchAccount: () => void;
}) {
  const { t } = useTranslation(['auth']);

  return createPortal(
    <div
      className={styles.topLayerOverlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-expired-title"
    >
      <OnboardingScreen
        asModal
        screenId="session-expired"
        labelledBy="auth-expired-title"
        intro={
          <>
            <h1 id="auth-expired-title" className="text-heading text-standard">
              {t('auth:sessionExpired.title', 'Session expired')}
            </h1>
            <p className="text-body text-subtle">
              {t(
                'auth:sessionExpired.preserveDraftDescription',
                'To protect your content, please verify your identity again. Your current draft and scroll position are preserved.',
              )}
            </p>
          </>
        }
      >
        <AuthForm
          emailAndPasswordEnabled={emailAndPasswordEnabled}
          lockedEmail={lockedEmail}
          onAuthenticated={onAuthenticated}
          onSwitchAccount={onSwitchAccount}
        />
      </OnboardingScreen>
    </div>,
    document.body,
  );
}
