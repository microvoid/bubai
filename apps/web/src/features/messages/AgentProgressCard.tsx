import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { translate } from '../../shared/i18n';
import {
  CaretDownIcon,
  CaretRightIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  StopIcon,
  TerminalWindowIcon,
  XIcon,
} from '../../design-system/icons/index';
import { BorderBeam } from '../../design-system/magic';
import {
  deriveVisibleNarrative,
  filterMeaningfulSteps,
  getSlidingNarrativeWindow,
  hasStructuredProgress,
  isBareToolName,
  isDelegationNarrativeItem,
  isInternalMetaTool,
  isVerboseRawCommand,
} from './progress-narrative';
import type {
  AgentProgressNarrativeItem,
  AgentProgressStep,
  AgentProgressStepKind,
  AgentProgressStepStatus,
  AgentProgressSubStep,
  MessageCard,
  MessageCardStatus,
} from './types';
import styles from './AgentProgressCard.module.css';

const LONG_NARRATIVE_LENGTH = 100;
const LONG_STEP_PRIMARY_FALLBACK_LENGTH = 96;
const STEP_CHEVRON_HYSTERESIS_PX = 24;

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const TARGET_ONLY_LABEL_RE =
  /^(?:https?:\/\/\S+|(?:[./~@]?[\w.-]+[\\/])+[\w.-]+|[\w.-]+\.[a-z0-9]{1,8})$/i;

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function stepVerb(
  kind: AgentProgressStepKind,
  label: string,
  tr: (key: string, defaultValue: string) => string = translate,
): string {
  switch (kind) {
    case 'shell':
      return tr('agents:progress.verbs.shell', 'Run command');
    case 'read':
      return tr('agents:progress.verbs.read', 'Read file');
    case 'edit':
      return tr('agents:progress.verbs.edit', 'Edit file');
    case 'search':
      return tr('agents:progress.verbs.search', 'Search code');
    case 'web':
      return tr('agents:progress.verbs.web', 'Web lookup');
    case 'task':
      return tr('agents:progress.verbs.task', 'Subtask');
    case 'thought':
      return tr('agents:progress.verbs.thought', 'Thought');
    case 'phase':
      return tr('agents:progress.verbs.phase', 'Phase');
    default: {
      const lower = label.toLowerCase();
      if (lower.includes('exec') || lower.includes('shell') || lower.includes('command')) {
        return tr('agents:progress.verbs.shell', 'Run command');
      }
      if (lower.includes('read') || lower.includes('open')) {
        return tr('agents:progress.verbs.read', 'Read file');
      }
      if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) {
        return tr('agents:progress.verbs.edit', 'Edit file');
      }
      if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
        return tr('agents:progress.verbs.search', 'Search code');
      }
      if (lower.includes('web') || lower.includes('fetch')) {
        return tr('agents:progress.verbs.web', 'Web lookup');
      }
      return tr('agents:progress.verbs.tool', 'Call tool');
    }
  }
}

interface FormattedTraceStep {
  verb?: string;
  primary: string;
  expandableDetail?: string;
  accessibleLabel: string;
}

