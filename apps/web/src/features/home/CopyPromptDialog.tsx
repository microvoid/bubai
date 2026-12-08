import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { writeClipboardText } from '../../shared/clipboard';
import { useLocale } from '../../shared/i18n';
import type { ColorMode } from '../../shared/theme/service';
import {
  CLI_PROMPT_PERMISSIONS,
  CLI_PROMPT_TARGETS,
  buildCliSetupPromptPlan,
  type CliPromptPermissionMode,
  type CliPromptTargetId,
} from './home-route';
import styles from './CopyPromptDialog.module.css';

export interface CopyPromptDialogProps {
  open: boolean;
  onClose: () => void;
  colorMode: ColorMode;
  origin?: string;
  triggerRef?: RefObject<HTMLElement | null>;
}

const DEFAULT_PROMPT_AUTO =
  'Connect local coding agent(s) on this machine to BubAI ({serverUrl}) for the current project directory with {permission} permission.\n\n1. Check that Node.js >= 22 and npm are available. If missing, stop and ask me before installing a runtime.\n2. Run the official installer (never use sudo automatically):\n   {installCmd}\n   (If @bubx/cli is already installed, run `{setupCmd}` instead.)\n3. If `bub setup` prints a device-login URL and verification code, show them to me and wait until I confirm sign-in in my browser.\n4. Run `{statusCmd}` to verify the Local Bridge is running and the agent(s) are online. For multi-agent delegation or troubleshooting, read {docsLlmsUrl}.\n\nWhen done, share the workspace link ({workspaceUrl}) and ask what I would like to run first.';

