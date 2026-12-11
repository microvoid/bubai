import type {
  AgentProgressNarrativeItem,
  AgentProgressStep,
  AgentProgressStepKind,
  MessageCard,
} from '@bubai/chat-client';
import { buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useBuzzTheme } from '../theme/ThemeProvider';
import {
  deriveVisibleNarrative,
  getSlidingNarrativeWindow,
  hasStructuredProgress,
  isVerboseRawCommand,
} from './progressNarrative';

const TOGGLE_HIT_SLOP = { top: 14, bottom: 14, left: 10, right: 10 } as const;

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
  textColor,
  mutedColor,
  errorColor,
}: {
  item: AgentProgressNarrativeItem;
  isCurrent: boolean;
  cancelledLabel: string;
  textColor: string;
  mutedColor: string;
  errorColor: string;
}) {
  const isCancelled = item.status === 'cancelled';
  const isFailed = item.status === 'failed';
  const isActive = !isCancelled && (item.status === 'running' || isCurrent);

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

  return (
    <Text
      testID="agent-progress-narrative-item"
      numberOfLines={2}
      ellipsizeMode="tail"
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
      {item.text}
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
});

const TraceStepRow = memo(function TraceStepRow({
  step,
  textColor,
  mutedColor,
  errorColor,
  accentColor,
}: {
  step: AgentProgressStep;
  textColor: string;
  mutedColor: string;
  errorColor: string;
  accentColor: string;
}) {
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

  const showDetail = Boolean(
    step.detail && step.detail.trim() && step.detail.trim() !== step.label.trim(),
  );

  const dynamicStyles = useMemo(
    () => ({
      label: { color: stepColor },
      detail: { color: mutedColor },
      dot: { backgroundColor: accentColor },
    }),
    [accentColor, mutedColor, stepColor],
  );

  return (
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
          numberOfLines={1}
        >
          {step.label}
        </Text>
        {showDetail && (
          <Text
            style={[
              styles.stepDetail,
              isCancelled && styles.stepDetailCancelled,
              dynamicStyles.detail,
            ]}
            numberOfLines={1}
          >
            {step.detail}
          </Text>
        )}
      </View>
      {step.status === 'running' && (
        <View style={[styles.liveDot, dynamicStyles.dot]} />
      )}
    </View>
  );
});

export interface AgentProgressCardProps {
  card: MessageCard;
  textColor: string;
}