function formatTraceStep(
  step: Pick<AgentProgressStep, 'kind' | 'label' | 'detail' | 'status'>,
  resolveVerb: (kind: AgentProgressStepKind, label: string) => string = stepVerb,
): FormattedTraceStep {
  const rawLabel = step.label?.trim() ?? '';
  const rawDetail = step.detail?.trim() ?? '';
  const verb = resolveVerb(step.kind, rawLabel);
  const labelIsBare = !rawLabel || isBareToolName(rawLabel);
  const detailIsMeaningful = rawDetail.length > 0 && !isBareToolName(rawDetail);

  let prefixVerb: string | undefined;
  let primary: string;

  if (labelIsBare) {
    if (detailIsMeaningful) {
      primary = verb;
    } else if (rawLabel && rawLabel.toLowerCase() !== 'tool') {
      prefixVerb = verb;
      primary = rawLabel;
    } else {
      primary = verb;
    }
  } else {
    const normalizedLabel = rawLabel.toLowerCase();
    const normalizedVerb = verb.trim().toLowerCase();
    const isTargetOnly =
      TARGET_ONLY_LABEL_RE.test(rawLabel) &&
      normalizedLabel !== normalizedVerb;
    if (isTargetOnly) {
      prefixVerb = verb;
      primary = rawLabel;
    } else {
      primary = rawLabel;
    }
  }

  const accessibleLabel =
    labelIsBare && detailIsMeaningful
      ? `${primary} ${rawDetail.slice(0, 60)}`
      : prefixVerb
        ? `${prefixVerb} ${primary}`
        : primary;
  const expandableDetail =
    detailIsMeaningful && rawDetail !== primary && rawDetail !== accessibleLabel
      ? rawDetail
      : undefined;

  return {
    verb: prefixVerb,
    primary,
    expandableDetail,
    accessibleLabel,
  };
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
  delegationCount: number;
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
  const steps = filterMeaningfulSteps(rawSteps);
  const narrative = deriveVisibleNarrative(progress);
  const hasNativeNarrative = Boolean(
    progress?.narrative?.some((item) => item.text.trim().length > 0),
  );
  const delegationCount = narrative.filter(isDelegationNarrativeItem).length;
  const hasSteps = steps.length > 0;

  let toolCount = 0;
  if (hasSteps) {
    toolCount = steps.length;
  } else if (!hasNativeNarrative) {
    const pureToolSteps = rawSteps.filter(
      (s) =>
        s.id !== 'queued' &&
        !s.id.startsWith('sub:') &&
        !s.id.startsWith('explicit:') &&
        !(
          s.status !== 'failed' &&
          (isInternalMetaTool(s.label) || isInternalMetaTool(s.detail))
        ),
    );
    if (pureToolSteps.length > 0) {
      toolCount = pureToolSteps.length;
    } else if (rawSteps.length === 0 && (progress?.toolCount ?? 0) > 0) {
      toolCount = progress!.toolCount;
    }
  }

  const hasTools = toolCount > 0 || hasSteps;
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
    } else if (
      activeLabel &&
      !isVerboseRawCommand(activeLabel) &&
      !isBareToolName(activeLabel)
    ) {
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
    primaryText =
      delegationCount > 0 || hasTools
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
    delegationCount,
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

interface StepDetailBlockProps {
  detailText: string;
  copyLabel: string;
  copiedLabel: string;
}

const StepDetailBlock = memo(function StepDetailBlock({
  detailText,
  copyLabel,
  copiedLabel,
}: StepDetailBlockProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(() => {
    try {
      void navigator.clipboard?.writeText(detailText);
    } catch {
      // Ignore clipboard write failures in restricted environments.
    }
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1800);
  }, [detailText]);

  const activeLabel = copied ? copiedLabel : copyLabel;

  return (
    <div data-testid="agent-progress-step-detail" className={styles.stepDetailBox}>
      <pre className={styles.stepDetailCode}>{detailText}</pre>
      <button
        type="button"
        data-testid="agent-progress-step-copy"
        className={styles.copyBtn}
        onClick={handleCopy}
        aria-label={activeLabel}
        title={activeLabel}
      >
        {copied ? (
          <CheckIcon size={12} aria-hidden="true" />
        ) : (
          <CopyIcon size={12} aria-hidden="true" />
        )}
        <span>{activeLabel}</span>
      </button>
    </div>
  );
});

interface TraceStepRowProps {
  step: AgentProgressStep | AgentProgressSubStep;
  cancelledLabel: string;
  stepRunningLabel: string;
  stepFailedLabel: string;
  stepCompletedLabel: string;
  copyLabel: string;
  copiedLabel: string;
  formatStepAria: (label: string) => string;
  resolveVerb: (kind: AgentProgressStepKind, label: string) => string;
  compact?: boolean;
  defaultExpanded?: boolean;
}

