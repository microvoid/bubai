import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { BorderBeam, DotPattern } from '../../design-system/magic';
import styles from './IdentitySetup.module.css';

export function StudioBrandMark({
  size = 'md',
}: {
  size?: 'sm' | 'md' | 'lg';
}) {
  const sizeClass =
    size === 'sm'
      ? styles.studioMarkSm
      : size === 'lg'
        ? styles.studioMarkLg
        : styles.studioMarkMd;
  return (
    <span className={`${styles.studioMark} ${sizeClass}`} aria-hidden="true">
      b
    </span>
  );
}

/**
 * Crafted Studio Auth Canvas for sign-in, device approval, invite, and workspace setup.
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
  const { t, i18n } = useTranslation(['common']);
  const isZh = (i18n.resolvedLanguage || i18n.language || '').toLowerCase().startsWith('zh');
  const HeaderTag = asModal ? 'div' : 'header';
  const ContentTag = asModal ? 'div' : 'main';

  return (
    <div
      className={`${styles.landing} ${styles.step}`}
      data-auth-screen={screenId}
    >
      <DotPattern size={22} dotRadius={1.05} radialFade topWash />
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
          <StudioBrandMark size="sm" />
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
        <section className={styles.authCard} data-buzz-surface="">
          <BorderBeam durationSec={11} sizePx={1.5} />
          <div className={styles.cardContent}>
            <div className={styles.brand}>{intro}</div>
            <div className={styles.actions}>{children}</div>
          </div>
        </section>
        <p className={styles.studioTrustLine}>
          <span className={styles.studioTrustDot} aria-hidden="true" />
          <span>
            {isZh
              ? '本地优先 · Better Auth · 组织级数据隔离'
              : 'Local-first · Better Auth · End-to-end org isolation'}
          </span>
        </p>
      </ContentTag>
    </div>
  );
}
