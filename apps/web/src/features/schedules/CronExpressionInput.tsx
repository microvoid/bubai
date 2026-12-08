import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from '../../design-system/ui/Input';
import { useLocale } from '../../shared/i18n';
import {
  computeNextCronRuns,
  cronExpressionFromFields,
  cronFieldsFromExpression,
  cronFieldsFromPaste,
  formatScheduleDateTime,
  getCronFieldDefinitions,
  normalizeCronExpression,
  validateCronFields,
  type CronFields,
} from './schedule-expression';
import styles from './Schedules.module.css';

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
  const { t } = useTranslation(['agents', 'common']);
  const { locale } = useLocale();
  const fieldDefs = React.useMemo(() => getCronFieldDefinitions(), [locale]);
  const lastField = fieldDefs.length - 1;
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
      <legend className={styles.cronLegend}>
        {t('agents:schedule.cron.legend', 'Cron expression (5 fields: min hr day month weekday)')}
      </legend>
      <div className={styles.cronGrid}>
        {fieldDefs.map((def, index) => {
          const fieldId = `${id}-cron-${index}`;
          const fieldError = validationErrors[index] ?? null;
          return (
            <div key={index} className={styles.cronCell}>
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
                  if (event.key === ' ' && index < lastField) {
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
                    index < lastField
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
          {t(
            'agents:schedule.cron.hint',
            'Use Space or Arrow keys to move between fields, or paste a full 5-field expression.',
          )}
          {previewRuns.length > 0 && (
            <div className={styles.cronPreview}>
              {t('agents:schedule.fields.nextThreeRuns', 'Next 3 runs ({timezone}): {runs}', {
                timezone,
                runs: previewRuns
                  .map((d) => formatScheduleDateTime(d.toISOString(), timezone, locale))
                  .join(' · '),
              })}
            </div>
          )}
        </div>
      )}
    </fieldset>
  );
}