const TraceStepRow = memo(function TraceStepRow({
  step,
  cancelledLabel,
  stepRunningLabel,
  stepFailedLabel,
  stepCompletedLabel,
  copyLabel,
  copiedLabel,
  formatStepAria,
  resolveVerb,
  compact = false,
  defaultExpanded = false,
}: TraceStepRowProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [primaryOverflows, setPrimaryOverflows] = useState(false);
  const [hasMeasuredOverflow, setHasMeasuredOverflow] = useState(false);
  const textGroupRef = useRef<HTMLSpanElement | null>(null);
  const primaryRef = useRef<HTMLSpanElement | null>(null);
  const indicator = resolveTraceStepIndicator(step.status);
  const formatted = useMemo(
    () => formatTraceStep(step, resolveVerb),
    [step, resolveVerb],
  );
  const hasDistinctDetail = Boolean(formatted.expandableDetail);

  const ssrFallbackOverflow =
    !hasMeasuredOverflow &&
    (defaultExpanded ||
      formatted.primary.length > LONG_STEP_PRIMARY_FALLBACK_LENGTH);
  const canExpand =
    hasDistinctDetail ||
    expanded ||
    (hasMeasuredOverflow ? primaryOverflows : ssrFallbackOverflow);
  const detailText = formatted.expandableDetail ?? formatted.primary;

  useIsomorphicLayoutEffect(() => {
    if (hasDistinctDetail) {
      setPrimaryOverflows(false);
      setHasMeasuredOverflow(false);
      return;
    }
    const textGroup = textGroupRef.current;
    const primary = primaryRef.current;
    if (!textGroup || !primary) return;

    const measure = () => {
      const groupRect = textGroup.getBoundingClientRect();
      const primaryRect = primary.getBoundingClientRect();
      const available = groupRect.right - primaryRect.left;
      const overflowPx = primary.scrollWidth - available;
      setHasMeasuredOverflow(true);
      setPrimaryOverflows((prev) =>
        prev ? overflowPx > -STEP_CHEVRON_HYSTERESIS_PX : overflowPx > 1,
      );
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(textGroup);
    return () => observer.disconnect();
  }, [hasDistinctDetail, canExpand, formatted.primary, formatted.verb]);

  const stepStatusText =
    indicator === 'running'
      ? stepRunningLabel
      : indicator === 'failed'
        ? stepFailedLabel
        : indicator === 'cancelled'
          ? cancelledLabel
          : stepCompletedLabel;

  const stepTitle = [
    formatted.expandableDetail || formatted.accessibleLabel,
    indicator === 'cancelled' ? cancelledLabel : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const rowContent = (
    <>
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
      <span ref={textGroupRef} className={styles.stepTextGroup}>
        {formatted.verb && (
          <span className={styles.stepVerb}>{formatted.verb}</span>
        )}
        <span ref={primaryRef} className={styles.stepPrimary}>
          {formatted.primary}
        </span>
        {!expanded && formatted.expandableDetail && (
          <span className={styles.stepInlinePreview}>
            {formatted.expandableDetail}
          </span>
        )}
      </span>
      {canExpand && (
        <span className={styles.stepChevron} aria-hidden="true">
          {expanded ? (
            <CaretDownIcon size={11} />
          ) : (
            <CaretRightIcon size={11} />
          )}
        </span>
      )}
    </>
  );

  return (
    <li
      className={compact ? styles.subStepItem : styles.stepItem}
      data-status={step.status}
      title={stepTitle}
    >
      {canExpand ? (
        <>
          <button
            type="button"
            data-testid="agent-progress-step-toggle"
            className={styles.stepRowBtn}
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
          >
            {rowContent}
            <span className="sr-only">
              {' — '}
              {formatStepAria(formatted.accessibleLabel)}
            </span>
          </button>
          {expanded && (
            <StepDetailBlock
              detailText={detailText}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
            />
          )}
        </>
      ) : (
        <div className={styles.stepRowStatic}>{rowContent}</div>
      )}
    </li>
  );
});

interface DelegationNarrativeRowProps {
  item: AgentProgressNarrativeItem;
  isCurrent: boolean;
  isExpanded: boolean;
  onToggleExpand: (id: string) => void;
  now: number;
  cardFinishedAt?: number;
  cancelledLabel: string;
  resultLabel: string;
  expandAria: string;
  stepRunningLabel: string;
  stepFailedLabel: string;
  stepCompletedLabel: string;
  copyLabel: string;
  copiedLabel: string;
  formatStepAria: (label: string) => string;
  resolveVerb: (kind: AgentProgressStepKind, label: string) => string;
  defaultExpandedSteps?: ReadonlySet<string>;
}

const DelegationNarrativeRow = memo(function DelegationNarrativeRow({
  item,
  isCurrent,
  isExpanded,
  onToggleExpand,
  now,
  cardFinishedAt,
  cancelledLabel,
  resultLabel,
  expandAria,
  stepRunningLabel,
  stepFailedLabel,
  stepCompletedLabel,
  copyLabel,
  copiedLabel,
  formatStepAria,
  resolveVerb,
  defaultExpandedSteps,
}: DelegationNarrativeRowProps) {
  const isRunning = item.status === 'running';
  const isCancelled = item.status === 'cancelled';
  const indicator = resolveTraceStepIndicator(item.status);
  const children = item.children ?? [];
  const resultSummary = item.resultSummary?.trim();
  const hasExpandable = children.length > 0 || Boolean(resultSummary);

  const trimmedAction = item.currentAction?.trim();
  const runningAction =
    isRunning && trimmedAction && trimmedAction !== item.text.trim()
      ? trimmedAction
      : undefined;

  let elapsedText: string | undefined;
  if (item.startedAt !== undefined) {
    const endTs = isRunning ? now : (item.finishedAt ?? cardFinishedAt);
    if (endTs !== undefined) {
      elapsedText = formatElapsed(Math.max(0, endTs - item.startedAt));
    }
  }

  const titleText = [
    item.text,
    item.actor,
    isCancelled ? cancelledLabel : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const delegationStatusText =
    indicator === 'running'
      ? stepRunningLabel
      : indicator === 'failed'
        ? stepFailedLabel
        : indicator === 'cancelled'
          ? cancelledLabel
          : stepCompletedLabel;

  const headerInner = (
    <span className={styles.delegationHeadRow}>
      <span className={styles.delegationLead}>
        <span className="sr-only">{delegationStatusText}: </span>
        <span className={styles.delegationGlyph} aria-hidden="true">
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
        <span className={styles.delegationContent}>
          <span className={styles.delegationTitleLine}>
            <span
              data-testid="agent-progress-delegation-actor"
              className={styles.delegationActor}
            >
              {item.actor}
            </span>
            {' '}
            <span className={styles.delegationTitle}>{item.text}</span>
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
          {runningAction && (
            <span
              data-testid="agent-progress-delegation-action"
              className={styles.delegationAction}
            >
              {' '}
              <span className={styles.delegationActionText}>{runningAction}</span>
            </span>
          )}
        </span>
      </span>
      {(elapsedText || hasExpandable) && (
        <span className={styles.delegationMeta}>
          {elapsedText && (
            <span className={styles.delegationElapsed}>{' '}{elapsedText}</span>
          )}
          {hasExpandable && (
            <span className={styles.delegationChevron} aria-hidden="true">
              {isExpanded ? (
                <CaretDownIcon size={12} />
              ) : (
                <CaretRightIcon size={12} />
              )}
            </span>
          )}
        </span>
      )}
    </span>
  );

  return (
    <li
      data-testid="agent-progress-narrative-item"
      data-narrative-kind="phase"
      data-status={item.status}
      data-current={isCurrent ? '' : undefined}
      className={styles.narrativeItem}
      title={titleText}
    >
      <div
        data-testid="agent-progress-delegation"
        data-status={item.status}
        data-expanded={isExpanded ? 'true' : 'false'}
        className={styles.delegation}
      >
        {hasExpandable ? (
          <button
            type="button"
            data-testid="agent-progress-delegation-toggle"
            className={styles.delegationToggle}
            onClick={() => onToggleExpand(item.id)}
            aria-expanded={isExpanded}
          >
            {headerInner}
            <span className="sr-only">
              {' — '}
              {expandAria}
            </span>
          </button>
        ) : (
          <div className={styles.delegationStatic}>{headerInner}</div>
        )}

        {isExpanded && hasExpandable && (
          <div
            data-testid="agent-progress-delegation-children"
            className={styles.delegationDrawer}
          >
            {children.length > 0 && (
              <ul className={styles.subStepList}>
                {children.map((child) => (
                  <TraceStepRow
                    key={child.id}
                    step={child}
                    cancelledLabel={cancelledLabel}
                    stepRunningLabel={stepRunningLabel}
                    stepFailedLabel={stepFailedLabel}
                    stepCompletedLabel={stepCompletedLabel}
                    copyLabel={copyLabel}
                    copiedLabel={copiedLabel}
                    formatStepAria={formatStepAria}
                    resolveVerb={resolveVerb}
                    compact
                    defaultExpanded={defaultExpandedSteps?.has(child.id) ?? false}
                  />
                ))}
              </ul>
            )}
            {resultSummary && (
              <div
                className={styles.resultBlock}
                data-status={item.status}
              >
                <span className={styles.resultLabel}>{resultLabel}</span>
                <span className={styles.resultText}>{resultSummary}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </li>
  );
});

interface StandardNarrativeRowProps {
  item: AgentProgressNarrativeItem;
  isCurrent: boolean;
  cancelledLabel: string;
  expandNarrativeAria: string;
  defaultExpanded?: boolean;
}

const StandardNarrativeRow = memo(function StandardNarrativeRow({
  item,
  isCurrent,
  cancelledLabel,
  expandNarrativeAria,
  defaultExpanded = false,
}: StandardNarrativeRowProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [textOverflows, setTextOverflows] = useState(false);
  const [hasMeasuredOverflow, setHasMeasuredOverflow] = useState(false);
  const bodyRef = useRef<HTMLSpanElement | null>(null);
  const isCancelled = item.status === 'cancelled';
  const trimmedFull = item.fullText?.trim();
  const hasDistinctFullText = Boolean(
    trimmedFull && trimmedFull !== item.text.trim(),
  );

  const ssrFallbackOverflow =
    !hasMeasuredOverflow &&
    (defaultExpanded || item.text.trim().length > LONG_NARRATIVE_LENGTH);
  const canExpandText =
    hasDistinctFullText ||
    expanded ||
    (hasMeasuredOverflow ? textOverflows : ssrFallbackOverflow);

  useIsomorphicLayoutEffect(() => {
    if (hasDistinctFullText) {
      setTextOverflows(false);
      setHasMeasuredOverflow(false);
      return;
    }
    if (expanded) return;
    const el = bodyRef.current;
    if (!el) return;

    const measure = () => {
      const cs = window.getComputedStyle(el);
      const parsedLineHeight = Number.parseFloat(cs.lineHeight);
      const fontSize = Number.parseFloat(cs.fontSize) || 13;
      const lineHeight = Number.isFinite(parsedLineHeight)
        ? parsedLineHeight
        : fontSize * 1.5;
      const maxTwoLineHeight = lineHeight * 2 + 3;
      setHasMeasuredOverflow(true);
      setTextOverflows((prev) =>
        prev
          ? el.scrollHeight > Math.max(el.clientHeight, lineHeight * 2) + 2
          : el.scrollHeight > maxTwoLineHeight,
      );
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasDistinctFullText, canExpandText, expanded, item.text, item.actor, isCancelled]);
  const displayedText =
    expanded && hasDistinctFullText ? trimmedFull! : item.text;

  const titleText = [
    item.text,
    item.actor,
    isCancelled ? cancelledLabel : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const textBody = (
    <span
      ref={bodyRef}
      className={
        expanded || !canExpandText
          ? styles.narrativeBodyExpanded
          : styles.narrativeBody
      }
    >
      <span className={styles.narrativeText}>{displayedText}</span>
      {item.actor && (
        <span className={styles.narrativeActor}> · {item.actor}</span>
      )}
      {isCancelled && (
        <span className={styles.narrativeStatus} data-status="cancelled">
          {' · '}
          {cancelledLabel}
        </span>
      )}
    </span>
  );

  return (
    <li
      data-testid="agent-progress-narrative-item"
      data-narrative-kind={item.kind}
      data-status={item.status}
      data-current={isCurrent ? '' : undefined}
      className={styles.narrativeItem}
      title={titleText}
    >
      {canExpandText ? (
        <button
          type="button"
          data-testid="agent-progress-narrative-toggle"
          className={styles.narrativeToggle}
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
        >
          {textBody}
          <span className="sr-only">
            {' — '}
            {expandNarrativeAria}
          </span>
          <span className={styles.narrativeChevron} aria-hidden="true">
            {expanded ? (
              <CaretDownIcon size={11} />
            ) : (
              <CaretRightIcon size={11} />
            )}
          </span>
        </button>
      ) : (
        <div className={styles.narrativeStatic}>{textBody}</div>
      )}
    </li>
  );
});

export interface AgentProgressDefaultExpanded {
  summary?: boolean;
  details?: boolean;
  delegations?: readonly string[];
  narrative?: readonly string[];
  steps?: readonly string[];
}

export interface AgentProgressCardProps {
  card: MessageCard;
  createdAt?: number;
  sessionId?: string;
  onOpenTerminal?: (sessionId: string) => void;
  hasContent?: boolean;
  defaultExpanded?: AgentProgressDefaultExpanded;
}

export const AgentProgressCard = memo(function AgentProgressCard({
  card,
  createdAt,
  sessionId,
  onOpenTerminal,
  hasContent = false,
  defaultExpanded,
}: AgentProgressCardProps) {
  const { t, i18n } = useTranslation(['agents', 'common']);
  const status = card.status;
  const isRunning = status === 'running';
  const isAbnormal = isAbnormalStatus(status);
  const progress = card.progress;
  const display = useMemo(() => deriveAgentProgressDisplay(card), [card, i18n.language]);
  const {
    steps,
    narrative,
    toolCount,
    delegationCount,
    hasTools,
    hasStructured,
    primaryText,
    tone,
    canExpandTrace,
    canExpandSummary,
  } = display;

  const hasFailedStep = useMemo(
    () => steps.some((step) => step.status === 'failed'),
    [steps],
  );
  const shouldAutoExpandFailure = isAbnormal && hasFailedStep;

  const [detailsExpanded, setDetailsExpanded] = useState(
    () => defaultExpanded?.details ?? shouldAutoExpandFailure,
  );
  const [summaryExpanded, setSummaryExpanded] = useState(
    () => defaultExpanded?.summary ?? shouldAutoExpandFailure,
  );
  const [expandedDelegations, setExpandedDelegations] = useState<
    Record<string, boolean>
  >(() =>
    Object.fromEntries(
      (defaultExpanded?.delegations ?? []).map((id) => [id, true]),
    ),
  );
  const [now, setNow] = useState(() => Date.now());

  const defaultExpandedStepSet = useMemo(
    () =>
      defaultExpanded?.steps?.length
        ? new Set(defaultExpanded.steps)
        : undefined,
    [defaultExpanded?.steps],
  );
  const defaultExpandedNarrativeSet = useMemo(
    () =>
      defaultExpanded?.narrative?.length
        ? new Set(defaultExpanded.narrative)
        : undefined,
    [defaultExpanded?.narrative],
  );

  const hasRunningClock =
    isRunning ||
    narrative.some(
      (item) => item.status === 'running' && item.startedAt !== undefined,
    );

  useEffect(() => {
    if (!hasRunningClock) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningClock]);

  // Settle drawer expansion cleanly when a live turn transitions to settled.
  const wasRunningRef = useRef(isRunning);
  useEffect(() => {
    if (wasRunningRef.current && !isRunning) {
      setDetailsExpanded(shouldAutoExpandFailure);
      setSummaryExpanded(shouldAutoExpandFailure);
    }
    wasRunningRef.current = isRunning;
  }, [isRunning, shouldAutoExpandFailure]);

  const toggleDelegation = useCallback((id: string) => {
    setExpandedDelegations((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const formatStepAria = useCallback(
    (label: string) =>
      t('agents:progress.trace.expandStepAria', 'Toggle step details: {label}', {
        label,
      }),
    [t],
  );

  const resolveVerb = useCallback(
    (kind: AgentProgressStepKind, label: string) =>
      stepVerb(kind, label, (key, defaultValue) => t(key, defaultValue)),
    [t],
  );

  // Pure text completed reply (0 tools, 0 narrative): render nothing.
  if (status === 'completed' && !hasStructured) {
    return null;
  }

  const cancelledLabel = t('agents:progress.status.cancelled', 'Cancelled');
  const resultLabel = t('agents:progress.delegation.resultLabel', 'Result');
  const expandNarrativeAria = t(
    'agents:progress.trace.expandNarrativeAria',
    'Toggle full note',
  );
  const copyLabel = t('agents:progress.trace.copyDetail', 'Copy details');
  const copiedLabel = t('agents:progress.trace.copiedDetail', 'Details copied');
  const stepRunningLabel = t('common:a11y.stepRunning', 'Running');
  const stepFailedLabel = t('common:a11y.stepFailed', 'Failed');
  const stepCompletedLabel = t('common:a11y.stepCompleted', 'Completed');

  const startedAt = card.startedAt ?? createdAt;
  const settledEndAt = card.finishedAt ?? progress?.updatedAt;
  const endedAt = isRunning ? now : settledEndAt;
  const elapsedText =
    startedAt && endedAt
      ? formatElapsed(Math.max(0, endedAt - startedAt))
      : undefined;

  const visibleNarrative = isRunning
    ? getSlidingNarrativeWindow(narrative, 4)
    : narrative;

  const hasRunningNarrativeItem = visibleNarrative.some(
    (item) => item.status === 'running',
  );

  const expandableDelegationIds = visibleNarrative
    .filter(
      (item) =>
        isDelegationNarrativeItem(item) &&
        ((item.children?.length ?? 0) > 0 || Boolean(item.resultSummary?.trim())),
    )
    .map((item) => item.id);

  const showNarrativeStream =
    (isRunning && visibleNarrative.length > 0) ||
    (!isRunning && summaryExpanded && visibleNarrative.length > 0);

  const showDetailsToggle =
    canExpandTrace &&
    (isRunning || (summaryExpanded && visibleNarrative.length > 0));

  const showTraceDrawer =
    canExpandTrace &&
    ((isRunning && detailsExpanded) ||
      (!isRunning &&
        summaryExpanded &&
        (visibleNarrative.length === 0 || detailsExpanded)));

  const showTerminalAction =
    status === 'timeout' && Boolean(sessionId && onOpenTerminal);

  const expandableSectionCount =
    expandableDelegationIds.length + (canExpandTrace ? 1 : 0);
  const canToggleAll =
    expandableDelegationIds.length > 0 &&
    expandableSectionCount >= 2 &&
    (isRunning || summaryExpanded);
  const allExpanded =
    canToggleAll &&
    expandableDelegationIds.every((id) => Boolean(expandedDelegations[id])) &&
    (!canExpandTrace || detailsExpanded);

  const handleToggleAll = () => {
    const next = !allExpanded;
    setExpandedDelegations((prev) => {
      const updated = { ...prev };
      for (const id of expandableDelegationIds) {
        updated[id] = next;
      }
      return updated;
    });
    if (canExpandTrace) {
      setDetailsExpanded(next);
    }
  };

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

  const isQuietSettledHeader = status === 'completed' && hasContent && !summaryExpanded;
  const settledMetaParts: string[] = [];
  if (status !== 'dispatch_failed') {
    if (!isQuietSettledHeader) {
      if (delegationCount > 0) {
        settledMetaParts.push(
          t(
            'agents:progress.trace.subtasksCount',
            '{count, plural, one {# subtask} other {# subtasks}}',
            { count: delegationCount },
          ),
        );
      } else if (hasTools && toolCount > 0) {
        settledMetaParts.push(
          t(
            'agents:progress.trace.toolsCount',
            '{count, plural, one {# tool} other {# tools}}',
            { count: toolCount },
          ),
        );
      }
    }
    if (elapsedText) {
      settledMetaParts.push(elapsedText);
    }
  }

  const headerHasActions = isRunning
    ? canToggleAll
    : canToggleAll || showTerminalAction;

  return (
    <div
      data-testid="agent-progress-card"
      className={styles.root}
      data-tone={tone}
      data-running={isRunning ? '' : undefined}
      data-compact={!hasContent ? '' : undefined}
      data-abnormal={isAbnormal ? '' : undefined}
    >
      {isRunning && <BorderBeam durationSec={8} sizePx={1.25} tone="accent" />}
      <span className="sr-only" role="status" aria-live="polite">
        {primaryText}
      </span>
      <div
        data-testid="agent-progress-header"
        className={styles.headerRow}
        data-has-actions={headerHasActions ? '' : undefined}
      >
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
              {delegationCount > 0 && (
                <span className={styles.headerMetaCount}>
                  {t(
                    'agents:progress.trace.subtasksCount',
                    '{count, plural, one {# subtask} other {# subtasks}}',
                    { count: delegationCount },
                  )}
                </span>
              )}
              {elapsedText && (
                <span className={styles.elapsedText}>{elapsedText}</span>
              )}
              {canToggleAll && (
                <button
                  type="button"
                  data-testid="agent-progress-expand-all"
                  className={styles.traceToggleBtn}
                  onClick={handleToggleAll}
                  aria-expanded={allExpanded}
                >
                  <span>
                    {allExpanded
                      ? t('agents:progress.trace.collapseAll', 'Collapse all')
                      : t('agents:progress.trace.expandAll', 'Expand all')}
                  </span>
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

            {(canToggleAll || showTerminalAction) && (
              <div className={styles.headerRight}>
                {canToggleAll && (
                  <button
                    type="button"
                    data-testid="agent-progress-expand-all"
                    className={styles.traceToggleBtn}
                    onClick={handleToggleAll}
                    aria-expanded={allExpanded}
                  >
                    <span>
                      {allExpanded
                        ? t('agents:progress.trace.collapseAll', 'Collapse all')
                        : t('agents:progress.trace.expandAll', 'Expand all')}
                    </span>
                  </button>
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
              </div>
            )}
          </>
        )}
      </div>

      {showNarrativeStream && (
        <ul data-testid="agent-progress-narrative" className={styles.narrativeList}>
          {visibleNarrative.map((item, idx) => {
            const isCurrent = isNarrativeItemCurrent(
              item,
              idx,
              visibleNarrative.length,
              isRunning,
              hasRunningNarrativeItem,
            );
            if (isDelegationNarrativeItem(item)) {
              return (
                <DelegationNarrativeRow
                  key={item.id}
                  item={item}
                  isCurrent={isCurrent}
                  isExpanded={Boolean(expandedDelegations[item.id])}
                  onToggleExpand={toggleDelegation}
                  now={now}
                  cardFinishedAt={settledEndAt}
                  cancelledLabel={cancelledLabel}
                  resultLabel={resultLabel}
                  expandAria={t(
                    'agents:progress.delegation.expandAria',
                    'Toggle subtask details: {actor}',
                    { actor: item.actor ?? '' },
                  )}
                  stepRunningLabel={stepRunningLabel}
                  stepFailedLabel={stepFailedLabel}
                  stepCompletedLabel={stepCompletedLabel}
                  copyLabel={copyLabel}
                  copiedLabel={copiedLabel}
                  formatStepAria={formatStepAria}
                  resolveVerb={resolveVerb}
                  defaultExpandedSteps={defaultExpandedStepSet}
                />
              );
            }
            return (
              <StandardNarrativeRow
                key={item.id}
                item={item}
                isCurrent={isCurrent}
                cancelledLabel={cancelledLabel}
                expandNarrativeAria={expandNarrativeAria}
                defaultExpanded={defaultExpandedNarrativeSet?.has(item.id) ?? false}
              />
            );
          })}
        </ul>
      )}

      {showDetailsToggle && (
        <div className={styles.detailsToggleRow}>
          <button
            type="button"
            data-testid="agent-progress-details-toggle"
            className={styles.detailsToggleBtn}
            onClick={() => setDetailsExpanded((prev) => !prev)}
            aria-expanded={detailsExpanded}
          >
            {detailsExpanded ? (
              <CaretDownIcon size={11} aria-hidden="true" className={styles.chevron} />
            ) : (
              <CaretRightIcon size={11} aria-hidden="true" className={styles.chevron} />
            )}
            <span>
              {t(
                'agents:progress.trace.detailsToggle',
                '{count, plural, one {Execution details · # step} other {Execution details · # steps}}',
                { count: steps.length },
              )}
            </span>
          </button>
        </div>
      )}

      {showTraceDrawer && (
        <ul data-testid="agent-progress-trace" className={styles.stepList}>
          {steps.map((step) => (
            <TraceStepRow
              key={step.id}
              step={step}
              cancelledLabel={cancelledLabel}
              stepRunningLabel={stepRunningLabel}
              stepFailedLabel={stepFailedLabel}
              stepCompletedLabel={stepCompletedLabel}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              formatStepAria={formatStepAria}
              resolveVerb={resolveVerb}
              defaultExpanded={defaultExpandedStepSet?.has(step.id) ?? false}
            />
          ))}
        </ul>
      )}
    </div>
  );
});
