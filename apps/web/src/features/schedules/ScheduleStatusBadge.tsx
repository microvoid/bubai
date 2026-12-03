import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import { getScheduleStatus } from './schedule-expression';
import styles from './Schedules.module.css';

const BADGE_CLASS_BY_KIND = {
  failing: styles.badgeFailing,
  expired: styles.badgeExpired,
  done: styles.badgeDone,
  paused: styles.badgePaused,
  active: styles.badgeActive,
} as const;

export function ScheduleStatusBadge({ schedule }: { schedule: AgentSchedule }) {
  const status = getScheduleStatus(schedule);
  return (
    <span className={`${styles.badge} ${BADGE_CLASS_BY_KIND[status.kind]}`}>
      <span className={styles.badgeDot} aria-hidden="true" />
      {status.label}
    </span>
  );
}
