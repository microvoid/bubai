import { memo, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { translate } from '../../shared/i18n';
import {
  CaretDownIcon,
  CaretRightIcon,
  CheckIcon,
  ClockIcon,
  StopIcon,
  TerminalWindowIcon,
  XIcon,
} from '../../design-system/icons/index';
import {
  deriveVisibleNarrative,
  getSlidingNarrativeWindow,
  hasStructuredProgress,
  isVerboseRawCommand,
} from './progress-narrative';
import type {
  AgentProgressNarrativeItem,
  AgentProgressStep,
  AgentProgressStepKind,
  AgentProgressStepStatus,
  MessageCard,
  MessageCardStatus,
} from './types';
import styles from './AgentProgressCard.module.css';

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function stepVerb(kind: AgentProgressStepKind, label: string): string {
  switch (kind) {
    case 'shell':
      return translate('agents:progress.verbs.shell', 'Run command');
    case 'read':
      return translate('agents:progress.verbs.read', 'Read file');
    case 'edit':
      return translate('agents:progress.verbs.edit', 'Edit file');
    case 'search':
      return translate('agents:progress.verbs.search', 'Search code');
    case 'web':
      return translate('agents:progress.verbs.web', 'Web lookup');
    case 'task':
      return translate('agents:progress.verbs.task', 'Subtask');
    case 'thought':
      return translate('agents:progress.verbs.thought', 'Thought');
    case 'phase':
      return translate('agents:progress.verbs.phase', 'Phase');
    default: {
      const lower = label.toLowerCase();
      if (lower.includes('exec') || lower.includes('shell') || lower.includes('command')) {
        return translate('agents:progress.verbs.shell', 'Run command');
      }
      if (lower.includes('read') || lower.includes('open')) {
        return translate('agents:progress.verbs.read', 'Read file');
      }
      if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) {
        return translate('agents:progress.verbs.edit', 'Edit file');
      }
      if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
        return translate('agents:progress.verbs.search', 'Search code');
      }
      if (lower.includes('web') || lower.includes('fetch')) {
        return translate('agents:progress.verbs.web', 'Web lookup');
      }
      return translate('agents:progress.verbs.tool', 'Call tool');
    }
  }
}

function stepPreview(step: AgentProgressStep): string {
  const raw = (step.detail || step.label || '').trim();
  const stripped = raw
    .replace(/^(?:\u8bfb\u53d6|\u7f16\u8f91|\u4fee\u6539|\u641c\u7d22|\u68c0\u7d22|\u8c03\u7528|\u8fd0\u884c|\u6267\u884c)\s+/u, '')
    .trim();
  return stripped || raw;
}

function isAbnormalStatus(status: MessageCardStatus): boolean {
  return (
    status === 'failed' ||
    status === 'interrupted' ||
    status === 'timeout' ||
    status === 'dispatch_failed'
  );
}

export type TraceStepIndicatorKind = 'running' | 'failed' | 'cancelled' | 'done';

export function resolveTraceStepIndicator(
  status: AgentProgressStepStatus,
): TraceStepIndicatorKind {
  if (status === 'running') return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'done';
}

export function isNarrativeItemCurrent(
  item: Pick<AgentProgressNarrativeItem, 'status'>,
  index: number,
  total: number,
  isRunning: boolean,
  hasRunningNarrativeItem: boolean,
): boolean {
  if (item.status === 'cancelled') return false;
  return (
    item.status === 'running' ||
    (isRunning && !hasRunningNarrativeItem && index === total - 1)
  );
}

export interface AgentProgressDisplay {
  steps: AgentProgressStep[];
  narrative: AgentProgressNarrativeItem[];
  toolCount: number;
  hasSteps: boolean;
  hasTools: boolean;
  hasStructured: boolean;
  primaryText: string;
  tone: 'running' | 'connecting' | 'completed' | 'danger' | 'warning' | 'muted';
  canExpandTrace: boolean;
  canExpandSummary: boolean;
}

