import * as React from 'react';
import type { AgentSchedule } from '@buzz-botmux/chat-client';
import styles from './Schedules.module.css';

export function ScheduleStatusBadge({ schedule }: { schedule: AgentSchedule }) {
  if (schedule.consecutiveFailures >= 3) {
    return <span className={`${styles.badge} ${styles.badgeFailing}`}>连续失败已熔断</span>;
  }
  if (!schedule.enabled && schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) {
    return <span className={`${styles.badge} ${styles.badgeDone}`}>已完成</span>;
  }
  if (!schedule.enabled) {
    return <span className={`${styles.badge} ${styles.badgePaused}`}>已暂停</span>;
  }
  return <span className={`${styles.badge} ${styles.badgeActive}`}>运行中</span>;
}
