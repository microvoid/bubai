/**
 * Pure timeline helpers for channel reading aids (unread divider, jump-to-latest).
 */

export const JUMP_TO_LATEST_OFFSET = 240;

/**
 * Given an inverted message list (index 0 = newest) and the initial unread count
 * captured upon entering the channel, returns the index of the oldest unread
 * message where the "以下为新消息" divider should render, or -1 if none.
 */
export function findFirstUnreadIndex(
  invertedLength: number,
  initialUnreadCount: number,
): number {
  if (invertedLength <= 0 || initialUnreadCount <= 0) return -1;
  return Math.min(invertedLength - 1, initialUnreadCount - 1);
}

/**
 * Whether the floating "jump to latest" button should appear given the
 * inverted FlatList scroll offset (0 = at latest messages).
 */
export function shouldShowJumpToLatest(
  scrollOffsetY: number,
  threshold: number = JUMP_TO_LATEST_OFFSET,
): boolean {
  return scrollOffsetY >= threshold;
}