export function deriveAgentProgressDisplay(card: MessageCard): AgentProgressDisplay {
  const status = card.status;
  const isRunning = status === 'running';
  const progress = card.progress;
  const rawSteps: AgentProgressStep[] = progress?.steps ?? [];
  const steps = rawSteps.filter((s) => s.id !== 'queued');
  const removedQueuedSteps = rawSteps.length - steps.length;
  const rawToolCount = progress?.toolCount ?? rawSteps.length;
  const toolCount = Math.max(0, rawToolCount - removedQueuedSteps, steps.length);
  const hasSteps = steps.length > 0;
  const hasTools = toolCount > 0 || hasSteps;
  const narrative = deriveVisibleNarrative(progress);
  const hasStructured = hasStructuredProgress(progress);

  const hasPhaseNarrative = narrative.some((item) => item.kind === 'phase');
  const hasThoughtNarrative = narrative.some((item) => item.kind === 'thought');
  const activeLabel = progress?.activeLabel?.trim();

  let primaryText = '';
  let tone: AgentProgressDisplay['tone'] = 'completed';

  if (isRunning) {
    if (hasPhaseNarrative) {
      primaryText = translate('agents:progress.status.working', 'Working on task');
      tone = 'running';
    } else if (hasThoughtNarrative) {
      primaryText = translate('agents:progress.status.deepThinking', 'Thinking deeply');
      tone = 'running';
    } else if (activeLabel && !isVerboseRawCommand(activeLabel)) {
      primaryText = activeLabel;
      tone = 'running';
    } else if (card.phase === 'connecting') {
      primaryText = translate('agents:progress.status.connecting', 'Connecting');
      tone = 'connecting';
    } else {
      primaryText = translate('agents:progress.status.thinking', 'Thinking');
      tone = 'running';
    }
  } else if (status === 'completed') {
    primaryText = hasTools
      ? translate('agents:progress.status.completed', 'Completed')
      : translate('agents:progress.status.thoughtCompleted', 'Finished thinking');
    tone = 'completed';
  } else if (status === 'dispatch_failed') {
    primaryText = translate('agents:progress.status.dispatchFailed', 'Dispatch failed');
    tone = 'danger';
  } else if (status === 'failed') {
    primaryText = translate('agents:progress.status.failed', 'Execution failed');
    tone = 'danger';
  } else if (status === 'interrupted') {
    primaryText = translate('agents:progress.status.interrupted', 'Interrupted');
    tone = 'warning';
  } else if (status === 'timeout') {
    primaryText = translate('agents:progress.status.timeout', 'Timed out');
    tone = 'warning';
  } else if (status === 'waiting_approval') {
    primaryText = translate('agents:progress.status.waitingApproval', 'Waiting for approval');
    tone = 'warning';
  }

  return {
    steps,
    narrative,
    toolCount,
    hasSteps,
    hasTools,
    hasStructured,
    primaryText,
    tone,
    canExpandTrace: status !== 'dispatch_failed' && hasSteps,
    canExpandSummary:
      status !== 'dispatch_failed' && (hasSteps || narrative.length > 0),
  };
}

export interface AgentProgressCardProps {
  card: MessageCard;
  createdAt?: number;
  sessionId?: string;
  onOpenTerminal?: (sessionId: string) => void;
  hasContent?: boolean;
}