export const AgentProgressCard = memo(function AgentProgressCard({
  card,
  textColor,
}: AgentProgressCardProps) {
  const { t } = useTranslation();
  const { colors, accent } = useBuzzTheme();
  const isRunning = card.status === 'running';
  const progress = card.progress;

  const { steps, toolCount, hasTools, narrative, hasStructured, headerLabel } =
    useMemo(() => {
      const rawSteps: AgentProgressStep[] = progress?.steps ?? [];
      const filteredSteps = rawSteps.filter((s) => s.id !== 'queued');
      const removedQueued = rawSteps.length - filteredSteps.length;
      const rawToolCount = progress?.toolCount ?? rawSteps.length;
      const count = Math.max(
        0,
        rawToolCount - removedQueued,
        filteredSteps.length,
      );
      const visibleNarrative = deriveVisibleNarrative(progress);
      const structured = hasStructuredProgress(progress);
      const hasPhase = visibleNarrative.some((item) => item.kind === 'phase');
      const hasThought = visibleNarrative.some(
        (item) => item.kind === 'thought',
      );
      const rawActiveLabel = progress?.activeLabel?.trim();

      let label = t('agents:progress.status.completed');
      if (isRunning) {
        if (hasPhase) label = t('agents:progress.status.working');
        else if (hasThought) label = t('agents:progress.status.deepThinking');
        else if (rawActiveLabel && !isVerboseRawCommand(rawActiveLabel)) {
          label = rawActiveLabel;
        } else if (card.phase === 'connecting') {
          label = t('agents:progress.status.connecting');
        } else {
          label = t('agents:progress.status.thinking');
        }
      } else if (card.status === 'completed') {
        label =
          count > 0 || filteredSteps.length > 0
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
        steps: filteredSteps,
        toolCount: count,
        hasTools: count > 0 || filteredSteps.length > 0,
        narrative: visibleNarrative,
        hasStructured: structured,
        headerLabel: label,
      };
    }, [card.phase, card.status, isRunning, progress, t]);

  // Raw tool trace ALWAYS defaults to collapsed so mobile bubbles never explode with commands.
  const [traceExpanded, setTraceExpanded] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);

  useEffect(() => {
    if (!isRunning) {
      setTraceExpanded(false);
      setSummaryExpanded(false);
    }
  }, [isRunning]);

  const toggleTrace = useCallback(() => {
    setTraceExpanded((prev) => !prev);
  }, []);

  const toggleSummary = useCallback(() => {
    setSummaryExpanded((prev) => !prev);
  }, []);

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
  const cancelledLabel = t('agents:progress.status.cancelled', 'Cancelled');

  const showNarrative =
    (isRunning && visibleNarrative.length > 0) ||
    (!isRunning && summaryExpanded && visibleNarrative.length > 0);
  const showTrace =
    (isRunning && traceExpanded && steps.length > 0) ||
    (!isRunning && summaryExpanded && steps.length > 0);
  const canExpandSettled =
    card.status !== 'dispatch_failed' && (steps.length > 0 || narrative.length > 0);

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
              {Boolean(card.startedAt) && (
                <ElapsedTimer
                  startedAt={card.startedAt!}
                  finishedAt={card.finishedAt}
                  isRunning
                  color={mutedColor}
                />
              )}
              {steps.length > 0 && (
                <Pressable
                  testID="agent-progress-trace-toggle"
                  accessibilityRole="button"
                  accessibilityState={{ expanded: traceExpanded }}
                  hitSlop={TOGGLE_HIT_SLOP}
                  onPress={toggleTrace}
                  style={styles.toggleBtn}
                >
                  <Text
                    style={[
                      buzzTypography.caption,
                      styles.tabularNums,
                      dynamicStyles.mutedText,
                    ]}
                  >
                    {t('agents:progress.trace.toolsToggle', { count: toolCount })}
                  </Text>
                  <Ionicons
                    name={traceExpanded ? 'chevron-down' : 'chevron-forward'}
                    size={12}
                    color={mutedColor}
                  />
                </Pressable>
              )}
            </View>
          </>
        ) : (
          <Pressable
            testID={canExpandSettled ? 'agent-progress-trace-toggle' : undefined}
            accessibilityRole={canExpandSettled ? 'button' : undefined}
            accessibilityState={canExpandSettled ? { expanded: summaryExpanded } : undefined}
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
              {hasTools && card.status !== 'dispatch_failed'
                ? ` · ${t('agents:progress.trace.toolsCount', { count: toolCount })}`
                : ''}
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

      {/* Gemini-style vertical narrative stream */}
      {showNarrative && (
        <View
          testID="agent-progress-narrative"
          style={[styles.narrativeList, dynamicStyles.railBorder]}
        >
          {visibleNarrative.map((item, idx) => (
            <NarrativeLine
              key={item.id}
              item={item}
              isCurrent={
                item.status !== 'cancelled' &&
                (item.status === 'running' ||
                  (isRunning &&
                    !hasRunningNarrative &&
                    idx === visibleNarrative.length - 1))
              }
              cancelledLabel={cancelledLabel}
              textColor={textColor}
              mutedColor={mutedColor}
              errorColor={colors.error}
            />
          ))}
        </View>
      )}

      {/* Collapsible raw tool trace */}
      {showTrace && (
        <View
          testID="agent-progress-trace"
          style={[styles.stepList, dynamicStyles.railBorder]}
        >
          {steps.map((step) => (
            <TraceStepRow
              key={step.id}
              step={step}
              textColor={textColor}
              mutedColor={mutedColor}
              errorColor={colors.error}
              accentColor={accent.fill}
            />
          ))}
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
  toggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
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
    gap: 5,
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
  stepList: {
    marginLeft: 2,
    paddingLeft: 11,
    paddingVertical: 2,
    borderLeftWidth: 1.5,
    gap: 6,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  stepRowCancelled: {
    opacity: 0.68,
  },
  stepIcon: {
    opacity: 0.85,
  },
  stepTextCol: {
    flex: 1,
    gap: 1,
  },
  stepLabel: {
    fontWeight: '500',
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
  stepDetailCancelled: {
    opacity: 0.9,
  },
});
