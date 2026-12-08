import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import bubaiLogoUrl from '../../assets/bubai-logo.svg?no-inline';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import type { AuthUserSummary } from './AuthContext';
import { authClient } from './auth-client';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen } from './OnboardingScreen';

export function DeviceApproveView({
  user,
  initialUserCode,
  onContinue,
}: {
  user: AuthUserSummary;
  initialUserCode: string;
  onContinue: () => void;
}) {
  const { t } = useTranslation(['auth']);
  const [deviceUserCode, setDeviceUserCode] = useState(initialUserCode);
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [deviceOutcome, setDeviceOutcome] = useState<'approved' | 'denied' | null>(null);

  const submitDeviceDecision = async (decision: 'approve' | 'deny') => {
    const cleanCode = deviceUserCode.trim().replace(/-/g, '').toUpperCase();
    if (!cleanCode) {
      setDeviceError(
        t('auth:deviceApproval.codeRequired', 'Please enter the device code shown in your terminal.'),
      );
      return;
    }
    setDeviceBusy(true);
    setDeviceError(null);
    try {
      const verifyRes = await authClient.device({ query: { user_code: cleanCode } });
      if (verifyRes.error) {
        setDeviceError(
          verifyRes.error.error_description ||
            t('auth:deviceApproval.invalidCode', 'Device code is invalid or expired.'),
        );
        return;
      }
      const res =
        decision === 'approve'
          ? await authClient.device.approve({ userCode: cleanCode })
          : await authClient.device.deny({ userCode: cleanCode });
      if (res.error) {
        setDeviceError(
          res.error.error_description ||
            t(
              'auth:deviceApproval.actionFailedCheckCode',
              'Device authorization failed. Please check if the code is valid or expired.',
            ),
        );
        return;
      }
      setDeviceOutcome(decision === 'approve' ? 'approved' : 'denied');
    } catch (err) {
      setDeviceError(
        err instanceof Error
          ? err.message
          : t('auth:deviceApproval.actionFailed', 'Device authorization failed.'),
      );
    } finally {
      setDeviceBusy(false);
    }
  };

  return (
    <OnboardingScreen
      screenId="device"
      labelledBy="auth-device-title"
      intro={
        <>
          <div className={styles.brandHeader}>
            <img className={styles.brandIcon} src={bubaiLogoUrl} alt="" />
            <h1 id="auth-device-title" className="text-heading text-standard">
              {t('auth:deviceApproval.title', 'Approve sign-in')}
            </h1>
          </div>
          <p className="text-body text-subtle">
            {t('auth:signedInAs', 'Signed in as {email}', { email: user.email })}
          </p>
        </>
      }
    >
      <div className={styles.form}>
        {deviceOutcome ? (
          <>
            <div className={styles.inviteBox} data-device-outcome={deviceOutcome}>
              <div>
                <div className="text-label text-standard">
                  {deviceOutcome === 'approved'
                    ? t('auth:deviceApproval.approvedTitle', 'Device authorized')
                    : t('auth:deviceApproval.deniedTitle', 'Device authorization denied')}
                </div>
                <div className="text-caption text-subtle">
                  {deviceOutcome === 'approved'
                    ? t(
                        'auth:deviceApproval.approvedDescription',
                        'You can return to your terminal to continue using BubAI CLI, or open the workspace.',
                      )
                    : t(
                        'auth:deviceApproval.deniedDescription',
                        'This authorization code has been invalidated and no access was granted to the terminal.',
                      )}
                </div>
              </div>
            </div>
            <Button variant="primary" data-auth-action="device-continue" onClick={onContinue}>
              {t('auth:enterWorkspace', 'Open workspace')}
            </Button>
          </>
        ) : (
          <>
            <label className={styles.fieldLabel}>
              <span className="text-label text-standard">
                {t('auth:deviceApproval.codeLabel', 'Device code')}
              </span>
              <Input
                value={deviceUserCode}
                onChange={(e) => setDeviceUserCode(e.target.value.toUpperCase())}
                placeholder={t('auth:deviceApproval.codePlaceholder', 'e.g. ABCD-1234')}
                disabled={deviceBusy}
                data-device-code-input=""
              />
            </label>

            {deviceError && (
              <p className={styles.errorText} role="alert" data-auth-error="">
                {deviceError}
              </p>
            )}

            <Button
              variant="primary"
              disabled={deviceBusy || !deviceUserCode.trim()}
              data-auth-action="approve-device"
              onClick={() => void submitDeviceDecision('approve')}
            >
              {deviceBusy
                ? t('auth:deviceApproval.processing', 'Processing...')
                : t('auth:deviceApproval.approve', 'Approve device')}
            </Button>
            <Button
              variant="outline"
              disabled={deviceBusy || !deviceUserCode.trim()}
              data-auth-action="deny-device"
              onClick={() => void submitDeviceDecision('deny')}
            >
              {t('auth:deviceApproval.deny', 'Deny')}
            </Button>
          </>
        )}
      </div>
    </OnboardingScreen>
  );
}
