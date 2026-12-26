import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../schedules/Schedules.module.css';

export interface ChannelRunningSchedulesButtonProps {
  runningCount: number;
  summaryTitle?: string;
  open: boolean;
  onToggle: () => void;
  ref?: Ref<HTMLButtonElement>;
}

export function ChannelRunningSchedulesButton({
  runningCount,
  summaryTitle,
  open,
  onToggle,
  ref,
}: ChannelRunningSchedulesButtonProps) {
  const { t } = useTranslation(['agents']);
  if (runningCount <= 0) return null;

  const label = t('agents:schedule.channelPanel.runningCount', '{count} running', {
    count: runningCount,
  });

  return (
    <button
      ref={ref}
      type="button"
      data-testid="channel-running-schedules-trigger"
      className={styles.runningTrigger}
      aria-label={t('agents:schedule.channelPanel.runningAria', 'View running schedules')}
      aria-expanded={open}
      title={summaryTitle || label}
      onClick={(event) => {
        event.currentTarget.focus();
        onToggle();
      }}
    >
      <span className={`${styles.statusDot} ${styles.dotRunning}`} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}
