import type {
  AgentProgressNarrativeItem,
  AgentProgressStep,
  AgentProgressStepKind,
  AgentProgressSubStep,
  MessageCard,
} from '@bubai/chat-client';
import { buzzRadii, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import {
  deriveVisibleNarrative,
  filterMeaningfulSteps,
  getSlidingNarrativeWindow,
  hasStructuredProgress,
  isBareToolName,
  isDelegationNarrativeItem,
  isVerboseRawCommand,
} from './progressNarrative';

const TOGGLE_HIT_SLOP = { top: 14, bottom: 14, left: 10, right: 10 } as const;
const ROW_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;
const LONG_NARRATIVE_THRESHOLD = 56;

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

function stepIconName(
  kind: AgentProgressStepKind,
): keyof typeof Ionicons.glyphMap {
  switch (kind) {
    case 'read':
      return 'book-outline';
    case 'shell':
      return 'code-slash-outline';
    case 'task':
      return 'checkbox-outline';
    case 'search':
      return 'search-outline';
    case 'edit':
      return 'create-outline';
    case 'web':
      return 'globe-outline';
    case 'thought':
      return 'sparkles-outline';
    case 'phase':
      return 'flag-outline';
    default:
      return 'construct-outline';
  }
}

function resolveStepVerb(
  kind: AgentProgressStepKind,
  label: string,
  tr: (key: string) => string,
): string {
  switch (kind) {
    case 'shell':
      return tr('agents:progress.verbs.shell');
    case 'read':
      return tr('agents:progress.verbs.read');
    case 'edit':
      return tr('agents:progress.verbs.edit');
    case 'search':
      return tr('agents:progress.verbs.search');
    case 'web':
      return tr('agents:progress.verbs.web');
    case 'task':
      return tr('agents:progress.verbs.task');
    case 'thought':
      return tr('agents:progress.verbs.thought');
    case 'phase':
      return tr('agents:progress.verbs.phase');
    default: {
      const lower = label.toLowerCase();
      if (lower.includes('exec') || lower.includes('shell') || lower.includes('command')) {
        return tr('agents:progress.verbs.shell');
      }
      if (lower.includes('read') || lower.includes('open')) {
        return tr('agents:progress.verbs.read');
      }
      if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) {
        return tr('agents:progress.verbs.edit');
      }
      if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
        return tr('agents:progress.verbs.search');
      }
      if (lower.includes('web') || lower.includes('fetch')) {
        return tr('agents:progress.verbs.web');
      }
      return tr('agents:progress.verbs.tool');
    }
  }
}

function formatStepDisplayLabel(
  step: Pick<AgentProgressStep, 'kind' | 'label' | 'detail'>,
  tr: (key: string) => string,
): string {
  const rawLabel = step.label?.trim() ?? '';
  if (!rawLabel || isBareToolName(rawLabel) || rawLabel.toLowerCase() === 'tool') {
    return resolveStepVerb(step.kind, rawLabel, tr);
  }
  return rawLabel;
}

const ElapsedTimer = memo(function ElapsedTimer({
  startedAt,
  finishedAt,
  isRunning,
  prefix = '',
  color,
}: {
  startedAt: number;
  finishedAt?: number;
  isRunning: boolean;
  prefix?: string;
  color: string;
}) {
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!isRunning || finishedAt != null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, finishedAt, isRunning]);

  const textStyle = useMemo(() => ({ color }), [color]);
  const elapsed = formatElapsed(Math.max(0, (finishedAt ?? now) - startedAt));
  return (
    <Text style={[buzzTypography.caption, styles.tabularNums, textStyle]}>
      {`${prefix}${elapsed}`}
    </Text>
  );
});

