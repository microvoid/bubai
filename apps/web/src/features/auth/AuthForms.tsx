import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { Tabs } from '../../design-system/ui/Tabs';
import { authClient } from './auth-client';
import { AccountEmailForm, accountCallback } from './AccountEmailForm';
import styles from './IdentitySetup.module.css';

const OTP_RESEND_COOLDOWN_MS = 60_000;

export interface AuthFormProps {
  emailAndPasswordEnabled: boolean;
  lockedEmail?: string;
  initialEmail?: string;
  onAuthenticated: () => void;
  onSwitchAccount?: () => void;
  onModeChange?: (mode: 'otp' | 'password') => void;
}

export function AuthForm({
  emailAndPasswordEnabled,
  lockedEmail,
  initialEmail = '',
  onAuthenticated,
  onSwitchAccount,
  onModeChange,
}: AuthFormProps) {
  const { t } = useTranslation(['auth', 'common']);
  const [mode, setModeState] = useState<'otp' | 'password'>('otp');
  const setMode = (next: 'otp' | 'password') => {
    setModeState(next);
    onModeChange?.(next);
  };
  const [passwordSubmode, setPasswordSubmode] = useState<'signin' | 'signup'>('signin');
  const [mailAction, setMailAction] = useState<'verify' | 'reset' | null>(null);
  const [otpStep, setOtpStep] = useState<'email' | 'verify'>('email');
  const [email, setEmail] = useState(lockedEmail || initialEmail);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<'email' | 'password' | 'otp' | 'form' | null>(null);
  const formUid = useId();
  const errorId = `${formUid}-error`;
  const otpHintId = `${formUid}-otp-hint`;

  const setValidationError = (
    message: string | null,
    field: 'email' | 'password' | 'otp' | 'form' | null = null,
  ) => {
    setError(message);
    setErrorField(message ? field : null);
  };

  useEffect(() => {
    if (lockedEmail) setEmail(lockedEmail);
  }, [lockedEmail]);

  useEffect(() => {
    if (resendAvailableAt === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const updateCooldown = () => {
      clearTimeout(timer);
      const remaining = resendAvailableAt - Date.now();
      setCooldown(Math.max(0, Math.ceil(remaining / 1000)));
      if (remaining > 0) {
        const untilNextSecond = remaining % 1000 || 1000;
        timer = setTimeout(updateCooldown, untilNextSecond);
      }
    };
    updateCooldown();
    document.addEventListener('visibilitychange', updateCooldown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', updateCooldown);
    };
  }, [resendAvailableAt]);

  const handleSendOtp = async (e?: FormEvent) => {
    e?.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes('@')) {
      setValidationError(t('auth:errors.invalidEmail', 'Please enter a valid email address'), 'email');
      return;
    }
    setBusy(true);
    setValidationError(null);
    try {
      const res = await authClient.emailOtp.sendVerificationOtp({
        email: trimmed,
        type: 'sign-in',
      });
      if (res.error) {
        setValidationError(res.error.message || t('auth:errors.sendOtpFailedRetry', 'Failed to send verification code, please try again'), 'email');
        return;
      }
      setOtpStep('verify');
      setResendAvailableAt(Date.now() + OTP_RESEND_COOLDOWN_MS);
      setCooldown(OTP_RESEND_COOLDOWN_MS / 1000);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : t('auth:errors.sendOtpFailed', 'Failed to send verification code'), 'email');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    const code = otp.trim();
    if (code.length < 6) {
      setValidationError(t('auth:errors.otpRequired', 'Please enter the 6-digit verification code'), 'otp');
      return;
    }
    setBusy(true);
    setValidationError(null);
    try {
      const res = await authClient.signIn.emailOtp({
        email: email.trim().toLowerCase(),
        otp: code,
      });
      if (res.error) {
        setValidationError(res.error.message || t('auth:errors.otpInvalid', 'Verification code is invalid or expired'), 'otp');
        return;
      }
      onAuthenticated();
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : t('auth:errors.signInFailed', 'Sign in failed'), 'otp');
    } finally {
      setBusy(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setValidationError(t('auth:errors.invalidEmail', 'Please enter a valid email address'), 'email');
      return;
    }
    if (password.length < 8) {
      setValidationError(t('auth:errors.passwordMinLength', 'Password must be at least 8 characters'), 'password');
      return;
    }
    setBusy(true);
    setValidationError(null);
    try {
      if (passwordSubmode === 'signup' && !lockedEmail) {
        const displayName = name.trim() || trimmedEmail.split('@')[0] || 'User';
        const res = await authClient.signUp.email({
          name: displayName,
          email: trimmedEmail,
          password,
          callbackURL: accountCallback('verify'),
        });
        if (res.error) {
          setValidationError(res.error.message || t('auth:errors.signUpFailed', 'Sign up failed'), 'form');
          return;
        }
        if (!res.data?.token) {
          setPassword('');
          setMailAction('verify');
          return;
        }
      } else {
        const res = await authClient.signIn.email({
          email: trimmedEmail,
          password,
        });
        if (res.error) {
          if (res.error.code === 'EMAIL_NOT_VERIFIED') {
            const sent = await authClient.sendVerificationEmail({ email: trimmedEmail, callbackURL: accountCallback('verify') });
            if (sent.error) throw new Error(sent.error.message || t('auth:errors.sendVerificationEmailFailed', 'Failed to send verification email'));
            setPassword('');
            setMailAction('verify');
            return;
          }
          setValidationError(res.error.message || t('auth:errors.invalidCredentials', 'Incorrect email or password'), 'form');
          return;
        }
      }
      onAuthenticated();
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : t('auth:errors.authFailed', 'Authentication failed'), 'form');
    } finally {
      setBusy(false);
    }
  };

  if (mailAction) return <AccountEmailForm action={mailAction} initialEmail={email}
    notice={mailAction === 'verify' ? t('auth:verifyEmailPending') : undefined}
    onBack={() => { setMailAction(null); setPasswordSubmode('signin'); setError(null); }} />;
  if (mode === 'password') {
    return (
      <form className={styles.form} onSubmit={(e) => void handlePasswordSubmit(e)} data-auth-step="password">
        {!lockedEmail && (
          <Tabs
            variant="segmented"
            size="sm"
            label={t('auth:forms.passwordAuthMode', 'Password authentication mode')}
            value={passwordSubmode}
            onValueChange={(next) => {
              setPasswordSubmode(next);
              setError(null);
            }}
            items={[
              {
                value: 'signin',
                label: t('auth:signIn'),
                tabAttributes: { 'data-auth-action': 'switch-to-signin' },
              },
              {
                value: 'signup',
                label: t('auth:signUp'),
                tabAttributes: { 'data-auth-action': 'switch-to-signup' },
              },
            ]}
          />
        )}

        {passwordSubmode === 'signup' && !lockedEmail && (
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('auth:profile.displayNameLabel', 'Display name')}</span>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('auth:forms.displayNamePlaceholder', 'e.g. Alex Chen')}
              autoComplete="name"
              data-auth-input="name"
            />
          </label>
        )}

        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:emailLabel')}</span>
          <Input
            type="email"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (errorField === 'email' || errorField === 'form') setValidationError(null);
            }}
            placeholder={t('auth:emailPlaceholder')}
            autoComplete="email"
            disabled={Boolean(lockedEmail)}
            aria-invalid={error && (errorField === 'email' || errorField === 'form') ? true : undefined}
            aria-describedby={error && (errorField === 'email' || errorField === 'form') ? errorId : undefined}
            data-auth-input="email"
          />
        </label>

        <label className={styles.field}>
          <span className={styles.fieldLabel}>{t('auth:passwordLabel')}</span>
          <Input
            type="password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errorField === 'password' || errorField === 'form') setValidationError(null);
            }}
            placeholder={t('auth:forms.passwordMinPlaceholder', 'At least 8 characters')}
            autoComplete={passwordSubmode === 'signup' ? 'new-password' : 'current-password'}
            aria-invalid={error && (errorField === 'password' || errorField === 'form') ? true : undefined}
            aria-describedby={error && (errorField === 'password' || errorField === 'form') ? errorId : undefined}
            data-auth-input="password"
          />
        </label>

        {passwordSubmode === 'signin' && <button type="button" data-auth-action="forgot-password" className={styles.linkButton} onClick={() => setMailAction('reset')}>{t('auth:forgotPassword')}</button>}
        {error && (
          <p id={errorId} className={styles.errorText} role="alert" data-auth-error="">
            {error}
          </p>
        )}

        <Button
          type="submit"
          variant="primary"
          loading={busy}
          data-auth-action="submit-password"
        >
          {busy
            ? t('auth:submitting', 'Submitting...')
            : passwordSubmode === 'signup' && !lockedEmail
              ? t('auth:forms.signUpAndVerify', 'Sign up & verify email')
              : t('auth:signIn')}
        </Button>

        <div className={styles.rowActions}>
          <button
            type="button"
            className={styles.linkButton}
            data-auth-action="toggle-otp-mode"
            onClick={() => {
              setMode('otp');
              setError(null);
            }}
          >
            {t('auth:forms.useEmailCodeInstead', 'Sign in with email code instead')}
          </button>
          {onSwitchAccount && (
            <button
              type="button"
              className={styles.linkButton}
              data-auth-action="switch-account"
              onClick={onSwitchAccount}
            >
              {t('auth:forms.switchAccount', 'Switch account')}
            </button>
          )}
        </div>
      </form>
    );
  }

  if (otpStep === 'verify') {
    return (
      <form className={styles.form} onSubmit={(e) => void handleVerifyOtp(e)} data-auth-step="otp-verify">
        {!lockedEmail && (
          <div>
            <button
              type="button"
              className={styles.linkButton}
              data-auth-action="back-to-email"
              onClick={() => {
                setOtpStep('email');
                setOtp('');
                setError(null);
              }}
            >
              {t('auth:forms.backToEditEmail', '← Change email')}
            </button>
          </div>
        )}

        <label className={styles.field}>
          <span className={styles.fieldLabel}>
            {t('auth:forms.otpSentLabel', '6-digit code (sent to {email})', { email: email.trim() })}
          </span>
          <Input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={otp}
            onChange={(e) => {
              setOtp(e.target.value.replace(/\D/g, '').slice(0, 6));
              if (error) setValidationError(null);
            }}
            placeholder="000000"
            style={{
              fontFamily: 'var(--font-mono, monospace)',
              fontVariantNumeric: 'tabular-nums',
              fontSize: '1.3rem',
              fontWeight: 600,
              letterSpacing: '0.4em',
              paddingLeft: '0.4em',
              textAlign: 'center',
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${otpHintId} ${errorId}` : otpHintId}
            autoFocus
            data-auth-input="otp"
          />
          <span id={otpHintId} className={styles.fieldHint}>{t('auth:forms.otpValidHint', 'Code is valid for 5 minutes.')}</span>
        </label>

        {error && (
          <p id={errorId} className={styles.errorText} role="alert" data-auth-error="">
            {error}
          </p>
        )}

        <Button
          type="submit"
          variant="primary"
          loading={busy}
          disabled={otp.trim().length < 6}
          data-auth-action="verify-otp"
        >
          {busy ? t('auth:forms.verifying', 'Verifying...') : t('auth:forms.verifyAndSignIn', 'Verify & sign in')}
        </Button>

        <div className={styles.rowActions}>
          <button
            type="button"
            className={`${styles.linkButton} ${styles.tabular}`}
            disabled={cooldown > 0 || busy}
            data-auth-action="resend-otp"
            onClick={() => void handleSendOtp()}
          >
            {cooldown > 0
              ? t('auth:resendIn', { seconds: cooldown })
              : t('auth:resendCode')}
          </button>
          {onSwitchAccount && (
            <button
              type="button"
              className={styles.linkButton}
              data-auth-action="switch-account"
              onClick={onSwitchAccount}
            >
              {t('auth:forms.switchAccount', 'Switch account')}
            </button>
          )}
        </div>
      </form>
    );
  }

  return (
    <form className={styles.form} onSubmit={(e) => void handleSendOtp(e)} data-auth-step="otp-email">
      <label className={styles.field}>
        <span className={styles.fieldLabel}>{t('auth:emailLabel')}</span>
        <Input
          type="email"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            if (error) setValidationError(null);
          }}
          placeholder={t('auth:emailPlaceholder')}
          autoComplete="email"
          disabled={Boolean(lockedEmail)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          autoFocus={!lockedEmail}
          data-auth-input="email"
        />
      </label>

      {error && (
        <p id={errorId} className={styles.errorText} role="alert" data-auth-error="">
          {error}
        </p>
      )}

      <Button
        type="submit"
        variant="primary"
        loading={busy}
        data-auth-action="send-otp"
      >
        {busy
          ? t('auth:forms.sending', 'Sending...')
          : lockedEmail
            ? t('auth:forms.sendCodeToReauth', 'Send code to sign in again')
            : t('auth:sendCode')}
      </Button>

      {emailAndPasswordEnabled && (
        <>
          <div className={styles.divider}>{t('auth:forms.orDivider', 'or')}</div>
          <Button
            type="button"
            variant="outline"
            data-auth-action="toggle-password-mode"
            onClick={() => {
              setMode('password');
              setError(null);
            }}
          >
            {t('auth:forms.usePasswordAuth', 'Sign in / sign up with email & password')}
          </Button>
        </>
      )}

      {onSwitchAccount && (
        <div className={styles.rowActions}>
          <button
            type="button"
            className={styles.linkButton}
            data-auth-action="switch-account"
            onClick={onSwitchAccount}
          >
            {t('auth:forms.switchAccount', 'Switch account')}
          </button>
        </div>
      )}
    </form>
  );
}