export const AgentProgressCard = memo(function AgentProgressCard({
  card,
  createdAt,
  sessionId,
  onOpenTerminal,
  hasContent = false,
}: AgentProgressCardProps) {
  const { t, i18n } = useTranslation(['agents', 'common']);
  const status = card.status;
  const isRunning = status === 'running';
  const progress = card.progress;
  const display = useMemo(() => deriveAgentProgressDisplay(card), [card, i18n.language]);
  const {
    steps,
    narrative,
    toolCount,
    hasTools,
    hasStructured,
    primaryText,
    tone,
    canExpandTrace,
    canExpandSummary,
  } = display;

  const [traceExpanded, setTraceExpanded] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  // Auto-collapse trace when the turn settles.
  useEffect(() => {
    if (!isRunning) {
      setTraceExpanded(false);
      setSummaryExpanded(false);
    }
  }, [isRunning]);

  // Pure text completed reply (0 tools, 0 narrative): render nothing.
  if (status === 'completed' && !hasStructured) {
    return null;
  }

  const cancelledLabel = t('agents:progress.status.cancelled', 'Cancelled');

  const startedAt = card.startedAt ?? createdAt;
  const endedAt = isRunning ? now : (card.finishedAt ?? progress?.updatedAt);
  const elapsedText =
    startedAt && endedAt ? formatElapsed(Math.max(0, endedAt - startedAt)) : undefined;

  const visibleNarrative = isRunning
    ? getSlidingNarrativeWindow(narrative, 4)
    : narrative;

  const hasRunningNarrativeItem = visibleNarrative.some(
    (item) => item.status === 'running',
  );

  const showNarrativeStream =
    (isRunning && visibleNarrative.length > 0) ||
    (!isRunning && summaryExpanded && visibleNarrative.length > 0);
  const showTraceDrawer =
    (isRunning && traceExpanded && steps.length > 0) ||
    (!isRunning && summaryExpanded && steps.length > 0);

  const showTerminalAction =
    status === 'timeout' && Boolean(sessionId && onOpenTerminal);

  const renderStatusGlyph = () => {
    if (tone === 'connecting') {
      return <span className={styles.connectingDot} aria-hidden="true" />;
    }
    if (tone === 'running') {
      return <span className={styles.liveDot} aria-hidden="true" />;
    }
    if (status === 'completed') {
      return <CheckIcon size={13} aria-hidden="true" className={styles.statusIcon} />;
    }
    if (status === 'failed' || status === 'dispatch_failed') {
      return <XIcon size={13} aria-hidden="true" className={styles.statusIcon} />;
    }
    if (status === 'interrupted') {
      return <StopIcon size={13} aria-hidden="true" className={styles.statusIcon} />;
    }
    if (status === 'timeout') {
      return <ClockIcon size={13} aria-hidden="true" className={styles.statusIcon} />;
    }
    return <span className={styles.liveDot} aria-hidden="true" />;
  };

  const settledMetaParts: string[] = [];
  if (status !== 'dispatch_failed' && hasTools) {
    settledMetaParts.push(
      t('agents:progress.trace.toolsCount', '{count, plural, one {# tool} other {# tools}}', {
        count: toolCount,
      }),
    );
  }
  if (status !== 'dispatch_failed' && elapsedText) {
    settledMetaParts.push(elapsedText);
  }

  return (
    <div
      data-testid="agent-progress-card"
      className={styles.root}
      data-tone={tone}
      data-compact={!hasContent ? '' : undefined}
      data-abnormal={isAbnormalStatus(status) ? '' : undefined}
    >
      <span className="sr-only" role="status" aria-live="polite">
        {primaryText}
      </span>
      <div data-testid="agent-progress-header" className={styles.headerRow}>
        {isRunning ? (
          <>
            <div className={styles.statusBarStatic}>
              {renderStatusGlyph()}
              <span className={styles.primaryLabel}>{primaryText}</span>
              {card.parallel && (
                <span className={styles.metaText}>
                  <span className={styles.metaSep} aria-hidden="true">·</span>
                  <span>{t('agents:progress.trace.parallelSession', 'Parallel session')}</span>
                </span>
              )}
            </div>

            <div className={styles.headerRight}>
              {elapsedText && (
                <span className={styles.elapsedText}>{elapsedText}</span>
              )}
              {canExpandTrace && (
                <button
                  type="button"
                  data-testid="agent-progress-trace-toggle"
                  className={styles.traceToggleBtn}
                  onClick={() => setTraceExpanded((prev) => !prev)}
                  aria-expanded={traceExpanded}
                >
                  <span>
                    {t(
                      'agents:progress.trace.stepsToggle',
                      '{count, plural, one {Details · # step} other {Details · # steps}}',
                      { count: steps.length },
                    )}
                  </span>
                  {traceExpanded ? (
                    <CaretDownIcon size={11} aria-hidden="true" className={styles.chevron} />
                  ) : (
                    <CaretRightIcon size={11} aria-hidden="true" className={styles.chevron} />
                  )}
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            {canExpandSummary ? (
              <button
                type="button"
                data-testid="agent-progress-trace-toggle"
                className={styles.statusBarBtn}
                onClick={() => setSummaryExpanded((prev) => !prev)}
                aria-expanded={summaryExpanded}
              >
                {renderStatusGlyph()}
                <span className={styles.primaryLabel}>{primaryText}</span>
                {settledMetaParts.length > 0 && (
                  <span className={styles.metaText}>
                    {settledMetaParts.map((part, idx) => (
                      <span key={idx} className={styles.metaPart}>
                        <span className={styles.metaSep} aria-hidden="true">·</span>
                        <span>{part}</span>
                      </span>
                    ))}
                  </span>
                )}
                {summaryExpanded ? (
                  <CaretDownIcon size={12} aria-hidden="true" className={styles.chevron} />
                ) : (
                  <CaretRightIcon size={12} aria-hidden="true" className={styles.chevron} />
                )}
              </button>
            ) : (
              <div className={styles.statusBarStatic}>
                {renderStatusGlyph()}
                <span className={styles.primaryLabel}>{primaryText}</span>
                {settledMetaParts.length > 0 && (
                  <span className={styles.metaText}>
                    {settledMetaParts.map((part, idx) => (
                      <span key={idx} className={styles.metaPart}>
                        <span className={styles.metaSep} aria-hidden="true">·</span>
                        <span>{part}</span>
                      </span>
                    ))}
                  </span>
                )}
              </div>
            )}

            {showTerminalAction && sessionId && onOpenTerminal && (
              <button
                type="button"
                className={styles.terminalBtn}
                onClick={() => onOpenTerminal(sessionId)}
              >
                <TerminalWindowIcon size={12} aria-hidden="true" />
                <span>{t('agents:progress.trace.openTerminal', 'Open terminal')}</span>
              </button>
            )}
          </>
        )}
      </div>

      {showNarrativeStream && (
        <ul data-testid="agent-progress-narrative" className={styles.narrativeList}>
          {visibleNarrative.map((item, idx) => {
            const isCancelled = item.status === 'cancelled';
            const isCurrent = isNarrativeItemCurrent(
              item,
              idx,
              visibleNarrative.length,
              isRunning,
              hasRunningNarrativeItem,
            );
            const titleText = [
              item.text,
              item.actor,
              isCancelled ? cancelledLabel : undefined,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <li
                key={item.id}
                data-testid="agent-progress-narrative-item"
                data-narrative-kind={item.kind}
                data-status={item.status}
                data-current={isCurrent ? '' : undefined}
                className={styles.narrativeItem}
                title={titleText}
              >
                <span className={styles.narrativeBody}>
                  <span className={styles.narrativeText}>{item.text}</span>
                  {item.actor && (
                    <span className={styles.narrativeActor}> · {item.actor}</span>
                  )}
                  {isCancelled && (
                    <span
                      className={styles.narrativeStatus}
                      data-status="cancelled"
                    >
                      {' · '}
                      {cancelledLabel}
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {showTraceDrawer && (
        <ul data-testid="agent-progress-trace" className={styles.stepList}>
          {steps.map((step) => {
            const indicator = resolveTraceStepIndicator(step.status);
            const stepStatusText =
              indicator === 'running'
                ? t('common:a11y.stepRunning', 'Running')
                : indicator === 'failed'
                  ? t('common:a11y.stepFailed', 'Failed')
                  : indicator === 'cancelled'
                    ? cancelledLabel
                    : t('common:a11y.stepCompleted', 'Completed');
            const stepTitle = [
              step.detail || step.label,
              indicator === 'cancelled' ? cancelledLabel : undefined,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <li
                key={step.id}
                className={styles.stepItem}
                data-status={step.status}
                title={stepTitle}
              >
                <span className="sr-only">{stepStatusText}: </span>
                <span className={styles.stepMark} aria-hidden="true">
                  {indicator === 'running' ? (
                    <span className={styles.stepLiveDot} />
                  ) : indicator === 'failed' ? (
                    <XIcon size={12} />
                  ) : indicator === 'cancelled' ? (
                    <StopIcon size={12} />
                  ) : (
                    <CheckIcon size={12} />
                  )}
                </span>
                <span className={styles.stepVerb}>{stepVerb(step.kind, step.label)}</span>
                <span className={styles.stepDetail}>{stepPreview(step)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
