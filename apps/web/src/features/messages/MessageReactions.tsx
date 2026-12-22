/**
 * Message reaction pills aligned with references/buzz-app/src/features/messages/MessageReactions.tsx
 * and Messages.module.css (.reactions, .reactionItem, .reactionGlyph, .reactionNativeEmoji, .reactionCount).
 */
import { Button } from '../../design-system/ui/Button';
import { Tooltip } from '../../design-system/ui/Tooltip';
import styles from './Messages.module.css';

export interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

export interface ReactionParticipant {
  name: string;
  role?: 'human' | 'agent';
}

const MAX_TOOLTIP_NAMES = 6;

function formatReactorSummary(
  userIds: string[],
  currentUserId: string,
  participantMap?: ReadonlyMap<string, ReactionParticipant>,
): string {
  const names = userIds.map((id) => {
    const resolved = participantMap?.get(id)?.name?.trim();
    if (resolved) return resolved;
    return id === currentUserId ? 'You' : id;
  });
  if (names.length <= MAX_TOOLTIP_NAMES) {
    return names.join(', ');
  }
  return `${names.slice(0, MAX_TOOLTIP_NAMES - 1).join(', ')} +${names.length - (MAX_TOOLTIP_NAMES - 1)}`;
}

export function MessageReactions({
  reactions,
  currentUserId,
  participantMap,
  onToggle,
}: {
  reactions?: ReactionGroup[];
  currentUserId: string;
  participantMap?: ReadonlyMap<string, ReactionParticipant>;
  onToggle?: (emoji: string) => void;
}) {
  if (!reactions || reactions.length === 0) return null;

  return (
    <div
      className={styles.reactions}
      data-message-reactions=""
      data-populated=""
      role="group"
      aria-label="Reactions"
    >
      {reactions.map((r) => {
        const mine = Boolean(currentUserId && r.userIds.includes(currentUserId));
        const grouped = r.userIds.length > 1;
        const reactorSummary = formatReactorSummary(r.userIds, currentUserId, participantMap);
        const ariaLabel = reactorSummary
          ? `${r.emoji}: ${r.userIds.length} (${reactorSummary})`
          : `${r.emoji}: ${r.userIds.length}`;
        const glyph = (
          <span
            className={styles.reactionGlyph}
            data-reaction-glyph=""
            data-grouped={grouped || undefined}
          >
            <span
              className={styles.reactionNativeEmoji}
              data-reaction-artwork=""
              aria-hidden="true"
            >
              {r.emoji}
            </span>
            {grouped && (
              <span className={styles.reactionCount}>{r.userIds.length}</span>
            )}
          </span>
        );
        return (
          <span
            key={r.emoji}
            className={styles.reactionItem}
            data-mine={mine || undefined}
          >
            <Tooltip content={reactorSummary} side="top" disableHoverablePopup>
              {onToggle ? (
                <Button
                  variant="plain"
                  size={grouped ? 'caption' : 'sm'}
                  shape={grouped ? 'capsule' : 'icon'}
                  data-reaction={r.emoji}
                  aria-label={ariaLabel}
                  aria-pressed={mine}
                  onClick={() => onToggle(r.emoji)}
                >
                  {glyph}
                </Button>
              ) : (
                <span
                  className={styles.reactionStaticButton}
                  data-reaction={r.emoji}
                  data-grouped={grouped || undefined}
                  data-readonly="true"
                  role="img"
                  aria-label={ariaLabel}
                >
                  {glyph}
                </span>
              )}
            </Tooltip>
          </span>
        );
      })}
    </div>
  );
}