const NarrativeLine = memo(function NarrativeLine({
  item,
  isCurrent,
  cancelledLabel,
  expandNarrativeAria,
  textColor,
  mutedColor,
  errorColor,
}: {
  item: AgentProgressNarrativeItem;
  isCurrent: boolean;
  cancelledLabel: string;
  expandNarrativeAria: string;
  textColor: string;
  mutedColor: string;
  errorColor: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isCancelled = item.status === 'cancelled';
  const isFailed = item.status === 'failed';
  const isActive = !isCancelled && (item.status === 'running' || isCurrent);

  const fullText = item.fullText?.trim();
  const hasLongContent =
    Boolean(fullText && fullText !== item.text.trim()) ||
    item.text.trim().length > LONG_NARRATIVE_THRESHOLD;

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const dynamicStyles = useMemo(
    () => ({
      text: {
        color: isCancelled
          ? mutedColor
          : isFailed
            ? errorColor
            : isActive
              ? textColor
              : mutedColor,
      },
      actor: { color: mutedColor },
    }),
    [errorColor, isActive, isCancelled, isFailed, mutedColor, textColor],
  );

  const displayedText = expanded && fullText ? fullText : item.text;
  const textNode = (
    <Text
      testID="agent-progress-narrative-item"
      numberOfLines={expanded ? undefined : 2}
      ellipsizeMode="tail"
      selectable={expanded}
      style={[
        buzzTypography.bodySmall,
        styles.narrativeText,
        isCancelled
          ? styles.narrativeTextCancelled
          : isFailed
            ? isCurrent
              ? styles.narrativeTextFailedCurrent
              : styles.narrativeTextFailedPast
            : isActive
              ? styles.narrativeTextCurrent
              : styles.narrativeTextPast,
        dynamicStyles.text,
      ]}
    >
      {displayedText}
      {Boolean(item.actor) && (
        <Text
          style={[
            styles.narrativeActor,
            isCancelled && styles.narrativeActorCancelled,
            dynamicStyles.actor,
          ]}
        >
          {` · ${item.actor}`}
        </Text>
      )}
      {isCancelled && (
        <Text style={[styles.narrativeStatusCancelled, dynamicStyles.actor]}>
          {` · ${cancelledLabel}`}
        </Text>
      )}
    </Text>
  );

  if (!hasLongContent) {
    return textNode;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={expandNarrativeAria}
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onPress={toggleExpanded}
    >
      {textNode}
    </Pressable>
  );
});

const DelegationSubStepRow = memo(function DelegationSubStepRow({
  child,
  displayLabel,
  expandStepAria,
  textColor,
  mutedColor,
  errorColor,
  accentColor,
  detailBg,
}: {
  child: AgentProgressSubStep;
  displayLabel: string;
  expandStepAria: string;
  textColor: string;
  mutedColor: string;
  errorColor: string;
  accentColor: string;
  detailBg: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isCancelled = child.status === 'cancelled';
  const stepColor = isCancelled
    ? mutedColor
    : child.status === 'failed'
      ? errorColor
      : child.status === 'running'
        ? textColor
        : mutedColor;
  const iconName: keyof typeof Ionicons.glyphMap = isCancelled
    ? 'stop-circle-outline'
    : stepIconName(child.kind);
  const detailText = child.detail?.trim() ?? '';
  const hasDetail = Boolean(
    detailText &&
      detailText !== child.label.trim() &&
      detailText !== displayLabel &&
      !isBareToolName(detailText),
  );

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const dynamicStyles = useMemo(
    () => ({
      label: { color: stepColor },
      detail: { color: mutedColor },
      detailBox: { backgroundColor: detailBg },
      dot: { backgroundColor: accentColor },
    }),
    [accentColor, detailBg, mutedColor, stepColor],
  );

  const content = (
    <View style={[styles.subStepRow, isCancelled && styles.stepRowCancelled]}>
      <Ionicons
        name={iconName}
        size={12}
        color={stepColor}
        style={styles.subStepIcon}
      />
      <View style={styles.stepTextCol}>
        <Text
          style={[
            buzzTypography.caption,
            styles.subStepLabel,
            isCancelled && styles.stepLabelCancelled,
            dynamicStyles.label,
          ]}
          numberOfLines={expanded ? undefined : 1}
        >
          {displayLabel}
        </Text>
        {hasDetail &&
          (expanded ? (
            <View style={[styles.detailExpandedBox, dynamicStyles.detailBox]}>
              <Text selectable style={[styles.stepDetailExpanded, dynamicStyles.detail]}>
                {detailText}
              </Text>
            </View>
          ) : (
            <Text
              style={[
                styles.stepDetail,
                isCancelled && styles.stepDetailCancelled,
                dynamicStyles.detail,
              ]}
              numberOfLines={1}
            >
              {detailText}
            </Text>
          ))}
      </View>
      {child.status === 'running' ? (
        <View style={[styles.liveDot, dynamicStyles.dot]} />
      ) : hasDetail ? (
        <Ionicons
          name={expanded ? 'chevron-down' : 'chevron-forward'}
          size={11}
          color={mutedColor}
          style={styles.stepChevron}
        />
      ) : null}
    </View>
  );

  if (!hasDetail) return content;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={expandStepAria}
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onPress={toggleExpanded}
    >
      {content}
    </Pressable>
  );
});

const DelegationLine = memo(function DelegationLine({
  item,
  isCurrent,
  cancelledLabel,
  runningFallback,
  resultLabel,
  expandAria,
  resolveStepLabel,
  formatStepAria,
  textColor,
  mutedColor,
  errorColor,
  accentColor,
  pillBg,
  detailBg,
  railBorderColor,
}: {
  item: AgentProgressNarrativeItem;
  isCurrent: boolean;
  cancelledLabel: string;
  runningFallback: string;
  resultLabel: string;
  expandAria: string;
  resolveStepLabel: (step: Pick<AgentProgressStep, 'kind' | 'label' | 'detail'>) => string;
  formatStepAria: (label: string) => string;
  textColor: string;
  mutedColor: string;
  errorColor: string;
  accentColor: string;
  pillBg: string;
  detailBg: string;
  railBorderColor: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isRunning = item.status === 'running';
  const isCancelled = item.status === 'cancelled';
  const isFailed = item.status === 'failed';
  const isActive = !isCancelled && (isRunning || isCurrent);

  const children = item.children ?? [];
  const resultSummary = item.resultSummary?.trim();
  const hasExpandable = children.length > 0 || Boolean(resultSummary);
  const subtitle = isRunning
    ? item.currentAction?.trim() || runningFallback
    : undefined;

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const dynamicStyles = useMemo(
    () => ({
      actorPill: { backgroundColor: pillBg },
      actorText: {
        color: isFailed ? errorColor : isActive ? textColor : mutedColor,
      },
      titleText: {
        color: isCancelled
          ? mutedColor
          : isFailed
            ? errorColor
            : isActive
              ? textColor
              : mutedColor,
      },
      muted: { color: mutedColor },
      dot: { backgroundColor: isFailed ? errorColor : accentColor },
      nestedRail: { borderLeftColor: railBorderColor },
      resultBox: { backgroundColor: detailBg },
      resultText: { color: isFailed ? errorColor : textColor },
    }),
    [
      accentColor,
      detailBg,
      errorColor,
      isActive,
      isCancelled,
      isFailed,
      mutedColor,
      pillBg,
      railBorderColor,
      textColor,
    ],
  );

  const headerRow = (
    <View style={styles.delegationHeaderRow}>
      <View style={styles.delegationMain}>
        <View style={styles.delegationTitleLine}>
          <View style={[styles.actorPill, dynamicStyles.actorPill]}>
            {isRunning && <View style={[styles.actorDot, dynamicStyles.dot]} />}
            <Text
              numberOfLines={1}
              style={[buzzTypography.micro, styles.actorPillText, dynamicStyles.actorText]}
            >
              {item.actor}
            </Text>
          </View>
          <Text
            testID="agent-progress-narrative-item"
            numberOfLines={expanded ? undefined : 2}
            ellipsizeMode="tail"
            style={[
              buzzTypography.bodySmall,
              styles.delegationTitle,
              isCancelled
                ? styles.narrativeTextCancelled
                : isFailed
                  ? isCurrent
                    ? styles.narrativeTextFailedCurrent
                    : styles.narrativeTextFailedPast
                  : isActive
                    ? styles.narrativeTextCurrent
                    : styles.narrativeTextPast,
              dynamicStyles.titleText,
            ]}
          >
            {item.text}
            {isCancelled && (
              <Text style={[styles.narrativeStatusCancelled, dynamicStyles.muted]}>
                {` · ${cancelledLabel}`}
              </Text>
            )}
          </Text>
        </View>
        {Boolean(subtitle) && (
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={[buzzTypography.caption, styles.delegationSubtitle, dynamicStyles.muted]}
          >
            {subtitle}
          </Text>
        )}
      </View>

      <View style={styles.delegationMeta}>
        {item.startedAt !== undefined && (
          <ElapsedTimer
            startedAt={item.startedAt}
            finishedAt={item.finishedAt}
            isRunning={isRunning}
            color={mutedColor}
          />
        )}
        {hasExpandable && (
          <Ionicons
            name={expanded ? 'chevron-down' : 'chevron-forward'}
            size={12}
            color={mutedColor}
          />
        )}
      </View>
    </View>
  );

  return (
    <View style={styles.delegationBlock}>
      {hasExpandable ? (
        <Pressable
          testID="agent-progress-delegation-toggle"
          accessibilityRole="button"
          accessibilityLabel={expandAria}
          accessibilityState={{ expanded }}
          hitSlop={ROW_HIT_SLOP}
          onPress={toggleExpanded}
        >
          {headerRow}
        </Pressable>
      ) : (
        headerRow
      )}

      {expanded && hasExpandable && (
        <View
          testID="agent-progress-delegation-details"
          style={[styles.delegationDrawer, dynamicStyles.nestedRail]}
        >
          {children.map((child) => {
            const childLabel = resolveStepLabel(child);
            return (
              <DelegationSubStepRow
                key={child.id}
                child={child}
                displayLabel={childLabel}
                expandStepAria={formatStepAria(childLabel)}
                textColor={textColor}
                mutedColor={mutedColor}
                errorColor={errorColor}
                accentColor={accentColor}
                detailBg={detailBg}
              />
            );
          })}
          {Boolean(resultSummary) && (
            <View style={[styles.resultBox, dynamicStyles.resultBox]}>
              <Text
                style={[buzzTypography.micro, styles.resultLabel, dynamicStyles.muted]}
              >
                {resultLabel}
              </Text>
              <Text
                selectable
                style={[buzzTypography.caption, styles.resultText, dynamicStyles.resultText]}
              >
                {resultSummary}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
});

const TraceStepRow = memo(function TraceStepRow({
  step,
  displayLabel,
  expandStepAria,
  textColor,
  mutedColor,
  errorColor,
  accentColor,
  detailBg,
}: {
  step: AgentProgressStep;
  displayLabel: string;
  expandStepAria: string;
  textColor: string;
  mutedColor: string;
  errorColor: string;
  accentColor: string;
  detailBg: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isCancelled = step.status === 'cancelled';
  const stepColor = isCancelled
    ? mutedColor
    : step.status === 'failed'
      ? errorColor
      : step.status === 'running'
        ? textColor
        : mutedColor;
  const iconName: keyof typeof Ionicons.glyphMap = isCancelled
    ? 'stop-circle-outline'
    : stepIconName(step.kind);

  const detailText = step.detail?.trim() ?? '';
  const showDetail = Boolean(
    detailText &&
      detailText !== step.label.trim() &&
      detailText !== displayLabel &&
      !isBareToolName(detailText),
  );

  const toggleExpanded = useCallback(() => {
    setExpanded((prev) => !prev);
  }, []);

  const dynamicStyles = useMemo(
    () => ({
      label: { color: stepColor },
      detail: { color: mutedColor },
      detailBox: { backgroundColor: detailBg },
      dot: { backgroundColor: accentColor },
    }),
    [accentColor, detailBg, mutedColor, stepColor],
  );

  const row = (
    <View style={[styles.stepRow, isCancelled && styles.stepRowCancelled]}>
      <Ionicons
        name={iconName}
        size={13}
        color={stepColor}
        style={styles.stepIcon}
      />
      <View style={styles.stepTextCol}>
        <Text
          style={[
            buzzTypography.caption,
            styles.stepLabel,
            isCancelled && styles.stepLabelCancelled,
            dynamicStyles.label,
          ]}
          numberOfLines={expanded ? undefined : 1}
        >
          {displayLabel}
        </Text>
        {showDetail &&
          (expanded ? (
            <View style={[styles.detailExpandedBox, dynamicStyles.detailBox]}>
              <Text selectable style={[styles.stepDetailExpanded, dynamicStyles.detail]}>
                {detailText}
              </Text>
            </View>
          ) : (
            <Text
              style={[
                styles.stepDetail,
                isCancelled && styles.stepDetailCancelled,
                dynamicStyles.detail,
              ]}
              numberOfLines={1}
            >
              {detailText}
            </Text>
          ))}
      </View>
      {step.status === 'running' ? (
        <View style={[styles.liveDot, dynamicStyles.dot]} />
      ) : showDetail ? (
        <Ionicons
          name={expanded ? 'chevron-down' : 'chevron-forward'}
          size={11}
          color={mutedColor}
          style={styles.stepChevron}
        />
      ) : null}
    </View>
  );

  if (!showDetail) return row;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={expandStepAria}
      accessibilityState={{ expanded }}
      hitSlop={ROW_HIT_SLOP}
      onPress={toggleExpanded}
    >
      {row}
    </Pressable>
  );
});

export interface AgentProgressCardProps {
  card: MessageCard;
  textColor: string;
  hasContent?: boolean;
}

export const AgentProgressCard = memo(function AgentProgressCard({
  card,
  textColor,
  hasContent = false,
}: AgentProgressCardProps) {
  const { t, i18n } = useTranslation();
  const { colors, accent } = useBuzzTheme();
  const isRunning = card.status === 'running';
  const progress = card.progress;

  const {
    steps,
    toolCount,
    subtaskCount,
    hasMeaningfulSteps,
    narrative,
    hasStructured,
    headerLabel,
  } = useMemo(() => {
    const rawSteps: AgentProgressStep[] = progress?.steps ?? [];
    const meaningfulSteps = filterMeaningfulSteps(rawSteps);
    const visibleNarrative = deriveVisibleNarrative(progress);
    const structured = hasStructuredProgress(progress);
    const delegations = visibleNarrative.filter(isDelegationNarrativeItem).length;
    const hasNativeNarrative = Boolean(progress?.narrative && progress.narrative.length > 0);
    const legacyToolCount =
      !hasNativeNarrative && rawSteps.length === 0 && (progress?.toolCount ?? 0) > 0
        ? progress!.toolCount
        : 0;
    const count = meaningfulSteps.length > 0 ? meaningfulSteps.length : legacyToolCount;

    const hasPhase = visibleNarrative.some((item) => item.kind === 'phase');
    const hasThought = visibleNarrative.some((item) => item.kind === 'thought');
    const rawActiveLabel = progress?.activeLabel?.trim();

    let label = t('agents:progress.status.completed');
    if (isRunning) {
      if (hasPhase) label = t('agents:progress.status.working');
      else if (hasThought) label = t('agents:progress.status.deepThinking');
      else if (
        rawActiveLabel &&
        !isVerboseRawCommand(rawActiveLabel) &&
        !isBareToolName(rawActiveLabel)
      ) {
        label = rawActiveLabel;
      } else if (card.phase === 'connecting') {
        label = t('agents:progress.status.connecting');
      } else {
        label = t('agents:progress.status.thinking');
      }
    } else if (card.status === 'completed') {
      label =
        delegations > 0 || count > 0
          ? t('agents:progress.status.completed')
          : t('agents:progress.status.thoughtCompleted');
    } else if (card.status === 'dispatch_failed') {
      label = t('agents:progress.status.dispatchFailed');
    } else if (card.status === 'failed') {
      label = t('agents:progress.status.failed');
    } else if (card.status === 'interrupted') {
      label = t('agents:progress.status.interrupted');
    } else if (card.status === 'timeout') {
      label = t('agents:progress.status.timeout');
    } else if (card.status === 'waiting_approval') {
      label = t('agents:progress.status.waitingApproval');
    }

    return {
      steps: meaningfulSteps,
      toolCount: count,
      subtaskCount: delegations,
      hasMeaningfulSteps: meaningfulSteps.length > 0,
      narrative: visibleNarrative,
      hasStructured: structured,
      headerLabel: label,
    };
  }, [card.phase, card.status, i18n.language, isRunning, progress, t]);

  // Execution details ALWAYS default to collapsed so mobile bubbles stay calm.
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  useEffect(() => {
    if (!isRunning) {
      setDetailsExpanded(false);
      setSummaryExpanded(false);
    }
  }, [isRunning]);

  const toggleDetails = useCallback(() => {
    setDetailsExpanded((prev) => !prev);
  }, []);

  const toggleSummary = useCallback(() => {
    setSummaryExpanded((prev) => !prev);
  }, []);

  const formatStepAria = useCallback(
    (label: string) => t('agents:progress.trace.expandStepAria', { label }),
    [t],
  );

  const resolveStepLabel = useCallback(
    (step: Pick<AgentProgressStep, 'kind' | 'label' | 'detail'>) =>
      formatStepDisplayLabel(step, (key) => t(key)),
    [t],
  );

  const isAbnormal =
    card.status === 'failed' ||
    card.status === 'interrupted' ||
    card.status === 'timeout' ||
    card.status === 'dispatch_failed';

  const mutedColor = colors.onSurfaceVariant;
  const headerColor =
    card.status === 'failed' || card.status === 'dispatch_failed'
      ? colors.error
      : isRunning
        ? textColor
        : mutedColor;
  const subtleSurface = colors.surfaceContainerHigh;

  const dynamicStyles = useMemo(
    () => ({
      dot: {
        backgroundColor:
          card.status === 'failed' || card.status === 'dispatch_failed'
            ? colors.error
            : accent.fill,
      },
      headerText: { color: headerColor },
      mutedText: { color: mutedColor },
      errorText: { color: colors.error },
      railBorder: { borderLeftColor: colors.outlineVariant },
    }),
    [
      accent.fill,
      card.status,
      colors.error,
      colors.outlineVariant,
      headerColor,
      mutedColor,
    ],
  );

  if (!isRunning && !isAbnormal && !hasStructured) {
    return null;
  }

  const visibleNarrative = isRunning
    ? getSlidingNarrativeWindow(narrative, 4)
    : narrative;
  const hasRunningNarrative = visibleNarrative.some(
    (item) => item.status === 'running',
  );
  const cancelledLabel = t('agents:progress.status.cancelled');
  const runningFallback = t('agents:progress.delegation.runningFallback');
  const resultLabel = t('agents:progress.delegation.resultLabel');
  const expandNarrativeAria = t('agents:progress.trace.expandNarrativeAria');

  const showNarrative =
    (isRunning && visibleNarrative.length > 0) ||
    (!isRunning && summaryExpanded && visibleNarrative.length > 0);
  const showDetailsToggle =
    hasMeaningfulSteps &&
    (isRunning || (summaryExpanded && visibleNarrative.length > 0));
  const showTrace =
    hasMeaningfulSteps &&
    ((isRunning && detailsExpanded) ||
      (!isRunning &&
        summaryExpanded &&
        (visibleNarrative.length === 0 || detailsExpanded)));
  const canExpandSettled =
    card.status !== 'dispatch_failed' &&
    (hasMeaningfulSteps || narrative.length > 0);

  const isQuietSettledHeader =
    card.status === 'completed' && hasContent && !summaryExpanded;
  const settledMetaSuffix =
    card.status === 'dispatch_failed' || isQuietSettledHeader
      ? ''
      : subtaskCount > 0
        ? ` · ${t('agents:progress.trace.subtasksCount', { count: subtaskCount })}`
        : toolCount > 0
          ? ` · ${t('agents:progress.trace.toolsCount', { count: toolCount })}`
          : '';

  return (
    <View
      testID="agent-progress-card"
      style={[styles.root, isRunning && styles.rootRunning]}
    >
      {/* Top Status Header */}
      <View
        testID="agent-progress-header"
        accessibilityLiveRegion={isRunning ? 'polite' : 'none'}
        style={styles.headerRow}
      >
        {isRunning ? (
          <>
            <View style={styles.headerLeft}>
              <View style={[styles.liveDot, dynamicStyles.dot]} />
              <Text
                style={[
                  buzzTypography.bodySmall,
                  styles.statusText,
                  dynamicStyles.headerText,
                ]}
                numberOfLines={1}
              >
                {headerLabel}
                {card.parallel
                  ? ` · ${t('agents:progress.trace.parallelShort')}`
                  : ''}
              </Text>
            </View>
            <View style={styles.headerRight}>
              {subtaskCount > 0 && (
                <Text
                  style={[
                    buzzTypography.caption,
                    styles.tabularNums,
                    dynamicStyles.mutedText,
                  ]}
                >
                  {t('agents:progress.trace.subtasksCount', {
                    count: subtaskCount,
                  })}
                </Text>
              )}
              {Boolean(card.startedAt) && (
                <ElapsedTimer
                  startedAt={card.startedAt!}
                  finishedAt={card.finishedAt}
                  isRunning
                  color={mutedColor}
                />
              )}
            </View>
          </>
        ) : (
          <Pressable
            testID={canExpandSettled ? 'agent-progress-trace-toggle' : undefined}
            accessibilityRole={canExpandSettled ? 'button' : undefined}
            accessibilityState={
              canExpandSettled ? { expanded: summaryExpanded } : undefined
            }
            disabled={!canExpandSettled}
            hitSlop={TOGGLE_HIT_SLOP}
            onPress={canExpandSettled ? toggleSummary : undefined}
            style={styles.settledHeaderBtn}
          >
            <Ionicons
              name={
                card.status === 'completed'
                  ? 'checkmark'
                  : isAbnormal
                    ? 'alert-circle-outline'
                    : 'time-outline'
              }
              size={14}
              color={headerColor}
            />
            <Text
              style={[
                buzzTypography.caption,
                styles.settledLabel,
                dynamicStyles.headerText,
              ]}
              numberOfLines={1}
            >
              {headerLabel}
              {settledMetaSuffix}
            </Text>
            {Boolean(card.startedAt) && card.status !== 'dispatch_failed' && (
              <ElapsedTimer
                startedAt={card.startedAt!}
                finishedAt={card.finishedAt ?? progress?.updatedAt}
                isRunning={false}
                prefix=" · "
                color={mutedColor}
              />
            )}
            {canExpandSettled && (
              <Ionicons
                name={summaryExpanded ? 'chevron-down' : 'chevron-forward'}
                size={13}
                color={mutedColor}
              />
            )}
          </Pressable>
        )}
      </View>

      {isAbnormal && Boolean(card.summary) && (
        <Text
          accessibilityLiveRegion="polite"
          style={[buzzTypography.bodySmall, dynamicStyles.errorText]}
        >
          {card.summary}
        </Text>
      )}

      {/* Vertical narrative & sub-agent delegation stream */}
      {showNarrative && (
        <View
          testID="agent-progress-narrative"
          style={[styles.narrativeList, dynamicStyles.railBorder]}
        >
          {visibleNarrative.map((item, idx) => {
            const isCurrent =
              item.status !== 'cancelled' &&
              (item.status === 'running' ||
                (isRunning &&
                  !hasRunningNarrative &&
                  idx === visibleNarrative.length - 1));
            if (isDelegationNarrativeItem(item)) {
              return (
                <DelegationLine
                  key={item.id}
                  item={item}
                  isCurrent={isCurrent}
                  cancelledLabel={cancelledLabel}
                  runningFallback={runningFallback}
                  resultLabel={resultLabel}
                  expandAria={t('agents:progress.delegation.expandAria', {
                    actor: item.actor ?? '',
                  })}
                  resolveStepLabel={resolveStepLabel}
                  formatStepAria={formatStepAria}
                  textColor={textColor}
                  mutedColor={mutedColor}
                  errorColor={colors.error}
                  accentColor={accent.fill}
                  pillBg={subtleSurface}
                  detailBg={subtleSurface}
                  railBorderColor={colors.outlineVariant}
                />
              );
            }
            return (
              <NarrativeLine
                key={item.id}
                item={item}
                isCurrent={isCurrent}
                cancelledLabel={cancelledLabel}
                expandNarrativeAria={expandNarrativeAria}
                textColor={textColor}
                mutedColor={mutedColor}
                errorColor={colors.error}
              />
            );
          })}
        </View>
      )}

      {/* Secondary collapsible execution details (only when high-signal steps exist) */}
      {showDetailsToggle && (
        <Pressable
          testID={isRunning ? 'agent-progress-trace-toggle' : 'agent-progress-details-toggle'}
          accessibilityRole="button"
          accessibilityState={{ expanded: detailsExpanded }}
          hitSlop={ROW_HIT_SLOP}
          onPress={toggleDetails}
          style={styles.detailsToggleBtn}
        >
          <Ionicons
            name={detailsExpanded ? 'chevron-down' : 'chevron-forward'}
            size={12}
            color={mutedColor}
          />
          <Text
            style={[
              buzzTypography.caption,
              styles.tabularNums,
              styles.detailsToggleText,
              dynamicStyles.mutedText,
            ]}
          >
            {t('agents:progress.trace.detailsToggle', { count: steps.length })}
          </Text>
        </Pressable>
      )}

      {/* High-signal step details list */}
      {showTrace && (
        <View
          testID="agent-progress-trace"
          style={[styles.stepList, dynamicStyles.railBorder]}
        >
          {steps.map((step) => {
            const stepLabel = resolveStepLabel(step);
            return (
              <TraceStepRow
                key={step.id}
                step={step}
                displayLabel={stepLabel}
                expandStepAria={formatStepAria(stepLabel)}
                textColor={textColor}
                mutedColor={mutedColor}
                errorColor={colors.error}
                accentColor={accent.fill}
                detailBg={subtleSurface}
              />
            );
          })}
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 7,
    marginBottom: 6,
  },
  rootRunning: {
    marginBottom: 2,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
  },
  statusText: {
    fontWeight: '500',
    flexShrink: 1,
  },
  settledHeaderBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  settledLabel: {
    fontWeight: '500',
    flexShrink: 1,
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  narrativeList: {
    marginLeft: 2,
    paddingLeft: 11,
    paddingVertical: 1,
    borderLeftWidth: 1.5,
    gap: 6,
  },
  narrativeText: {
    lineHeight: 19,
  },
  narrativeTextCurrent: {
    fontWeight: '500',
    opacity: 1,
  },
  narrativeTextPast: {
    fontWeight: '400',
    opacity: 0.65,
  },
  narrativeTextFailedCurrent: {
    fontWeight: '500',
    opacity: 0.94,
  },
  narrativeTextFailedPast: {
    fontWeight: '400',
    opacity: 0.56,
  },
  narrativeTextCancelled: {
    fontWeight: '400',
    opacity: 0.62,
  },
  narrativeActor: {
    fontWeight: '400',
    opacity: 0.8,
  },
  narrativeActorCancelled: {
    opacity: 0.88,
  },
  narrativeStatusCancelled: {
    fontWeight: '400',
    opacity: 0.92,
  },
  delegationBlock: {
    gap: 5,
  },
  delegationHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  delegationMain: {
    flex: 1,
    gap: 2,
  },
  delegationTitleLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    flexWrap: 'wrap',
    gap: 6,
  },
  actorPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: buzzRadii.xs,
    maxWidth: 140,
  },
  actorDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  actorPillText: {
    fontWeight: '600',
  },
  delegationTitle: {
    flexShrink: 1,
    lineHeight: 19,
  },
  delegationSubtitle: {
    opacity: 0.85,
  },
  delegationMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingTop: 2,
    flexShrink: 0,
  },
  delegationDrawer: {
    marginLeft: 4,
    paddingLeft: 10,
    paddingVertical: 2,
    borderLeftWidth: 1,
    gap: 5,
  },
  resultBox: {
    borderRadius: buzzRadii.xs,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 2,
  },
  resultLabel: {
    fontWeight: '600',
    opacity: 0.8,
  },
  resultText: {
    lineHeight: 17,
  },
  detailsToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    paddingVertical: 1,
  },
  detailsToggleText: {
    fontWeight: '500',
  },
  stepList: {
    marginLeft: 2,
    paddingLeft: 11,
    paddingVertical: 2,
    borderLeftWidth: 1.5,
    gap: 6,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
  },
  subStepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  stepRowCancelled: {
    opacity: 0.68,
  },
  stepIcon: {
    opacity: 0.85,
    marginTop: 2,
  },
  subStepIcon: {
    opacity: 0.8,
    marginTop: 2,
  },
  stepTextCol: {
    flex: 1,
    gap: 2,
  },
  stepLabel: {
    fontWeight: '500',
  },
  subStepLabel: {
    fontWeight: '400',
  },
  stepLabelCancelled: {
    fontWeight: '400',
  },
  stepDetail: {
    fontSize: 11,
    lineHeight: 15,
    opacity: 0.8,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
  },
  stepDetailExpanded: {
    fontSize: 11,
    lineHeight: 16,
    fontFamily: Platform.select({
      ios: 'Menlo',
      android: 'monospace',
      default: 'monospace',
    }),
  },
  detailExpandedBox: {
    borderRadius: buzzRadii.xs,
    paddingHorizontal: 7,
    paddingVertical: 4,
    marginTop: 2,
  },
  stepDetailCancelled: {
    opacity: 0.9,
  },
  stepChevron: {
    marginTop: 3,
    opacity: 0.75,
  },
});
