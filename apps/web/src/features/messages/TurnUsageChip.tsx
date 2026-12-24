import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatTurnDuration,
  formatTurnUsageProviderModel,
  formatUsdCost,
  isTurnUsageVisibleForBot,
  type TurnUsageSnapshot,
} from '@bubai/chat-client';
import { DatabaseIcon } from '../../design-system/icons/index';
import { PopoverPopup, PopoverRoot, PopoverTrigger } from '../../design-system/ui/Popover';
import { useTurnUsageState } from './TurnUsageContext';
import styles from './TurnUsageChip.module.css';

export interface TurnUsageChipProps {
  usage?: TurnUsageSnapshot;
  botId?: string;
}

export const TurnUsageChip = memo(function TurnUsageChip({
  usage,
  botId,
}: TurnUsageChipProps) {
  const { t } = useTranslation('chat');
  const pluginState = useTurnUsageState();
  const [open, setOpen] = useState(false);

  if (!usage || usage.totalTokens <= 0) return null;
  if (!isTurnUsageVisibleForBot(pluginState, botId)) return null;

  const cfg = pluginState!.config;
  const compactTokens = formatCompactTokens(usage.totalTokens);
  const exactTokens = formatExactTokens(usage.totalTokens);
  const providerModel = formatTurnUsageProviderModel(usage);
  const showCostInline = cfg.showCost && usage.costUsd !== undefined && usage.costUsd > 0;
  const hoverOnly = cfg.triggerVisibility === 'hover';

  const latencyParts: string[] = [];
  if (cfg.showLatency) {
    if (usage.durationMs !== undefined && usage.durationMs > 0) {
      latencyParts.push(formatTurnDuration(usage.durationMs));
    }
    if (usage.outputTokensPerSec !== undefined && usage.outputTokensPerSec > 0) {
      latencyParts.push(`${usage.outputTokensPerSec} tok/s`);
    }
  }

  return (
    <div
      className={styles.row}
      data-testid="turn-usage-row"
      data-hover-only={hoverOnly ? 'true' : undefined}
      data-open={open ? 'true' : undefined}
    >
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          openOnHover="preview"
          className={styles.chip}
          data-testid="turn-usage-chip"
          aria-label={t('chat:usage.chipAria', 'Turn usage {tokens} tokens', {
            tokens: exactTokens,
          })}
        >
          <DatabaseIcon size={12} aria-hidden="true" className={styles.chipIcon} />
          <span>
            {t('chat:usage.chipLabel', 'Usage {tokens} tok', { tokens: compactTokens })}
          </span>
          {showCostInline && (
            <span className={styles.chipCost}>· {formatUsdCost(usage.costUsd!)}</span>
          )}
        </PopoverTrigger>
        <PopoverPopup
          side="top"
          align="start"
          sideOffset={8}
          size="default"
          data-turn-usage=""
          data-testid="turn-usage-popover"
        >
          <div className={styles.popoverBody}>
            <div className={styles.header}>
              <span className={styles.headerLeft}>
                <DatabaseIcon size={13} aria-hidden="true" className={styles.headerIcon} />
                <span>{t('chat:usage.popoverTitle', 'Turn usage')}</span>
              </span>
              <span className={styles.headerTotal} data-testid="turn-usage-total">
                {t('chat:usage.tokensUnit', '{value} tok', { value: exactTokens })}
              </span>
            </div>

            <div className={styles.divider} role="separator" />

            <dl className={styles.grid}>
              {providerModel && (
                <>
                  <dt className={styles.label}>
                    {t('chat:usage.providerModel', 'Provider / Model')}
                  </dt>
                  <dd
                    className={`${styles.value} ${styles.valueMono}`}
                    title={providerModel}
                    data-testid="turn-usage-model"
                  >
                    {providerModel}
                  </dd>
                </>
              )}

              {cfg.showCacheBreakdown && usage.cacheHitRate !== undefined && (
                <>
                  <dt className={styles.label}>{t('chat:usage.cacheHit', 'Cache hit')}</dt>
                  <dd
                    className={`${styles.value} ${styles.valueStrong}`}
                    data-testid="turn-usage-cache-hit"
                  >
                    {formatCacheHitRate(usage.cacheHitRate)}
                  </dd>
                </>
              )}

              {usage.uncachedInputTokens !== undefined && (
                <>
                  <dt className={styles.label}>
                    {t('chat:usage.uncachedInput', 'Uncached input')}
                  </dt>
                  <dd className={styles.value} data-testid="turn-usage-uncached-input">
                    {t('chat:usage.tokensUnit', '{value} tok', {
                      value: formatExactTokens(usage.uncachedInputTokens),
                    })}
                  </dd>
                </>
              )}

              {cfg.showCacheBreakdown && usage.cacheReadTokens !== undefined && (
                <>
                  <dt className={styles.label}>{t('chat:usage.cacheRead', 'Cache read')}</dt>
                  <dd className={styles.value} data-testid="turn-usage-cache-read">
                    {t('chat:usage.tokensUnit', '{value} tok', {
                      value: formatExactTokens(usage.cacheReadTokens),
                    })}
                  </dd>
                </>
              )}

              {cfg.showCacheBreakdown && usage.cacheWriteTokens !== undefined && (
                <>
                  <dt className={styles.label}>{t('chat:usage.cacheWrite', 'Cache write')}</dt>
                  <dd className={styles.value} data-testid="turn-usage-cache-write">
                    {t('chat:usage.tokensUnit', '{value} tok', {
                      value: formatExactTokens(usage.cacheWriteTokens),
                    })}
                  </dd>
                </>
              )}

              {usage.outputTokens !== undefined && (
                <>
                  <dt className={styles.label}>{t('chat:usage.output', 'Output')}</dt>
                  <dd className={styles.value} data-testid="turn-usage-output">
                    {t('chat:usage.tokensUnit', '{value} tok', {
                      value: formatExactTokens(usage.outputTokens),
                    })}
                  </dd>
                </>
              )}

              {usage.reasoningTokens !== undefined && usage.reasoningTokens > 0 && (
                <>
                  <dt className={styles.label}>{t('chat:usage.reasoning', 'Reasoning')}</dt>
                  <dd className={styles.value}>
                    {t('chat:usage.tokensUnit', '{value} tok', {
                      value: formatExactTokens(usage.reasoningTokens),
                    })}
                  </dd>
                </>
              )}

              {latencyParts.length > 0 && (
                <>
                  <dt className={styles.label}>
                    {t('chat:usage.durationSpeed', 'Duration / Speed')}
                  </dt>
                  <dd className={styles.value} data-testid="turn-usage-latency">
                    {latencyParts.join(' · ')}
                  </dd>
                </>
              )}

              {cfg.showCost && usage.costUsd !== undefined && usage.costUsd > 0 && (
                <>
                  <dt className={styles.label}>
                    {t('chat:usage.estimatedCost', 'Estimated cost')}
                  </dt>
                  <dd className={styles.value} data-testid="turn-usage-cost">
                    {formatUsdCost(usage.costUsd)}
                  </dd>
                </>
              )}

              {usage.contextUsageRate !== undefined && usage.contextUsageRate > 0 && (
                <>
                  <dt className={styles.label}>
                    {t('chat:usage.contextUsage', 'Context window')}
                  </dt>
                  <dd className={styles.value} data-testid="turn-usage-context">
                    {formatCacheHitRate(usage.contextUsageRate)}
                  </dd>
                </>
              )}
            </dl>
          </div>
        </PopoverPopup>
      </PopoverRoot>
    </div>
  );
});
