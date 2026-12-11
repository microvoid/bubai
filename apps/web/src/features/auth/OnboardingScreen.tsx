import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import bubaiLogoUrl from '../../assets/bubai-logo.svg?no-inline';
import { Panel } from '../../design-system/ui/Panel';
import styles from './IdentitySetup.module.css';

/**
 * Branded full-window auth/onboarding surface ported from
 * references/buzz-app/src/features/identity/OnboardingScreen.tsx.
 */
export function OnboardingScreen({
  screenId,
  labelledBy,
  headerActions,
  intro,
  children,
  asModal = false,
}: {
  screenId: string;
  labelledBy: string;
  headerActions?: ReactNode;
  intro: ReactNode;
  children: ReactNode;
  asModal?: boolean;
}) {
  const { t } = useTranslation(['common']);
  const HeaderTag = asModal ? 'div' : 'header';
  const ContentTag = asModal ? 'div' : 'main';

  return (
    <div
      className={`${styles.landing} ${styles.step}`}
      data-auth-screen={screenId}
    >
      <HeaderTag className={styles.titlebar}>
        {!asModal && (
          <a
            href="#main-content"
            data-skip-link=""
            className={styles.skipLink}
            onClick={() => {
              requestAnimationFrame(() => {
                document.getElementById('main-content')?.focus();
              });
            }}
          >
            {t('common:a11y.skipToMain', 'Skip to main content')}
          </a>
        )}
        <div className={styles.titlebarBrand}>
          <img
            className={styles.cornerMark}
            src={bubaiLogoUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
          />
          <span className={styles.cornerTitle}>BubAI</span>
        </div>
        {headerActions ? (
          <div className={styles.titlebarActions}>{headerActions}</div>
        ) : null}
      </HeaderTag>
      <ContentTag
        className={styles.content}
        id={asModal ? undefined : 'main-content'}
        tabIndex={asModal ? undefined : -1}
        aria-labelledby={labelledBy}
      >
        <Panel as="section" shape="card">
          <div className={styles.cardContent}>
            <div className={styles.brand}>{intro}</div>
            <div className={styles.actions}>{children}</div>
          </div>
        </Panel>
      </ContentTag>
    </div>
  );
}
