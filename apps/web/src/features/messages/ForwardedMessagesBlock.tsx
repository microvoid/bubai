import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  stripMarkdownForPreview,
  type ParsedForwardedContent,
  type ParsedForwardedItem,
} from '@bubx/bot-adapters/workshop';
import { CaretRightIcon, ForwardIcon } from '../../design-system/icons/index';
import styles from './Messages.module.css';

function countBodyChars(items: readonly ParsedForwardedItem[]): number {
  let total = 0;
  for (const item of items) {
    if (item.children) total += countBodyChars(item.children);
    else total += (item.content ?? '').length;
  }
  return total;
}

function ForwardedItemList({
  items,
  unknownSender,
  nestedLabel,
  depth = 0,
}: {
  items: readonly ParsedForwardedItem[];
  unknownSender: string;
  nestedLabel: string;
  depth?: number;
}) {
  return (
    <ol className={styles.forwardedList} data-depth={depth > 0 ? 'nested' : undefined}>
      {items.map((item, idx) => {
        const sender = item.senderName?.trim() || (item.senderAlias && item.senderAlias !== '?' ? `${unknownSender} ${item.senderAlias}` : unknownSender);
        if (item.children) {
          return (
            <li key={`${depth}-${idx}`} className={styles.forwardedNestedItem}>
              <div className={styles.forwardedNestedHeader}>
                <span className={styles.forwardedSender}>{sender}</span>
                <span className={styles.forwardedMetaSep} aria-hidden="true">·</span>
                <span className={styles.forwardedNestedTag}>{nestedLabel}</span>
              </div>
              {item.children.length > 0 && (
                <ForwardedItemList
                  items={item.children}
                  unknownSender={unknownSender}
                  nestedLabel={nestedLabel}
                  depth={depth + 1}
                />
              )}
            </li>
          );
        }
        return (
          <li key={`${depth}-${idx}`} className={styles.forwardedItem}>
            <span className={styles.forwardedSender}>{sender}</span>
            <span className={styles.forwardedText}>{item.content}</span>
          </li>
        );
      })}
    </ol>
  );
}

export const ForwardedMessagesBlock = memo(function ForwardedMessagesBlock({
  parsed,
}: {
  parsed: ParsedForwardedContent;
}) {
  const { t } = useTranslation(['chat']);

  const defaultOpen = useMemo(() => {
    if (parsed.items.length === 0) return false;
    return parsed.leafCount <= 3 && countBodyChars(parsed.items) <= 280;
  }, [parsed.items, parsed.leafCount]);

  const participantsText =
    parsed.participantNames.length > 0
      ? parsed.participantNames.slice(0, 3).join('、') +
        (parsed.participantNames.length > 3 ? ` +${parsed.participantNames.length - 3}` : '')
      : null;

  const previewText = useMemo(() => {
    const raw = parsed.firstSnippet || parsed.plainRemainder;
    return raw ? stripMarkdownForPreview(raw).slice(0, 120) : '';
  }, [parsed.firstSnippet, parsed.plainRemainder]);

  const unknownSender = t('chat:forwarded.unknownSender', 'Participant');
  const nestedLabel = t('chat:forwarded.nested', 'Merged forward');
  const hasBody = parsed.items.length > 0 || Boolean(parsed.plainRemainder);

  return (
    <details
      className={styles.forwardedBlock}
      data-forwarded-block="true"
      open={defaultOpen || undefined}
    >
      <summary className={styles.forwardedSummary}>
        <span className={styles.forwardedSummaryLead}>
          <ForwardIcon size={13} className={styles.forwardedIcon} aria-hidden="true" />
          <span className={styles.forwardedTitle}>
            {t('chat:forwarded.title', 'Forwarded messages')}
          </span>
          {parsed.leafCount > 0 && (
            <>
              <span className={styles.forwardedMetaSep} aria-hidden="true">·</span>
              <span className={styles.forwardedCount}>
                {t('chat:forwarded.count', '{count, plural, one {# message} other {# messages}}', {
                  count: parsed.leafCount,
                })}
              </span>
            </>
          )}
          {participantsText && (
            <>
              <span className={styles.forwardedMetaSep} aria-hidden="true">·</span>
              <span className={styles.forwardedParticipants}>{participantsText}</span>
            </>
          )}
        </span>
        <CaretRightIcon size={12} className={styles.forwardedChevron} aria-hidden="true" />
      </summary>

      {previewText && (
        <p className={styles.forwardedCollapsedPreview} aria-hidden="true">
          {parsed.firstSenderName ? `${parsed.firstSenderName}: ` : ''}
          {previewText}
        </p>
      )}

      <div className={styles.forwardedBody}>
        {parsed.items.length > 0 ? (
          <ForwardedItemList
            items={parsed.items}
            unknownSender={unknownSender}
            nestedLabel={nestedLabel}
          />
        ) : hasBody ? (
          <p className={styles.forwardedPlainBody}>{parsed.plainRemainder}</p>
        ) : (
          <p className={styles.forwardedEmpty}>
            {t('chat:forwarded.empty', 'Forwarded message content unavailable')}
          </p>
        )}
      </div>
    </details>
  );
});
