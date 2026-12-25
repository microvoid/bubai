import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseActiveMentionHopPause } from '@bubai/chat-client';
import { PauseIcon, PlayIcon } from '../../design-system/icons/index';
import { Button } from '../../design-system/ui/Button';
import styles from './MentionRelayPausedBar.module.css';

export interface MentionRelayPausedBarProps {
  messageId: string;
  adapterMeta?: Record<string, unknown>;
  onContinue?: (messageId: string) => Promise<void> | void;
}

function formatPausedTargets(targets: ReadonlyArray<{ id: string; name: string }>): string {
  const visible = targets.slice(0, 3).map((t) => `@${t.name}`);
  const extra = targets.length - visible.length;
  return extra > 0 ? `${visible.join(', ')} +${extra}` : visible.join(', ');
}

export const MentionRelayPausedBar = memo(function MentionRelayPausedBar({
  messageId,
  adapterMeta,
  onContinue,
}: MentionRelayPausedBarProps) {
  const { t } = useTranslation(['chat']);
  const pause = useMemo(() => parseActiveMentionHopPause(adapterMeta), [adapterMeta]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!pause) return null;

  const targetsLabel = formatPausedTargets(pause.blockedTargets);
  const summaryText =
    pause.reason === 'loop_detected'
      ? t(
          'chat:mentionRelay.pausedLoop',
          'Paused possible repeat loop · {targets} not notified',
          { targets: targetsLabel },
        )
      : pause.limit === 0
        ? t(
            'chat:mentionRelay.pausedDisabled',
            'Agent relay is off in this channel · {targets} not notified',
            { targets: targetsLabel },
          )
        : t(
            'chat:mentionRelay.pausedLimit',
            'Paused after {limit} agent rounds · {targets} not notified',
            { limit: pause.limit, targets: targetsLabel },
          );

  const handleContinue = () => {
    if (!onContinue || pending) return;
    setPending(true);
    setError(null);
    void Promise.resolve(onContinue(messageId))
      .catch((err: unknown) => {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : t(
                'chat:mentionRelay.continueFailed',
                'Could not resume agent relay. Please try again.',
              );
        setError(message);
      })
      .finally(() => {
        setPending(false);
      });
  };

  return (
    <div
      className={styles.bar}
      role="status"
      data-testid="mention-relay-paused-bar"
      data-pause-reason={pause.reason}
      data-pause-limit={pause.limit}
    >
      <div className={styles.row}>
        <span className={styles.lead}>
          <PauseIcon size={13} aria-hidden="true" className={styles.icon} />
          <span className={styles.text}>{summaryText}</span>
        </span>
        {onContinue && (
          <span className={styles.action}>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={handleContinue}
              data-testid="mention-relay-continue-btn"
            >
              <PlayIcon size={11} aria-hidden="true" />
              {pending
                ? t('chat:mentionRelay.continuing', 'Continuing…')
                : t('chat:mentionRelay.continue', 'Continue')}
            </Button>
          </span>
        )}
      </div>
      {error && (
        <div className={styles.error} role="alert" data-testid="mention-relay-error">
          {error}
        </div>
      )}
    </div>
  );
});
