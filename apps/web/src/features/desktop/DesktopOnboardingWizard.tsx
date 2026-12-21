import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon } from '../../design-system/icons';
import { DotPattern } from '../../design-system/magic';
import { Button } from '../../design-system/ui/Button';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { Dialog } from '../../design-system/ui/Dialog';
import type { ChannelAutoTitleStatus } from '../channel-navigation/channel-display';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { syncDesktopBridgeSession } from '../auth/auth-client';
import {
  bridgeDiscoverCliBots,
  bridgeImportCliBots,
  bridgeListAgents,
  type CliBotDiscoveryResult,
  type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import { trackEvent } from '../../shared/telemetry';
import { LocalAgentForm } from './LocalAgentForm';
import styles from './DesktopOnboardingWizard.module.css';

type WizardStep = 'probing' | 'welcome' | 'cli-bots' | 'create';

const PREVIEW_RUNTIMES = [
  { id: 'claude', label: 'Claude Code', tag: 'Anthropic' },
  { id: 'codex-app', label: 'Codex', tag: 'OpenAI' },
  { id: 'antigravity', label: 'Antigravity', tag: 'Google' },
  { id: 'cursor', label: 'Cursor', tag: 'IDE CLI' },
] as const;

function importableAgentIds(discovery: CliBotDiscoveryResult | null): string[] {
  return discovery?.bots
    .filter(bot => bot.matchesCurrentServer && !bot.alreadyInDesktop)
    .map(bot => bot.id) ?? [];
}

export function findOfficialDefaultAgent(
  agents: readonly LocalAgentConfig[],
): LocalAgentConfig | null {
  return agents.find(agent => agent.origin === 'official-default') ?? null;
}

export function resolveDesktopOnboardingWelcomeCopy(
  officialAgent: LocalAgentConfig | null,
  error: string | null,
  t: ReturnType<typeof useTranslation>['t'],
): { title: string; description: string } {
  if (officialAgent && !error) {
    return {
      title: t('desktop:onboarding.officialReadyTitle', 'Your AI Assistant Is Ready'),
      description: t(
        'desktop:onboarding.officialReadyDescription',
        'Start chatting with {name} right away, or connect local CLI agents like Claude Code or Codex whenever you need them.',
        { name: officialAgent.name },
      ),
    };
  }
  return {
    title: t('desktop:onboarding.welcomeTitle', 'Set Up Your Local Agent'),
    description: t(
      'desktop:onboarding.welcomeDescription',
      'Run agents on this computer and chat with them from your workspace. BubAI Bridge is built into the desktop app.',
    ),
  };
}

export function DesktopOnboardingWelcomeSurface({
  officialAgent,
}: {
  officialAgent: LocalAgentConfig | null;
}) {
  const { t } = useTranslation(['desktop']);
  return (
    <div className={styles.welcomeSurface}>
      {officialAgent ? (
        <div className={styles.officialReadyRow} data-onboarding-official-ready="">
          <div className={styles.officialReadyIdentity}>
            <span className={styles.agentIconWell} aria-hidden="true">
              <HarnessIcon cliId={officialAgent.cli} size={18} />
            </span>
            <span className={styles.agentDetails}>
              <span className={styles.agentName}>{officialAgent.name}</span>
              <span className={styles.officialReadyMeta}>
                {t('desktop:localAgents.officialProviderBadge', 'BubAI Official · DeepSeek')}
              </span>
            </span>
          </div>
          <span className={styles.officialReadyStatus} role="status">
            <span className={styles.officialReadyDot} aria-hidden="true" />
            <span>{t('desktop:onboarding.officialReadyStatus', 'Ready')}</span>
          </span>
        </div>
      ) : (
        <p className={styles.welcomeCopy}>
          {t(
            'desktop:onboarding.noImportableAgents',
            'No local agents found to import for the current server. Next, you can create one with an installed runtime like Codex or Claude Code.',
          )}
        </p>
      )}
      <div className={styles.runtimeGrid} aria-label="Supported local runtimes">
        {PREVIEW_RUNTIMES.map((runtime) => (
          <div key={runtime.id} className={styles.runtimeChip}>
            <span className={styles.runtimeChipIcon} aria-hidden="true">
              <HarnessIcon cliId={runtime.id} size={16} />
            </span>
            <span className={styles.runtimeChipCopy}>
              <span className={styles.runtimeChipName}>{runtime.label}</span>
              <span className={styles.runtimeChipTag}>{runtime.tag}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function DesktopOnboardingWelcomeActions({
  step,
  officialAgent,
  error,
  onStartChatting,
  onConnectCli,
  onSkip,
}: {
  step: 'probing' | 'welcome';
  officialAgent: LocalAgentConfig | null;
  error: string | null;
  onStartChatting: () => void;
  onConnectCli: () => void;
  onSkip: () => void;
}) {
  const { t } = useTranslation(['desktop', 'common']);
  if (step === 'welcome' && officialAgent && !error) {
    return (
      <>
        <Button variant="subtle" data-onboarding-connect-cli="" onClick={onConnectCli}>
          {t('desktop:onboarding.connectLocalCli', 'Connect local CLI')}
        </Button>
        <Button variant="primary" data-onboarding-start-chatting="" onClick={onStartChatting}>
          {t('desktop:onboarding.startChatting', 'Start chatting')}
        </Button>
      </>
    );
  }
  return (
    <>
      <Button variant="quiet" data-onboarding-skip="" onClick={onSkip}>
        {t('desktop:onboarding.setUpLater', 'Set up later')}
      </Button>
      <Button
        variant="primary"
        data-onboarding-next="welcome"
        disabled={step === 'probing'}
        onClick={onConnectCli}
      >
        {t('common:actions.next', 'Next')}
      </Button>
    </>
  );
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
  const { t } = useTranslation(['desktop', 'common']);
  const onboarding = mode === 'onboarding';
  const [step, setStep] = useState<WizardStep>(onboarding ? 'probing' : 'create');
  const [discovery, setDiscovery] = useState<CliBotDiscoveryResult | null>(null);
  const [officialAgent, setOfficialAgent] = useState<LocalAgentConfig | null>(null);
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
    void syncDesktopBridgeSession(userId)
      .catch(() => {})
      .then(() => Promise.all([bridgeDiscoverCliBots(), bridgeListAgents().catch(() => [])]))
      .then(([result, configuredAgents]) => {
        if (!active) return;
        const ids = importableAgentIds(result);
        setDiscovery(result);
        setOfficialAgent(findOfficialDefaultAgent(configuredAgents));
        setSelectedIds(new Set(ids));
        setStep(ids.length ? 'cli-bots' : 'welcome');
      })
      .catch(() => {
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

  const finishWithOfficialAgent = useCallback(() => {
    if (onboarding) {
      trackEvent('onboarding_step_completed', {
        step: 'official_ready',
        duration_ms: Math.max(
          0,
          Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - stepStartedAtRef.current),
        ),
      });
    }
    onClose(false);
  }, [onboarding, onClose]);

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

  const currentStepNumber = step === 'create' ? 2 : 1;
  const welcomeCopy = resolveDesktopOnboardingWelcomeCopy(officialAgent, error, t);

  const title = step === 'create'
    ? t('desktop:onboarding.createTitle', 'Create Local Agent')
    : step === 'cli-bots'
      ? t('desktop:onboarding.importTitle', 'Import Local Agents')
      : welcomeCopy.title;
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
      : welcomeCopy.description;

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
        <DesktopOnboardingWelcomeActions
          step={step}
          officialAgent={officialAgent}
          error={error}
          onStartChatting={finishWithOfficialAgent}
          onConnectCli={advance}
          onSkip={close}
        />
      ) : undefined}
    >
      <div
        className={styles.flow}
        data-desktop-agent-setup={mode}
        data-desktop-onboarding={onboarding ? '' : undefined}
        data-onboarding-step={step}
      >
        {/* Studio Hero Header Strip + Visual 2-Step Stepper */}
        <div className={styles.heroStrip}>
          <DotPattern size={18} dotRadius={0.9} topWash={false} className={styles.heroDots} />
          <div className={styles.heroInner}>
            <div className={styles.brandRow}>
              <span className={styles.brandMark} aria-hidden="true">b</span>
              <div className={styles.brandCopy}>
                <span className={styles.brandName}>BubAI Desktop</span>
                <span className={styles.brandMeta}>
                  {t('desktop:onboarding.bridgeMeta', 'Built-in Local Bridge · Zero code upload')}
                </span>
              </div>
              {onboarding && (
                <span className={styles.stepPill} role="status">
                  {t('desktop:onboarding.stepProgress', 'Step {current} of {total}', {
                    current: currentStepNumber,
                    total: 2,
                  })}
                </span>
              )}
            </div>

            {onboarding && (
              <ol className={styles.stepper} aria-label="Onboarding steps">
                <li
                  className={styles.stepItem}
                  data-state={currentStepNumber > 1 ? 'done' : 'active'}
                >
                  <span className={styles.stepIndex} aria-hidden="true">
                    {currentStepNumber > 1 ? <CheckIcon size={12} /> : '1'}
                  </span>
                  <span className={styles.stepLabel}>
                    {t('desktop:onboarding.stepDiscover', 'Discover CLI Bots')}
                  </span>
                </li>
                <li className={styles.stepConnector} aria-hidden="true" />
                <li
                  className={styles.stepItem}
                  data-state={currentStepNumber === 2 ? 'active' : 'upcoming'}
                >
                  <span className={styles.stepIndex} aria-hidden="true">2</span>
                  <span className={styles.stepLabel}>
                    {t('desktop:onboarding.stepConnect', 'Connect Local Agent')}
                  </span>
                </li>
              </ol>
            )}
          </div>
        </div>

        {step === 'probing' && (
          <div className={styles.probingCard} role="status">
            <span className={styles.probingDot} aria-hidden="true" />
            <span className="text-body-sm">
              {t('desktop:onboarding.probing', 'Looking for importable local agents...')}
            </span>
          </div>
        )}

        {step === 'welcome' && !error && (
          <DesktopOnboardingWelcomeSurface officialAgent={officialAgent} />
        )}

        {error && <p className={styles.errorBanner} role="alert">{error}</p>}
        {step === 'welcome' && error && (
          <div>
            <Button variant="outline" size="sm" onClick={retry}>
              {t('desktop:onboarding.checkAgain', 'Check again')}
            </Button>
          </div>
        )}

        {step === 'cli-bots' && discovery && (
          <>
            <div className={styles.importToolbar}>
              <span className={styles.selectedPill}>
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
                const isChecked = selectedIds.has(bot.id);
                return (
                  <li
                    key={bot.id}
                    className={styles.importRow}
                    data-checked={isChecked ? 'true' : undefined}
                    data-unavailable={unavailable ? 'true' : undefined}
                  >
                    <Checkbox
                      checked={isChecked}
                      onCheckedChange={checked => select(bot.id, checked)}
                      disabled={busy || unavailable}
                      data-onboarding-cli-bot={bot.id}
                      label={
                        <span className={styles.agent}>
                          <span className={styles.agentIconWell} aria-hidden="true">
                            <HarnessIcon cliId={bot.cli} size={18} />
                          </span>
                          <span className={styles.agentDetails}>
                            <span className={styles.agentTitleRow}>
                              <span className={styles.agentName}>{bot.name}</span>
                              <span className={styles.cliBadge}>{bot.cli}</span>
                              {unavailable && (
                                <span className={styles.statusTag}>
                                  {bot.alreadyInDesktop
                                    ? t('desktop:onboarding.alreadyImported', 'Already imported')
                                    : t('desktop:onboarding.otherServer', 'Other server')}
                                </span>
                              )}
                            </span>
                            {bot.cwd && (
                              <span className={styles.agentCwd}>
                                {bot.cwd.replace(/^\/Users\/[^/]+/, '~')}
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
              <div className={styles.takeoverCallout}>
                <Checkbox
                  checked={takeover}
                  disabled={busy}
                  onCheckedChange={setTakeover}
                  label={t(
                    'desktop:onboarding.takeoverDaemon',
                    'Stop the existing terminal BubAI process and let the desktop app manage it',
                  )}
                />
              </div>
            )}
          </>
        )}

        {step === 'create' && (
          <>
            {imported && (
              <div className={styles.importedNotice} role="status">
                <CheckIcon size={14} aria-hidden="true" />
                <span>
                  {t('desktop:onboarding.importedNotice', 'Local agents imported. You can also create another one.')}
                </span>
              </div>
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
