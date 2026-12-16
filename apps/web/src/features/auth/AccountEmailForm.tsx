import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { authClient } from './auth-client';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen } from './OnboardingScreen';

export function accountCallback(action: 'verify' | 'reset') {
  const url = new URL(window.location.href);
  url.searchParams.delete('error');
  url.searchParams.delete('token');
  url.searchParams.set('account-email', action);
  return url.href;
}

type Props = {
  action: 'verify' | 'reset';
  initialEmail?: string;
  token?: string;
  notice?: string;
  hideHeading?: boolean;
  onBack: () => void;
};

export function AccountEmailForm({
  action,
  initialEmail = '',
  token,
  notice,
  hideHeading = false,
  onBack,
}: Props) {
  const { t } = useTranslation(['auth', 'common']);
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [status, setStatus] = useState(notice);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [needsLink, setNeedsLink] = useState(!token);
  const [completed, setCompleted] = useState(false);
  const verify = action === 'verify';

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (!needsLink) {
        const response = await authClient.resetPassword({ token, newPassword: password });
        if (response.error) {
          if (response.error.code === 'INVALID_TOKEN') {
            setNeedsLink(true);
            setStatus(t('auth:accountEmail.linkExpiredReset', 'This link has expired. Please request a new reset email.'));
            return;
          }
          throw new Error(response.error.message || t('auth:accountEmail.updatePasswordFailed', 'Failed to update password'));
        }
        setPassword('');
        setCompleted(true);
        setStatus(t('auth:accountEmail.passwordUpdated', 'Password updated. You can now sign in with your new password.'));
        return;
      }
      const address = email.trim();
      const response = verify
        ? await authClient.sendVerificationEmail({ email: address, callbackURL: accountCallback('verify') })
        : await authClient.requestPasswordReset({ email: address, redirectTo: accountCallback('reset') });
      if (response.error) throw new Error(response.error.message || t('auth:accountEmail.sendFailed', 'Failed to send email, please try again'));
      setStatus(
        verify
          ? t('auth:accountEmail.checkVerificationInbox', 'Please check your inbox for the verification link.')
          : t('auth:accountEmail.resetEmailSent', 'If this email is registered, you will receive a password reset email.'),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('auth:accountEmail.requestFailed', 'Request failed, please try again'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={styles.form} onSubmit={submit}>
      {!hideHeading && (
        <h2 className={styles.subHeading}>
          {verify
            ? t('auth:accountEmail.verifyTitle', 'Verify your email')
            : t('auth:accountEmail.resetTitle', 'Reset your password')}
        </h2>
      )}
      {status && (
        <p role="status" className={styles.statusText}>
          {status}
        </p>
      )}
      {!completed && <>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>
            {needsLink ? t('auth:emailLabel') : t('auth:accountEmail.newPasswordLabel', 'New password')}
          </span>
          {needsLink
            ? <Input type="email" autoComplete="email" required value={email} onChange={e => setEmail(e.target.value)} />
            : <Input type="password" autoComplete="new-password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} />}
        </label>
        {error && <p role="alert" className={styles.errorText}>{error}</p>}
        <Button data-account-submit="" type="submit" variant="primary" loading={busy}>
          {busy
            ? t('auth:submitting', 'Submitting...')
            : !needsLink
              ? t('auth:accountEmail.saveNewPassword', 'Save new password')
              : verify
                ? t('auth:accountEmail.resendVerificationEmail', 'Resend verification email')
                : t('auth:accountEmail.sendResetEmail', 'Send reset email')}
        </Button>
      </>}
      <Button data-account-back="" variant="outline" onClick={onBack}>
        {t('auth:accountEmail.backToSignIn', 'Back to sign in')}
      </Button>
    </form>
  );
}

export function AccountEmailLanding({ action }: { action: 'verify' | 'reset' }) {
  const { t } = useTranslation(['auth', 'common']);
  const query = new URLSearchParams(window.location.search);
  const failed = query.has('error');
  const verified = action === 'verify' && !failed;
  const back = () => {
    const url = new URL(window.location.href);
    for (const key of ['account-email', 'error', 'token']) url.searchParams.delete(key);
    window.location.replace(url.href);
  };
  const headingText = verified
    ? t('auth:accountEmail.verifiedTitle', 'Email verified')
    : action === 'verify'
      ? t('auth:accountEmail.verifyTitle', 'Verify your email')
      : t('auth:accountEmail.resetTitle', 'Reset your password');

  return (
    <OnboardingScreen
      screenId="account-email"
      labelledBy="auth-account-email-title"
      intro={
        <h1 id="auth-account-email-title" className="text-heading text-standard">
          {headingText}
        </h1>
      }
    >
      {verified ? (
        <Button data-account-enter="" variant="primary" onClick={back}>
          {t('auth:accountEmail.enterApp', 'Enter BubAI')}
        </Button>
      ) : (
        <AccountEmailForm
          action={action}
          token={query.get('token') || undefined}
          notice={
            failed
              ? t('auth:accountEmail.linkExpired', 'This link has expired. Please request a new email.')
              : undefined
          }
          hideHeading
          onBack={back}
        />
      )}
    </OnboardingScreen>
  );
}
