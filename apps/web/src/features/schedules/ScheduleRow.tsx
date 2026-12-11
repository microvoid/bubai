import * as React from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentSchedule, AgentScheduleRun } from '@bubai/chat-client';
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
  const compactNext = schedule.enabled
    ? formatCompactNextRun(schedule.nextRunAt, schedule.timezone, new Date(), locale)
    : null;
  const primaryText = schedule.title?.trim() || schedule.prompt;

  const dotClass =
    status.kind === 'failing'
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
    <div className={`${styles.item} ${!schedule.enabled ? styles.itemPaused : ''} ${showRuns ? styles.itemExpanded : ''}`}>
      <div
        className={styles.rowMain}
        role="button"
        tabIndex={0}
        aria-expanded={showRuns}
        onClick={toggleRuns}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleRuns();
          }
        }}
      >
        <div className={styles.rowContent}>
          <div className={styles.rowTitle} title={schedule.prompt}>
            {primaryText}
          </div>
          <div className={styles.rowMeta} title={subtitleText}>
            <span>{subtitleText}</span>
            {(channelTitle || channelName) && (
              <>
                <span> · </span>
                {onSelectChannel ? (
                  <button
                    type="button"
                    className={styles.channelLink}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectChannel(schedule.channelId);
                    }}
                  >
                    {channelTitle ?? `#${channelName}`}
                  </button>
                ) : (
                  <span>{channelTitle ?? `#${channelName}`}</span>
                )}
              </>
            )}
          </div>
        </div>

        <div
          className={styles.rowRight}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {(status.kind === 'failing' ||
            status.kind === 'expired' ||
            (status.kind === 'active' && Boolean(schedule.lastRunAt))) && (
            <span
              className={`${styles.statusDot} ${dotClass}`}
              aria-label={status.label}
              title={status.label}
            />
          )}
          <div className={styles.rowControls}>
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
