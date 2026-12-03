import * as React from 'react';
import { Input } from '../../design-system/ui/Input';
import {
  CRON_FIELD_DEFINITIONS,
  computeNextCronRuns,
  cronExpressionFromFields,
  cronFieldsFromExpression,
  cronFieldsFromPaste,
  formatScheduleDateTime,
  normalizeCronExpression,
  validateCronFields,
  type CronFields,
} from './schedule-expression';
import styles from './Schedules.module.css';

const LAST_FIELD = CRON_FIELD_DEFINITIONS.length - 1;

export interface CronExpressionInputProps {
  value: string;
  timezone?: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}

/**
 * Adapted from references/buzz-app/src/bundled/workflows/CronExpressionInput.tsx:
 * Five boxes (minute, hour, day, month, weekday) with keyboard hopping,
 * whole-expression paste distribution, per-field errors, and live next-3-runs preview.
 */
export function CronExpressionInput({
  value,
  timezone = 'Asia/Shanghai',
  onChange,
  disabled = false,
}: CronExpressionInputProps) {
  const id = React.useId();
  const [fields, setFields] = React.useState<CronFields>(() => cronFieldsFromExpression(value));
  const [pasteError, setPasteError] = React.useState<string | null>(null);
  const inputRefs = React.useRef<Array<HTMLInputElement | null>>([]);
  const localValue = React.useRef(normalizeCronExpression(value));

  React.useEffect(() => {
    const nextValue = normalizeCronExpression(value);
    if (nextValue !== localValue.current) {
      setFields(cronFieldsFromExpression(value));
      localValue.current = nextValue;
      setPasteError(null);
    }
  }, [value]);

  const validationErrors = validateCronFields(fields);
  const firstError = pasteError ?? validationErrors.find(Boolean) ?? null;

  const previewRuns = React.useMemo(() => {
    if (firstError) return [];
    const expr = cronExpressionFromFields(fields);
    return computeNextCronRuns(expr, timezone, 3);
  }, [fields, firstError, timezone]);

  const commitFields = (nextFields: CronFields) => {
    const expression = cronExpressionFromFields(nextFields);
    setFields(nextFields);
    setPasteError(null);
    localValue.current = normalizeCronExpression(expression);
    onChange(expression);
  };

  const focusField = (index: number) => {
    const input = inputRefs.current[index];
    input?.focus();
    input?.select();
  };

  return (
    <fieldset className={styles.cronFieldset}>
      <legend className={styles.cronLegend}>Cron 表达式（5 段：分 时 日 月 周）</legend>
      <div className={styles.cronGrid}>
        {CRON_FIELD_DEFINITIONS.map((def, index) => {
          const fieldId = `${id}-cron-${index}`;
          const fieldError = validationErrors[index] ?? null;
          return (
            <div key={def.label} className={styles.cronCell}>
              <label
                htmlFor={fieldId}
                className={fieldError ? styles.cronLabelError : styles.cronLabel}
              >
                {def.label}
              </label>
              <Input
                id={fieldId}
                aria-label={`Cron ${def.label}`}
                aria-invalid={Boolean(fieldError)}
                autoCorrect="off"
                spellCheck={false}
                placeholder={def.placeholder}
                disabled={disabled}
                value={fields[index] ?? ''}
                ref={(el) => {
                  inputRefs.current[index] = el instanceof HTMLInputElement ? el : null;
                }}
                onChange={(e) => {
                  const nextFields = [...fields] as CronFields;
                  nextFields[index] = e.target.value.replace(/\s/g, '');
                  commitFields(nextFields);
                }}
                onKeyDown={(event) => {
                  const input = event.currentTarget;
                  if (event.key === ' ' && index < LAST_FIELD) {
                    event.preventDefault();
                    focusField(index + 1);
                  } else if (event.key === 'Backspace' && !input.value && index > 0) {
                    event.preventDefault();
                    focusField(index - 1);
                  } else if (event.key === 'ArrowLeft' && input.selectionStart === 0 && index > 0) {
                    event.preventDefault();
                    focusField(index - 1);
                  } else if (
                    event.key === 'ArrowRight' &&
                    input.selectionStart === input.value.length &&
                    index < LAST_FIELD
                  ) {
                    event.preventDefault();
                    focusField(index + 1);
                  }
                }}
                onPaste={(event) => {
                  const pasted =
                    event.clipboardData.getData('text/plain') ||
                    event.clipboardData.getData('text');
                  if (!/\s/.test(pasted.trim())) return;
                  event.preventDefault();
                  const result = cronFieldsFromPaste(pasted);
                  if (!result.ok) {
                    setPasteError(result.error);
                    return;
                  }
                  commitFields(result.fields);
                }}
              />
            </div>
          );
        })}
      </div>

      {firstError ? (
        <div role="alert" className={styles.errorText}>{firstError}</div>
      ) : (
        <div className={styles.cronHint}>
          支持空格/方向键切换格子，直接粘贴整串 5 段表达式自动分配。
          {previewRuns.length > 0 && (
            <div className={styles.cronPreview}>
              未来 3 次触发（{timezone}）：
              {previewRuns.map((d) => formatScheduleDateTime(d.toISOString(), timezone)).join(' · ')}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
