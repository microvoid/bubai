import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentProgressSnapshot, AgentSchedule, AgentScheduleRun } from '@bubai/chat-client';
import {
  DotsThreeIcon,
  ListBulletsIcon,
  PencilSimpleIcon,
  PlayIcon,
  TrashIcon,
} from '../../design-system/icons';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { Switch } from '../../design-system/ui/Switch';
import {
  getActiveNarrativeText,
  isBareToolName,
  isVerboseRawCommand,
} from '../messages/progress-narrative';
import { useLocale } from '../../shared/i18n';
import {
  formatCompactCadence,
  formatCompactNextRun,
  getScheduleStatus,
} from './schedule-expression';
import { ScheduleRunsList } from './ScheduleRunsList';
import styles from './Schedules.module.css';

export interface ScheduleRowProps {
  schedule: AgentSchedule;
  liveProgress?: AgentProgressSnapshot | null;
  channelName?: string;
  channelTitle?: string;
  botName?: string;
  refreshSignal?: number;
  onSelectChannel?: (channelId: string) => void;
  onOpenMessage?: (channelId: string, messageId: string) => void;
  onToggle: (schedule: AgentSchedule, enabled: boolean) => Promise<void>;
  onRunNow: (schedule: AgentSchedule) => Promise<void>;
  onEdit: (schedule: AgentSchedule) => void;
  onDelete: (schedule: AgentSchedule) => Promise<void>;
  onLoadRuns: (scheduleId: string) => Promise<AgentScheduleRun[]>;
}