const DEFAULT_PROMPT_SPECIFIC =
  'Connect {cliName} (`{cliBinary}`) on this machine to BubAI ({serverUrl}) for the current project directory with {permission} permission.\n\n1. Check that Node.js >= 22, npm, and `{cliBinary}` are available. If anything is missing, stop and ask me before installing a runtime.\n2. Run the official installer (never use sudo automatically):\n   {installCmd}\n   (If @bubx/cli is already installed, run `{setupCmd}` instead.)\n3. If `bub setup` prints a device-login URL and verification code, show them to me and wait until I confirm sign-in in my browser.\n4. Run `{statusCmd}` to verify the Local Bridge is running and the agent is online. For multi-agent delegation or troubleshooting, read {docsLlmsUrl}.\n\nWhen done, share the workspace link ({workspaceUrl}) and ask what I would like to run first.';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getTabbableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  const seenRadioGroups = new Set<string>();
  const result: HTMLElement[] = [];

  for (const el of candidates) {
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name) {
      if (seenRadioGroups.has(el.name)) continue;
      const group = candidates.filter(
        (node): node is HTMLInputElement =>
          node instanceof HTMLInputElement && node.type === 'radio' && node.name === el.name,
      );
      const checked = group.find((radio) => radio.checked) ?? group[0];
      if (checked) {
        result.push(checked);
      }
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

function CheckMarkIcon() {
  return (
    <svg
      className={styles.optionCheckIcon}
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

export function CopyPromptDialog({
  open,
  onClose,
  colorMode,
  origin,
  triggerRef,
}: CopyPromptDialogProps) {
  const { t: tr } = useTranslation(['common']);
  const { locale } = useLocale();
  const titleId = useId();
  const subtitleId = useId();
  const targetHeadingId = useId();
  const permissionHeadingId = useId();

  const [target, setTarget] = useState<CliPromptTargetId>('auto');
  const [permission, setPermission] = useState<CliPromptPermissionMode>('workspace-write');
  const [copied, setCopied] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownInDialogRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const clearCopyState = () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      clearCopyState();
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

    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    const scrollbarWidth =
      typeof window !== 'undefined'
        ? Math.max(0, window.innerWidth - document.documentElement.clientWidth)
        : 0;

    document.body.style.overflow = 'hidden';
    if (scrollbarWidth > 0) {
      document.body.style.paddingRight = `${scrollbarWidth}px`;
    }

    dialogRef.current?.focus({ preventScroll: true });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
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

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
      document.body.style.paddingRight = prevPaddingRight;
    };
  }, [open, triggerRef]);

  const resolvedOrigin =
    origin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);

  const plan = useMemo(
    () =>
      buildCliSetupPromptPlan({
        origin: resolvedOrigin,
        locale,
        target,
        permission,
      }),
    [resolvedOrigin, locale, target, permission],
  );

  const promptText =
    plan.target.id === 'auto'
      ? tr('common:home.promptDialog.promptAuto', DEFAULT_PROMPT_AUTO, {
          serverUrl: plan.serverUrl,
          permission: plan.permission,
          installCmd: plan.installCmd,
          setupCmd: plan.setupCmd,
          statusCmd: plan.statusCmd,
          docsLlmsUrl: plan.docsLlmsUrl,
          workspaceUrl: plan.workspaceUrl,
        })
      : tr('common:home.promptDialog.promptSpecific', DEFAULT_PROMPT_SPECIFIC, {
          cliName: plan.target.defaultLabel,
          cliBinary: plan.target.binary ?? '',
          serverUrl: plan.serverUrl,
          permission: plan.permission,
          installCmd: plan.installCmd,
          setupCmd: plan.setupCmd,
          statusCmd: plan.statusCmd,
          docsLlmsUrl: plan.docsLlmsUrl,
          workspaceUrl: plan.workspaceUrl,
        });

  if (!open) {
    return null;
  }

  const permissionLabels: Record<CliPromptPermissionMode, string> = {
    'workspace-write': tr('common:home.promptDialog.permissionWorkspaceWrite', 'Workspace Write'),
    'read-only': tr('common:home.promptDialog.permissionReadOnly', 'Read-only'),
    'full-access': tr('common:home.promptDialog.permissionFullAccess', 'Full Access'),
  };

  const closeLabel = tr('common:home.promptDialog.close', 'Close');
  const copyCtaLabel = tr('common:home.onboarding.cliCopyPromptCta', 'Copy Prompt');
  const copiedLabel = tr('common:actions.copied', 'Copied');

  const handleSelectTarget = (nextTarget: CliPromptTargetId) => {
    setTarget(nextTarget);
    clearCopyState();
  };

  const handleSelectPermission = (nextPermission: CliPromptPermissionMode) => {
    setPermission(nextPermission);
    clearCopyState();
  };

  const handleCopyPrompt = () => {
    void writeClipboardText(promptText).catch(() => {});
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 2000);
  };

  return (
    <div
      className={styles.backdrop}
      data-color-mode={colorMode}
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
        data-testid="home-copy-prompt-dialog"
        tabIndex={-1}
        onPointerDown={() => {
          pointerDownInDialogRef.current = true;
        }}
      >
        <div className={styles.sheetHandle} aria-hidden="true" />

        <div className={styles.header}>
          <div className={styles.headerCopy}>
            <h2 id={titleId} className={styles.title}>
              {tr('common:home.promptDialog.title', 'Copy Prompt')}
            </h2>
            <p id={subtitleId} className={styles.subtitle}>
              {tr(
                'common:home.promptDialog.subtitle',
                'Choose your local CLI and permission scope, then paste this prompt into your coding agent.',
              )}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            data-testid="home-copy-prompt-close"
            aria-label={closeLabel}
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>

        <div className={styles.sections}>
          <section className={styles.group}>
            <h3 id={targetHeadingId} className={styles.groupHeading}>
              {tr('common:home.promptDialog.targetHeading', 'Local CLI')}
            </h3>
            <div
              className={styles.targetGrid}
              role="radiogroup"
              aria-labelledby={targetHeadingId}
            >
              {CLI_PROMPT_TARGETS.map((spec) => {
                const isSelected = target === spec.id;
                const labelText =
                  spec.id === 'auto'
                    ? tr('common:home.promptDialog.targetAuto', 'Auto-detect')
                    : spec.defaultLabel;
                return (
                  <label
                    key={spec.id}
                    className={styles.optionCard}
                    data-testid={`home-copy-prompt-target-${spec.id}`}
                    data-checked={isSelected ? 'true' : 'false'}
                  >
                    <input
                      type="radio"
                      className={styles.srRadio}
                      name="bubai-cli-target"
                      value={spec.id}
                      checked={isSelected}
                      onChange={() => handleSelectTarget(spec.id)}
                    />
                    <span className={styles.optionLabel}>{labelText}</span>
                    <span className={styles.optionCheck} aria-hidden="true">
                      <CheckMarkIcon />
                    </span>
                  </label>
                );
              })}
            </div>
          </section>

          <section className={styles.group}>
            <h3 id={permissionHeadingId} className={styles.groupHeading}>
              {tr('common:home.promptDialog.permissionHeading', 'Permission')}
            </h3>
            <div
              className={styles.permissionGrid}
              role="radiogroup"
              aria-labelledby={permissionHeadingId}
            >
              {CLI_PROMPT_PERMISSIONS.map((modeOption) => {
                const isSelected = permission === modeOption;
                return (
                  <label
                    key={modeOption}
                    className={styles.optionCard}
                    data-testid={`home-copy-prompt-permission-${modeOption}`}
                    data-checked={isSelected ? 'true' : 'false'}
                  >
                    <input
                      type="radio"
                      className={styles.srRadio}
                      name="bubai-cli-permission"
                      value={modeOption}
                      checked={isSelected}
                      onChange={() => handleSelectPermission(modeOption)}
                    />
                    <span className={styles.optionLabel}>{permissionLabels[modeOption]}</span>
                    <span className={styles.optionCheck} aria-hidden="true">
                      <CheckMarkIcon />
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        </div>

        <div className={styles.previewWrap}>
          <pre
            className={styles.previewPre}
            tabIndex={0}
            aria-label={tr('common:home.promptDialog.previewAria', 'Agent setup prompt')}
            data-testid="home-copy-prompt-preview"
          >
            {promptText}
          </pre>
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.cancelBtn}
            data-testid="home-copy-prompt-cancel"
            onClick={onClose}
          >
            {closeLabel}
          </button>
          <button
            type="button"
            className={styles.confirmBtn}
            data-testid="home-copy-prompt-confirm"
            data-copied={copied ? 'true' : 'false'}
            onClick={handleCopyPrompt}
          >
            <span
              className={`${styles.confirmLayer} ${styles.confirmIdle}`}
              aria-hidden={copied ? 'true' : undefined}
            >
              <CopyIcon />
              <span>{copyCtaLabel}</span>
            </span>
            <span
              className={`${styles.confirmLayer} ${styles.confirmCopied}`}
              aria-hidden={copied ? undefined : 'true'}
            >
              <CheckIcon />
              <span>{copiedLabel}</span>
            </span>
          </button>
          <span role="status" className={styles.srOnly}>
            {copied
              ? tr('common:home.promptDialog.copiedStatus', 'Copied to your clipboard.')
              : ''}
          </span>
        </div>
      </div>
    </div>
  );
}
