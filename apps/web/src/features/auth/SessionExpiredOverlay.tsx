import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AuthForm } from './AuthForms';
import styles from './IdentitySetup.module.css';
import { OnboardingScreen, StudioBrandMark } from './OnboardingScreen';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getTabbableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.closest('[aria-hidden="true"], [inert], [hidden]'),
  );
}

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
  const overlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const prevOverflow = document.body.style.overflow;
    const shouldLockOverflow = prevOverflow !== 'hidden';
    if (shouldLockOverflow) {
      document.body.style.overflow = 'hidden';
    }

    const focusFirst = () => {
      const container = overlayRef.current;
      if (!container) return;
      const tabbables = getTabbableElements(container);
      if (tabbables.length > 0) {
        tabbables[0]!.focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    };

    const rafId = requestAnimationFrame(focusFirst);

    const handleKeyDown = (event: KeyboardEvent) => {
      const container = overlayRef.current;
      if (!container) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }

      if (event.key !== 'Tab') return;

      const tabbables = getTabbableElements(container);
      if (tabbables.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }

      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;

      if (!container.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && (active === first || active === container)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', handleKeyDown, true);
      if (shouldLockOverflow) {
        document.body.style.overflow = prevOverflow;
      }
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  return createPortal(
    <div
      ref={overlayRef}
      className={styles.topLayerOverlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-expired-title"
      tabIndex={-1}
    >
      <OnboardingScreen
        asModal
        screenId="session-expired"
        labelledBy="auth-expired-title"
        intro={
          <>
            <div className={styles.brandHeader}>
              <StudioBrandMark size="md" />
              <h1 id="auth-expired-title" className="text-heading text-standard">
                {t('auth:sessionExpired.title', 'Session expired')}
              </h1>
            </div>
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
