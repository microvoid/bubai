import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { Dialog } from '../../design-system/ui/Dialog';
import type { ChannelAutoTitleStatus } from '../channel-navigation/channel-display';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { syncDesktopBridgeSession } from '../auth/auth-client';
import { bridgeDiscoverCliBots, bridgeImportCliBots, type CliBotDiscoveryResult } from '../../shared/desktop-bridge';
import { trackEvent } from '../../shared/telemetry';
import { LocalAgentForm } from './LocalAgentForm';
import styles from './DesktopOnboardingWizard.module.css';

type WizardStep = 'probing' | 'welcome' | 'cli-bots' | 'create';

function importableAgentIds(discovery: CliBotDiscoveryResult | null): string[] {
  return discovery?.bots
    .filter(bot => bot.matchesCurrentServer && !bot.alreadyInDesktop)
    .map(bot => bot.id) ?? [];
}

export function DesktopOnboardingWizard({
  mode,
  userId,
  channels,
  onClose,
}: {
  mode: 'onboarding' | 'new-agent';
  userId: string;
  channels: readonly {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }[];
  onClose: (agentAdded: boolean) => void;
}) {
  const { t } = useTranslation();
  const onboarding = mode === 'onboarding';
  const [step, setStep] = useState<WizardStep>(onboarding ? 'probing' : 'create');
  const [discovery, setDiscovery] = useState<CliBotDiscoveryResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [takeover, setTakeover] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imported, setImported] = useState(false);
  const importableIds = useMemo(() => importableAgentIds(discovery), [discovery]);
  const stepStartedAtRef = useRef<number>(typeof performance !== 'undefined' ? performance.now() : Date.now());

  useEffect(() => {
    if (!onboarding) return;
    trackEvent('onboarding_started', { source: 'first_launch' });
  }, [onboarding]);

  useEffect(() => {
    stepStartedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }, [step]);

  useEffect(() => {
    if (step !== 'probing') return;
    let active = true;
    // Agent matching needs the native profile, even if starting its bridge failed.
    void syncDesktopBridgeSession(userId).catch(() => {}).then(bridgeDiscoverCliBots).then(result => {
      if (!active) return;
      const ids = importableAgentIds(result);
      setDiscovery(result);
      setSelectedIds(new Set(ids));
      setStep(ids.length ? 'cli-bots' : 'welcome');
    }).catch(() => {
      if (!active) return;
      setError(
        t(
          'desktop:onboarding.probeFailed',
          'Could not read existing local agent configuration. You can retry or continue creating one.',
        ),
      );
      setStep('welcome');
    });
    return () => { active = false; };
  }, [step, t, userId]);

  const toggleAll = useCallback(() => {
    setSelectedIds(previous => previous.size === importableIds.length ? new Set() : new Set(importableIds));
  }, [importableIds]);

  useEffect(() => {
    if (step !== 'cli-bots' || busy) return;
    const handleKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        toggleAll();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [step, busy, toggleAll]);

  const retry = () => {
    setError(null);
    setStep('probing');
  };

  const close = useCallback(() => {
    if (onboarding && !imported) {
      trackEvent('onboarding_skipped', { step });
    }
    onClose(imported);
  }, [imported, onboarding, onClose, step]);
  const advance = () => {
    setError(null);
    setStep('create');
  };
  const skipImport = () => {
    if (onboarding) {
      trackEvent('onboarding_skipped', { step: 'import' });
    }
    advance();
  };

  const select = (id: string, checked: boolean) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  async function importAgents() {
    setError(null);
    setBusy(true);
    try {
      const result = await bridgeImportCliBots({ botIds: [...selectedIds], takeover });
      if (!result?.importedCount) {
        throw new Error(
          t('desktop:onboarding.noAgentsImported', 'No agents were imported. Please try again.'),
        );
      }
      if (onboarding) {
        trackEvent('onboarding_step_completed', {
          step: 'import',
          imported_count: result.importedCount,
          duration_ms: Math.max(
            0,
            Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - stepStartedAtRef.current),
          ),
        });
      }
      setImported(true);
      advance();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t('desktop:onboarding.importFailed', 'Failed to import local agents. Please try again.'),
      );
    } finally {
      setBusy(false);
    }
  }

  const title = step === 'create'
    ? t('desktop:onboarding.createTitle', 'Create Local Agent')
    : step === 'cli-bots'
      ? t('desktop:onboarding.importTitle', 'Import Local Agents')
      : t('desktop:onboarding.welcomeTitle', 'Set Up Your Local Agent');
  const description = step === 'create'
    ? t(
        'desktop:onboarding.createDescription',
        'Choose an installed runtime and working directory, and BubAI Desktop will launch the agent.',
      )
    : step === 'cli-bots'
      ? t(
          'desktop:onboarding.importDescription',
          'Import existing agents into the desktop app while keeping their working directory and runtime settings.',
        )
      : t(
          'desktop:onboarding.welcomeDescription',
          'Run agents on this computer and chat with them from your workspace. BubAI Bridge is built into the desktop app.',
        );

  return (
    <Dialog
      open
      onOpenChange={open => { if (!open) close(); }}
      title={title}
      description={description}
      dismissOnOutsideClick={false}
      preventClose={busy}
      closeLabel={onboarding ? t('desktop:onboarding.skipSetup', 'Skip setup') : t('common:actions.close', 'Close')}
      actions={step === 'cli-bots' ? (
        <>
          <Button variant="quiet" data-onboarding-skip-import="" disabled={busy} onClick={skipImport}>
            {t('desktop:onboarding.skipImport', 'Skip import')}
          </Button>
          <Button variant="primary" data-onboarding-next="cli-bots" loading={busy}
            disabled={busy || !selectedIds.size} onClick={() => void importAgents()}>
            {t('desktop:onboarding.importAndContinue', 'Import & continue')}
          </Button>
        </>
      ) : step === 'probing' || step === 'welcome' ? (
        <>
          <Button variant="quiet" data-onboarding-skip="" onClick={close}>
            {t('desktop:onboarding.setUpLater', 'Set up later')}
          </Button>
          <Button variant="primary" data-onboarding-next="welcome" onClick={advance}>
            {t('common:actions.next', 'Next')}
          </Button>
        </>
      ) : undefined}
    >
      <div
        className={styles.flow}
        data-desktop-agent-setup={mode}
        data-desktop-onboarding={onboarding ? '' : undefined}
        data-onboarding-step={step}
      >
        {onboarding && (
          <p className="text-caption text-subtle" role="status">
            {t('desktop:onboarding.stepProgress', 'Step {current} of {total}', {
              current: step === 'create' ? 2 : 1,
              total: 2,
            })}
          </p>
        )}
        {step === 'probing' && (
          <p className="text-body" role="status">
            {t('desktop:onboarding.probing', 'Looking for importable local agents...')}
          </p>
        )}
        {step === 'welcome' && !error && (
          <p className="text-body">
            {t(
              'desktop:onboarding.noImportableAgents',
              'No local agents found to import for the current server. Next, you can create one with an installed runtime like Codex or Claude Code.',
            )}
          </p>
        )}
        {error && <p className="text-body text-danger" role="alert">{error}</p>}
        {step === 'welcome' && error && (
          <Button variant="outline" size="sm" onClick={retry}>
            {t('desktop:onboarding.checkAgain', 'Check again')}
          </Button>
        )}
        {step === 'cli-bots' && discovery && (
          <>
            <div className={styles.importToolbar}>
              <span className="text-caption text-subtle">
                {t('desktop:onboarding.selectedCount', 'Selected {selected} / {total}', {
                  selected: selectedIds.size,
                  total: importableIds.length,
                })}
              </span>
              <Button variant="quiet" size="xs" data-onboarding-select-all="" disabled={busy} onClick={toggleAll}>
                {selectedIds.size === importableIds.length
                  ? t('desktop:onboarding.deselectAll', 'Deselect all')
                  : t('desktop:onboarding.selectAll', 'Select all')}
              </Button>
            </div>
            <ul className={styles.importList} aria-label={t('desktop:onboarding.localAgentsList', 'Existing local agents')}>
              {discovery.bots.map(bot => {
                const unavailable = bot.alreadyInDesktop || !bot.matchesCurrentServer;
                return (
                  <li key={bot.id} className={styles.importRow}>
                    <Checkbox
                      checked={selectedIds.has(bot.id)}
                      onCheckedChange={checked => select(bot.id, checked)}
                      disabled={busy || unavailable}
                      data-onboarding-cli-bot={bot.id}
                      label={
                        <span className={styles.agent}>
                          <HarnessIcon cliId={bot.cli} size={18} />
                          <span className={styles.agentDetails}>
                            <span className="text-label">{bot.name}</span>
                            <span className="text-caption text-subtle">
                              {bot.cli}{bot.cwd ? ` · ${bot.cwd.replace(/^\/Users\/[^/]+/, '~')}` : ''}
                            </span>
                            {unavailable && (
                              <span className="text-caption text-subtle">
                                {bot.alreadyInDesktop
                                  ? t('desktop:onboarding.alreadyImported', 'Already imported')
                                  : t('desktop:onboarding.otherServer', 'Other server')}
                              </span>
                            )}
                          </span>
                        </span>
                      }
                    />
                  </li>
                );
              })}
            </ul>
            {discovery.cliDaemonRunning && (
              <Checkbox
                checked={takeover}
                disabled={busy}
                onCheckedChange={setTakeover}
                label={t(
                  'desktop:onboarding.takeoverDaemon',
                  'Stop the existing terminal BubAI process and let the desktop app manage it',
                )}
              />
            )}
          </>
        )}
        {step === 'create' && (
          <>
            {imported && (
              <p className="text-body" role="status">
                {t('desktop:onboarding.importedNotice', 'Local agents imported. You can also create another one.')}
              </p>
            )}
            <LocalAgentForm
              userId={userId}
              channels={channels}
              onBusyChange={setBusy}
              onCreated={() => {
                if (onboarding) {
                  trackEvent('onboarding_step_completed', {
                    step: 'create',
                    duration_ms: Math.max(
                      0,
                      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - stepStartedAtRef.current),
                    ),
                  });
                }
                onClose(true);
              }}
              cancelAction={{
                label: onboarding
                  ? (imported
                      ? t('desktop:onboarding.finishSetup', 'Finish setup')
                      : t('desktop:onboarding.setUpLater', 'Set up later'))
                  : t('common:actions.cancel', 'Cancel'),
                onClick: close,
              }}
            />
          </>
        )}
      </div>
    </Dialog>
  );
}
