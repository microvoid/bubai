import * as React from 'react';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { validateCronFiveField } from './schedule-expression';
import styles from './Schedules.module.css';

export interface CronExpressionInputProps {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}

export function CronExpressionInput({ value, onChange, disabled }: CronExpressionInputProps) {
  const error = value.trim() ? validateCronFiveField(value) : null;
  return (
    <Field label="Cron 表达式（5 段：分 时 日 月 周）">
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="0 9 * * 1-5"
        disabled={disabled}
      />
      {error ? (
        <div className={styles.errorText}>{error}</div>
      ) : (
        <div className={styles.cronHint}>示例：<code>0 9 * * *</code>（每天 09:00）、<code>0 9 * * 1-5</code>（工作日 09:00）、<code>*/10 * * * *</code>（每 10 分钟）</div>
      )}
    </Field>
  );
}