export function ScheduleRow({
  schedule,
  liveProgress,
  channelName,
  channelTitle,
  botName,
  refreshSignal = 0,
  onSelectChannel,
  onOpenMessage,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
  onLoadRuns,
}: ScheduleRowProps) {
  const { t } = useTranslation(['agents', 'common']);
  const { locale } = useLocale();
  const [busy, setBusy] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [showRuns, setShowRuns] = React.useState(false);
  const [runs, setRuns] = React.useState<AgentScheduleRun[]>([]);
  const [loadingRuns, setLoadingRuns] = React.useState(false);
  const [runsError, setRunsError] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);

  const fetchRuns = React.useCallback(async () => {
    setLoadingRuns(true);
    setRunsError(null);
    try {
      setRuns(await onLoadRuns(schedule.id));
    } catch (err) {
      setRunsError(err instanceof Error ? err.message : t('agents:schedule.row.loadFailed', 'Failed to load'));
    } finally {
      setLoadingRuns(false);
    }
  }, [onLoadRuns, schedule.id, t]);

  // Keep expanded run history in sync with WS updates, runCount changes, and status settlements
  React.useEffect(() => {
    if (!showRuns) return;
    void fetchRuns();
  }, [
    showRuns,
    fetchRuns,
    refreshSignal,
    schedule.runCount,
    schedule.lastRunAt,
    schedule.lastRunStatus,
    schedule.lastTurnId,
  ]);

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('agents:schedule.row.actionFailed', 'Action failed'));
    } finally {
      setBusy(false);
    }
  };

  const toggleRuns = () => {
    setShowRuns((prev) => !prev);
  };

  const handleRunNowClick = () =>
    void runAction(async () => {
      await onRunNow(schedule);
      setShowRuns(true);
      await fetchRuns();
    });

  const cadence = formatCompactCadence(schedule, locale);
  const status = getScheduleStatus(schedule, Date.now(), locale);
  const isRunning = status.kind === 'running';
  const effectiveProgress = isRunning ? (liveProgress ?? schedule.runningProgress ?? undefined) : undefined;
  const liveNarrative = isRunning
    ? effectiveProgress?.narrative?.some((item) => item.text.trim().length > 0)
      ? getActiveNarrativeText(effectiveProgress)
      : effectiveProgress?.activeLabel?.trim() &&
          !isBareToolName(effectiveProgress.activeLabel) &&
          !isVerboseRawCommand(effectiveProgress.activeLabel)
        ? effectiveProgress.activeLabel.trim()
        : getActiveNarrativeText(effectiveProgress)
    : undefined;
  const compactNext = schedule.enabled
    ? formatCompactNextRun(schedule.nextRunAt, schedule.timezone, new Date(), locale)
    : null;
  const primaryText = schedule.title?.trim() || schedule.prompt;

  const dotClass =
    status.kind === 'running'
      ? styles.dotRunning
      : status.kind === 'failing'
        ? styles.dotFailing
        : status.kind === 'expired'
          ? styles.dotExpired
          : status.kind === 'done'
            ? styles.dotDone
            : status.kind === 'paused'
              ? styles.dotPaused
              : styles.dotActive;

  const subtitleParts: string[] = [];
  if (status.kind === 'active') {
    if (compactNext) subtitleParts.push(compactNext);
  } else {
    subtitleParts.push(status.label);
  }
  subtitleParts.push(cadence);
  const subtitleText = subtitleParts.join(' · ');

  return (
    <div
      data-testid="schedule-row"
      data-schedule-id={schedule.id}
      data-schedule-status={status.kind}
      className={`${styles.item} ${isRunning ? styles.itemRunning : !schedule.enabled ? styles.itemPaused : ''} ${showRuns ? styles.itemExpanded : ''}`}
    >
      <div className={styles.rowMain}>
        <div className={styles.rowContent}>
          <button
            type="button"
            className={styles.rowToggleBtn}
            aria-expanded={showRuns}
            onClick={toggleRuns}
          >
            <span className={styles.rowTitle} title={schedule.prompt}>
              {primaryText}
            </span>
          </button>
          <div className={styles.rowMeta} title={subtitleText}>
            {isRunning ? (
              <>
                <span className={styles.statusRunningText}>{status.label}</span>
                <span aria-hidden="true"> · </span>
                <span>{cadence}</span>
              </>
            ) : (
              <span>{subtitleText}</span>
            )}
            {(channelTitle || channelName) && (
              <>
                <span aria-hidden="true"> · </span>
                {onSelectChannel ? (
                  <button
                    type="button"
                    className={styles.channelLink}
                    onClick={() => onSelectChannel(schedule.channelId)}
                  >
                    {channelTitle ?? `#${channelName}`}
                  </button>
                ) : (
                  <span>{channelTitle ?? `#${channelName}`}</span>
                )}
              </>
            )}
          </div>
          {liveNarrative && (
            <div className={styles.rowProgress} data-testid="schedule-live-progress" title={liveNarrative}>
              {liveNarrative}
            </div>
          )}
        </div>

        <div className={styles.rowRight}>
          {(status.kind === 'running' ||
            status.kind === 'failing' ||
            status.kind === 'expired' ||
            (status.kind === 'active' && Boolean(schedule.lastRunAt))) && (
            <span
              className={`${styles.statusDot} ${dotClass}`}
              aria-label={status.label}
              title={status.label}
            />
          )}
          <div className={styles.rowControls}>
            {(!isRunning || schedule.enabled) && (
              <div className={styles.cardSwitchWrap}>
                <Switch
                  checked={schedule.enabled}
                  disabled={busy}
                  aria-label={
                    schedule.enabled
                      ? t('agents:schedule.row.pauseAria', 'Pause schedule')
                      : t('agents:schedule.row.resumeAria', 'Resume schedule')
                  }
                  onCheckedChange={(checked) => void runAction(() => onToggle(schedule, checked))}
                />
              </div>
            )}
            <MenuRoot>
              <MenuTrigger
                render={
                  <IconButton
                    type="button"
                    size="sm"
                    disabled={busy}
                    aria-label={t('agents:schedule.row.actionsAria', 'Schedule actions')}
                    title={t('common:actions.more', 'More')}
                    icon={<DotsThreeIcon size={15} aria-hidden="true" />}
                  />
                }
              />
              <MenuPopup align="end" size="compact">
                <MenuItem onClick={handleRunNowClick}>
                  <MenuIcon>
                    <PlayIcon size={14} />
                  </MenuIcon>
                  {t('agents:schedule.row.runNow', 'Run now')}
                </MenuItem>
                <MenuItem onClick={toggleRuns}>
                  <MenuIcon>
                    <ListBulletsIcon size={14} />
                  </MenuIcon>
                  {showRuns
                    ? t('agents:schedule.row.hideRuns', 'Hide history')
                    : t('agents:schedule.row.showRuns', 'Run history')}
                </MenuItem>
                <MenuItem onClick={() => onEdit(schedule)}>
                  <MenuIcon>
                    <PencilSimpleIcon size={14} />
                  </MenuIcon>
                  {t('common:actions.edit', 'Edit')}
                </MenuItem>
                <MenuSeparator />
                <MenuItem tone="danger" onClick={() => setConfirmDelete(true)}>
                  <MenuIcon>
                    <TrashIcon size={14} />
                  </MenuIcon>
                  {t('common:actions.delete', 'Delete')}
                </MenuItem>
              </MenuPopup>
            </MenuRoot>
          </div>
        </div>
      </div>

      {actionError && (
        <div role="alert" className={styles.errorText}>
          {t('agents:schedule.row.actionFailedWithError', 'Action failed: {error}', { error: actionError })}
        </div>
      )}

      {showRuns && (
        <div className={styles.runsSection}>
          {schedule.title?.trim() && (
            <div className={styles.detailPrompt}>{schedule.prompt}</div>
          )}
          <div className={styles.runsHeader}>
            <span>
              {schedule.maxRuns !== null
                ? t('agents:schedule.row.runCountWithMax', 'Ran {count} / {max} times', {
                    count: schedule.runCount,
                    max: schedule.maxRuns,
                  })
                : t('agents:schedule.row.runCount', 'Ran {count} times', {
                    count: schedule.runCount,
                  })}
              {botName ? ` · @${botName}` : ''}
            </span>
            <button type="button" className={styles.runsCloseBtn} onClick={toggleRuns}>
              {t('agents:schedule.row.hideRuns', 'Hide history')}
            </button>
          </div>
          <ScheduleRunsList
            runs={runs}
            loading={loadingRuns}
            error={runsError}
            onRetry={() => void fetchRuns()}
            onOpenMessage={
              onOpenMessage
                ? (messageId) => onOpenMessage(schedule.channelId, messageId)
                : undefined
            }
          />
        </div>
      )}

      {confirmDelete && (
        <AlertDialog
          title={t('agents:schedule.row.deleteTitle', 'Delete schedule?')}
          description={t(
            'agents:schedule.row.deleteDescription',
            'Delete schedule "{name}"? It will no longer run.',
            { name: schedule.title || schedule.prompt.slice(0, 30) },
          )}
          pending={busy}
          onClose={() => setConfirmDelete(false)}
          actions={
            <>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    await onDelete(schedule);
                    setConfirmDelete(false);
                  })
                }
              >
                {t('agents:schedule.row.confirmDelete', 'Delete')}
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}
