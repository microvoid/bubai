import { memo, useEffect, useMemo, useState } from 'react';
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
      return '运行命令';
    case 'read':
      return '读取文件';
    case 'edit':
      return '修改文件';
    case 'search':
      return '搜索代码';
    case 'web':
      return '联网查询';
    case 'task':
      return '子任务';
    case 'thought':
      return '思考';
    case 'phase':
      return '阶段';
    default: {
      const lower = label.toLowerCase();
      if (lower.includes('exec') || lower.includes('shell') || lower.includes('command')) {
        return '运行命令';
      }
      if (lower.includes('read') || lower.includes('open')) return '读取文件';
      if (lower.includes('edit') || lower.includes('write') || lower.includes('patch')) {
        return '修改文件';
      }
      if (lower.includes('search') || lower.includes('grep') || lower.includes('find')) {
        return '搜索代码';
      }
      if (lower.includes('web') || lower.includes('fetch')) return '联网查询';
      return '调用工具';
    }
  }
}

function stepPreview(step: AgentProgressStep): string {
  const raw = (step.detail || step.label || '').trim();
  const stripped = raw
    .replace(/^(?:读取|编辑|修改|搜索|检索|调用|运行|执行)\s+/u, '')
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
      primaryText = '正在推进任务';
      tone = 'running';
    } else if (hasThoughtNarrative) {
      primaryText = '正在深入思考';
      tone = 'running';
    } else if (activeLabel && !isVerboseRawCommand(activeLabel)) {
      primaryText = activeLabel;
      tone = 'running';
    } else if (card.phase === 'connecting') {
      primaryText = '连接中';
      tone = 'connecting';
    } else {
      primaryText = '思考中';
      tone = 'running';
    }
  } else if (status === 'completed') {
    primaryText = hasTools ? '已完成' : '思考完成';
    tone = 'completed';
  } else if (status === 'dispatch_failed') {
    primaryText = '派发失败';
    tone = 'danger';
  } else if (status === 'failed') {
    primaryText = '执行失败';
    tone = 'danger';
  } else if (status === 'interrupted') {
    primaryText = '已中断';
    tone = 'warning';
  } else if (status === 'timeout') {
    primaryText = '响应超时';
    tone = 'warning';
  } else if (status === 'waiting_approval') {
    primaryText = '等待确认';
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
  const status = card.status;
  const isRunning = status === 'running';
  const progress = card.progress;
  const display = useMemo(() => deriveAgentProgressDisplay(card), [card]);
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

  useEffect(() => {
    if (!isRunning) {
      setTraceExpanded(false);
      setSummaryExpanded(false);
    }
  }, [isRunning]);

  if (status === 'completed' && !hasStructured) {
    return null;
  }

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
    settledMetaParts.push(`${toolCount} 次工具`);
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
      <div data-testid="agent-progress-header" className={styles.headerRow}>
        {isRunning ? (
          <>
            <div className={styles.statusBarStatic}>
              {renderStatusGlyph()}
              <span className={styles.primaryLabel}>{primaryText}</span>
              {card.parallel && (
                <span className={styles.metaText}>
                  <span className={styles.metaSep} aria-hidden="true">·</span>
                  <span>并行会话</span>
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
                  <span>{`执行详情 · ${steps.length} 步`}</span>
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
                <span>查看终端</span>
              </button>
            )}
          </>
        )}
      </div>

      {showNarrativeStream && (
        <ul data-testid="agent-progress-narrative" className={styles.narrativeList}>
          {visibleNarrative.map((item, idx) => {
            const isCurrent =
              item.status === 'running' ||
              (isRunning &&
                !hasRunningNarrativeItem &&
                idx === visibleNarrative.length - 1);
            return (
              <li
                key={item.id}
                data-testid="agent-progress-narrative-item"
                data-narrative-kind={item.kind}
                data-status={item.status}
                data-current={isCurrent ? '' : undefined}
                className={styles.narrativeItem}
                title={item.actor ? `${item.text} · ${item.actor}` : item.text}
              >
                <span className={styles.narrativeBody}>
                  <span className={styles.narrativeText}>{item.text}</span>
                  {item.actor && (
                    <span className={styles.narrativeActor}> · {item.actor}</span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {showTraceDrawer && (
        <ul data-testid="agent-progress-trace" className={styles.stepList}>
          {steps.map((step) => (
            <li
              key={step.id}
              className={styles.stepItem}
              data-status={step.status}
              title={step.detail || step.label}
            >
              <span className={styles.stepMark} aria-hidden="true">
                {step.status === 'running' ? (
                  <span className={styles.stepLiveDot} />
                ) : step.status === 'failed' ? (
                  <XIcon size={12} />
                ) : (
                  <CheckIcon size={12} />
                )}
              </span>
              <span className={styles.stepVerb}>{stepVerb(step.kind, step.label)}</span>
              <span className={styles.stepDetail}>{stepPreview(step)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
