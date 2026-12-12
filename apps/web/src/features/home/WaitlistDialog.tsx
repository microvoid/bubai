import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useLocale } from '../../shared/i18n';
import { useAppearance, type ColorMode } from '../../shared/theme/service';
import { AUTH_SERVER_HTTP, desktopAuthFetch } from '../auth/auth-client';
import { getBubaiDocsUrl } from './home-route';
import styles from './WaitlistDialog.module.css';

export type WaitlistTeamSize = '1' | '2-10' | '11-50' | '50+';
export type WaitlistPlanInterest = 'pro' | 'ultra' | 'enterprise';
export type WaitlistSource = 'home_hero' | 'home_footer' | 'settings_quota';

export interface WaitlistDialogProps {
  open: boolean;
  onClose: () => void;
  source: WaitlistSource;
  colorMode?: ColorMode;
  initialEmail?: string;
  triggerRef?: RefObject<HTMLElement | null>;
}

const TEAM_SIZE_VALUES: readonly WaitlistTeamSize[] = ['1', '2-10', '11-50', '50+'];
const PLAN_VALUES: readonly WaitlistPlanInterest[] = ['pro', 'ultra', 'enterprise'];
const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getTabbableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const seenRadioGroups = new Set<string>();
  const result: HTMLElement[] = [];

  for (const el of candidates) {
    if (el.closest('[aria-hidden="true"], [inert], [hidden]')) continue;
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
      if (seenRadioGroups.has(el.name)) continue;
      const group = candidates.filter(
        (node): node is HTMLInputElement =>
          node instanceof HTMLInputElement && node.type === 'radio' && node.name === el.name,
      );
      const checked = group.find((radio) => radio.checked) ?? group[0];
      if (checked) result.push(checked);
      seenRadioGroups.add(el.name);
      continue;
    }
    result.push(el);
  }

  return result;
}

function CloseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function CheckCircleIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export function WaitlistDialog({
  open,
  onClose,
  source,
  colorMode,
  initialEmail,
  triggerRef,
}: WaitlistDialogProps) {
  const { t: tr } = useTranslation(['common']);
  const { locale } = useLocale();
  const { mode: activeAppearanceMode } = useAppearance();
  const resolvedColorMode = colorMode ?? activeAppearanceMode;
  const selfHostDocsUrl = getBubaiDocsUrl(locale, 'self-host');

  const titleId = useId();
  const subtitleId = useId();
  const emailInputId = useId();
  const noteInputId = useId();
  const teamSizeHeadingId = useId();
  const planHeadingId = useId();

  const [email, setEmail] = useState(initialEmail ?? '');
  const [teamSize, setTeamSize] = useState<WaitlistTeamSize>('2-10');
  const [planInterest, setPlanInterest] = useState<WaitlistPlanInterest>('pro');
  const [note, setNote] = useState('');
  const [website, setWebsite] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{
    email: string;
    alreadyRegistered: boolean;
  } | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const emailInputRef = useRef<HTMLInputElement | null>(null);
  const doneBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownInDialogRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const returnTarget = triggerRef?.current ?? previousFocusRef.current;
        previousFocusRef.current = null;
        if (returnTarget && typeof returnTarget.focus === 'function' && returnTarget.isConnected) {
          returnTarget.focus({ preventScroll: true });
        }
      }
      return;
    }

    wasOpenRef.current = true;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    setEmail((initialEmail ?? '').trim());
    setTeamSize('2-10');
    setPlanInterest('pro');
    setNote('');
    setWebsite('');
    setSubmitting(false);
    setError(null);
    setSubmitted(null);

    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    const shouldLockOverflow = prevOverflow !== 'hidden';
    if (shouldLockOverflow) {
      const scrollbarWidth =
        typeof window !== 'undefined'
          ? Math.max(0, window.innerWidth - document.documentElement.clientWidth)
          : 0;
      document.body.style.overflow = 'hidden';
      if (scrollbarWidth > 0) {
        document.body.style.paddingRight = `${scrollbarWidth}px`;
      }
    }

    requestAnimationFrame(() => {
      if (emailInputRef.current && emailInputRef.current.isConnected) {
        emailInputRef.current.focus({ preventScroll: true });
      } else {
        dialogRef.current?.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab' || !dialogRef.current) return;

      const tabbables = getTabbableElements(dialogRef.current);
      if (tabbables.length === 0) {
        event.preventDefault();
        dialogRef.current.focus({ preventScroll: true });
        return;
      }

      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      const active = document.activeElement;

      if (!dialogRef.current.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && (active === first || active === dialogRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      if (shouldLockOverflow) {
        document.body.style.overflow = prevOverflow;
        document.body.style.paddingRight = prevPaddingRight;
      }
    };
  }, [open, initialEmail, triggerRef]);

  useLayoutEffect(() => {
    if (!open || !submitted) return;
    if (doneBtnRef.current && doneBtnRef.current.isConnected) {
      doneBtnRef.current.focus({ preventScroll: true });
    } else {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [open, submitted]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const teamSizeLabels: Record<WaitlistTeamSize, string> = {
    '1': tr('common:home.waitlistDialog.teamSize1', 'Just me'),
    '2-10': tr('common:home.waitlistDialog.teamSize2To10', '2–10'),
    '11-50': tr('common:home.waitlistDialog.teamSize11To50', '11–50'),
    '50+': tr('common:home.waitlistDialog.teamSize50Plus', '50+'),
  };

  const planSpecs: Record<WaitlistPlanInterest, { label: string; detail: string }> = {
    pro: {
      label: tr('common:home.waitlistDialog.planPro', 'Pro'),
      detail: tr('common:home.waitlistDialog.planProDetail', '15 seats · 10 GiB'),
    },
    ultra: {
      label: tr('common:home.waitlistDialog.planUltra', 'Ultra'),
      detail: tr('common:home.waitlistDialog.planUltraDetail', '50 seats · 100 GiB'),
    },
    enterprise: {
      label: tr('common:home.waitlistDialog.planEnterprise', 'Enterprise'),
      detail: tr('common:home.waitlistDialog.planEnterpriseDetail', 'Custom limits'),
    },
  };

  const closeLabel = tr('common:home.waitlistDialog.close', 'Close');

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;

    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail || !BASIC_EMAIL_RE.test(normalizedEmail)) {
      setError(
        tr('common:home.waitlistDialog.emailInvalid', 'Please enter a valid email address.'),
      );
      emailInputRef.current?.focus();
      return;
    }

    // Keep focus anchored inside the dialog before disabling the submit button
    // so the browser never transiently drops document.activeElement to document.body.
    dialogRef.current?.focus({ preventScroll: true });
    setSubmitting(true);
    setError(null);
    try {
      const trimmedNote = note.trim();
      const payload: Record<string, unknown> = {
        email: normalizedEmail,
        teamSize,
        planInterest,
        source,
      };
      if (trimmedNote) {
        payload.note = trimmedNote;
      }
      if (website) {
        payload.website = website;
      }

      const res = await desktopAuthFetch(`${AUTH_SERVER_HTTP}/api/waitlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        alreadyRegistered?: boolean;
        message?: string;
        error?: string;
      } | null;

      if (!res.ok) {
        if (res.status === 429) {
          setError(
            data?.message ||
              data?.error ||
              tr(
                'common:home.waitlistDialog.rateLimited',
                'Too many requests. Please wait a few minutes and try again.',
              ),
          );
          return;
        }
        setError(
          data?.message ||
            data?.error ||
            tr(
              'common:home.waitlistDialog.submitFailed',
              'Could not submit your request. Please try again.',
            ),
        );
        return;
      }

      dialogRef.current?.focus({ preventScroll: true });
      setSubmitted({
        email: normalizedEmail,
        alreadyRegistered: Boolean(data?.alreadyRegistered),
      });
    } catch {
      setError(
        tr(
          'common:home.waitlistDialog.submitFailed',
          'Could not submit your request. Please try again.',
        ),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className={styles.backdrop}
      data-color-mode={resolvedColorMode}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
        }
      }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          pointerDownInDialogRef.current = false;
        }
      }}
      onClick={(event) => {
        const startedInDialog = pointerDownInDialogRef.current;
        pointerDownInDialogRef.current = false;
        if (event.target === event.currentTarget && !startedInDialog) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitleId}
        data-testid="waitlist-dialog"
        tabIndex={-1}
        onPointerDown={() => {
          pointerDownInDialogRef.current = true;
        }}
      >
        <div className={styles.sheetHandle} aria-hidden="true" />

        <div className={styles.header}>
          <div className={styles.headerCopy}>
            <h2 id={titleId} className={styles.title}>
              {tr('common:home.waitlistDialog.title', 'Join Cloud Team Plan Waitlist')}
            </h2>
            <p id={subtitleId} className={styles.subtitle}>
              {tr(
                'common:home.waitlistDialog.subtitle',
                'Pro (15 seats · 10 GiB) and Ultra (50 seats · 100 GiB) are onboarding teams in waves. Leave your email and we will reach out when your spot opens.',
              )}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            data-testid="waitlist-close-btn"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>

        {submitted ? (
          <div className={styles.successBody} data-testid="waitlist-success">
            <div className={styles.successCard} role="status">
              <div className={styles.successHeader}>
                <CheckCircleIcon />
                <span>
                  {submitted.alreadyRegistered
                    ? tr(
                        'common:home.waitlistDialog.successTitleUpdated',
                        'Waitlist preferences updated',
                      )
                    : tr('common:home.waitlistDialog.successTitleNew', 'You’re on the waitlist')}
                </span>
              </div>
              <p className={styles.successDesc}>
                {submitted.alreadyRegistered
                  ? tr(
                      'common:home.waitlistDialog.successDescUpdated',
                      '{email} is already on the waitlist — we’ve updated your team size and plan preferences.',
                      { email: submitted.email },
                    )
                  : tr(
                      'common:home.waitlistDialog.successDescNew',
                      'We’ve recorded {email} for the Team Plan rollout and will notify you as soon as your invite is ready.',
                      { email: submitted.email },
                    )}
              </p>
            </div>

            <div className={styles.successFooter}>
              <a
                className={styles.selfHostLink}
                href={selfHostDocsUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {tr(
                  'common:home.waitlistDialog.selfHostNudge',
                  'Can’t wait? Self-host BubAI for free →',
                )}
              </a>
              <button
                ref={doneBtnRef}
                type="button"
                className={styles.submitBtn}
                data-testid="waitlist-done-btn"
                onClick={onClose}
              >
                {tr('common:home.waitlistDialog.done', 'Done')}
              </button>
            </div>
          </div>
        ) : (
          <form className={styles.form} noValidate onSubmit={(e) => void handleSubmit(e)}>
            <div className={styles.field}>
              <label htmlFor={emailInputId} className={styles.fieldLabel}>
                {tr('common:home.waitlistDialog.emailLabel', 'Work email')}
              </label>
              <input
                ref={emailInputRef}
                id={emailInputId}
                type="email"
                required
                autoComplete="email"
                className={styles.textInput}
                data-testid="waitlist-email-input"
                placeholder={tr('common:home.waitlistDialog.emailPlaceholder', 'you@company.com')}
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className={styles.group}>
              <h3 id={teamSizeHeadingId} className={styles.groupHeading}>
                {tr('common:home.waitlistDialog.teamSizeHeading', 'Team size')}
              </h3>
              <div
                className={styles.teamSizeGrid}
                role="radiogroup"
                aria-labelledby={teamSizeHeadingId}
              >
                {TEAM_SIZE_VALUES.map((val) => {
                  const checked = teamSize === val;
                  return (
                    <label
                      key={val}
                      className={styles.optionCard}
                      data-testid={`waitlist-team-size-${val}`}
                      data-checked={checked ? 'true' : 'false'}
                    >
                      <input
                        type="radio"
                        className={styles.srRadio}
                        name="bubai-waitlist-team-size"
                        value={val}
                        checked={checked}
                        onChange={() => setTeamSize(val)}
                      />
                      <span className={styles.optionLabel}>{teamSizeLabels[val]}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.group}>
              <h3 id={planHeadingId} className={styles.groupHeading}>
                {tr('common:home.waitlistDialog.planHeading', 'Plan interest')}
              </h3>
              <div className={styles.planGrid} role="radiogroup" aria-labelledby={planHeadingId}>
                {PLAN_VALUES.map((val) => {
                  const checked = planInterest === val;
                  const spec = planSpecs[val];
                  return (
                    <label
                      key={val}
                      className={`${styles.optionCard} ${styles.planOptionCard}`}
                      data-testid={`waitlist-plan-${val}`}
                      data-checked={checked ? 'true' : 'false'}
                    >
                      <input
                        type="radio"
                        className={styles.srRadio}
                        name="bubai-waitlist-plan"
                        value={val}
                        checked={checked}
                        onChange={() => setPlanInterest(val)}
                      />
                      <span className={styles.optionLabel}>{spec.label}</span>
                      <span className={styles.optionDetail}>{spec.detail}</span>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.field}>
              <div className={styles.fieldHead}>
                <label htmlFor={noteInputId} className={styles.fieldLabel}>
                  {tr('common:home.waitlistDialog.noteLabel', 'Notes (optional)')}
                </label>
                <span className={styles.counter}>
                  {tr('common:home.waitlistDialog.noteCounter', '{count} / 200', {
                    count: note.length,
                  })}
                </span>
              </div>
              <textarea
                id={noteInputId}
                className={styles.textarea}
                data-testid="waitlist-note-input"
                maxLength={200}
                rows={3}
                placeholder={tr(
                  'common:home.waitlistDialog.notePlaceholder',
                  'Share your team workflow, local agents, or Feishu bridge needs…',
                )}
                value={note}
                onChange={(e) => setNote(e.target.value.slice(0, 200))}
              />
            </div>

            <div className={styles.honeypot} aria-hidden="true">
              <input
                type="text"
                name="website"
                tabIndex={-1}
                aria-hidden="true"
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>

            {error && (
              <p className={styles.errorBox} role="alert" data-testid="waitlist-error">
                {error}
              </p>
            )}

            <div className={styles.footer}>
              <button
                type="button"
                className={styles.cancelBtn}
                data-testid="waitlist-cancel-btn"
                onClick={onClose}
              >
                {closeLabel}
              </button>
              <button
                type="submit"
                className={styles.submitBtn}
                data-testid="waitlist-submit-btn"
                disabled={submitting}
              >
                {submitting
                  ? tr('common:home.waitlistDialog.submitting', 'Submitting…')
                  : tr('common:home.waitlistDialog.submit', 'Join Waitlist')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
