import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellIcon, CaretDownIcon, CheckIcon } from '../../design-system/icons';
import { DotPattern } from '../../design-system/magic';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { MenuRoot, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from '../../design-system/ui/Menu';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs } from '../../design-system/ui/Tabs';
import { useLocale } from '../../shared/i18n';
import type { ChatMessage } from '../messages/types';
import styles from './ActivityPanel.module.css';

export interface ActivityItem {
  id: string;
  kind: 'mention' | 'thread' | 'dm';
  channelId: string;
  channelName: string;
  channelKind: 'channel' | 'dm';
  channelUntitled?: boolean;
  threadId?: string;
  messageId: string;
  senderName: string;
  excerpt: string;
  unreadCount: number;
  createdAt: number;
  message: ChatMessage;
}

type ActivityFilter = 'all' | 'thread' | 'mention' | 'dm';
type ActivitySenderFilter = 'all' | 'human' | 'agent';

function stripMarkdownExcerpt(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\s)[#>*~_-]{1,3}\s+/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ActivityPanel({ items, totalUnread, loading, failed, onRefresh, unreadOnly, onUnreadChange, onOpenMessage }: {
  items: readonly ActivityItem[];
  totalUnread: number;
  loading: boolean;
  failed: boolean;
  onRefresh: () => void;
  unreadOnly: boolean;
  onUnreadChange: (checked: boolean) => void;
  onOpenMessage: (message: ChatMessage) => void;
}) {
  const { t } = useTranslation(['chat', 'common', 'agents']);
  const { locale } = useLocale();
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [sender, setSender] = useState<ActivitySenderFilter>('all');

  const views: ReadonlyArray<{ value: ActivityFilter; label: string }> = [
    { value: 'all', label: t('chat:activity.filterAll', 'All') },
    { value: 'thread', label: t('chat:activity.filterThreads', 'Threads') },
    { value: 'mention', label: t('chat:activity.filterMentions', 'Mentions') },
    { value: 'dm', label: t('chat:activity.filterDms', 'DMs') },
  ];

  const senders: Record<ActivitySenderFilter, string> = {
    all: t('chat:activity.senderAnyone', 'Anyone'),
    human: t('chat:activity.senderPeople', 'People'),
    agent: t('agents:title', 'Agents'),
  };

  const descriptions: Record<ActivityItem['kind'], string> = {
    mention: t('chat:activity.mentionedYou', 'mentioned you'),
    thread: t('chat:activity.repliedInThread', 'replied in a thread'),
    dm: t('chat:activity.sentYouMessage', 'sent you a message'),
  };

  const visible = items.filter(item => (filter === 'all' || (filter === 'dm' ? item.channelKind === 'dm' : item.kind === filter))
    && (sender === 'all' || item.message.senderRole === sender)
    && (!unreadOnly || item.unreadCount > 0));
  const allUnread = unreadOnly && filter === 'all' && sender === 'all';
  const caughtUp = allUnread && totalUnread === 0;
  const tabs = unreadOnly
    ? views.map(view => view.value === 'all'
      ? { ...view, label: t('chat:activity.filterAllCount', 'All ({count})', { count: totalUnread }) }
      : view)
    : views;

  return (
    <section className={styles.page} aria-label={t('chat:activity.title', 'Activity')} data-activity-panel="true">
      <header className={styles.stickyHeader}>
        <div className={styles.headerInner}>
          <div className={styles.titleRow}>
            <div className={styles.titleGroup}>
              <h1 className={styles.heading}>{t('chat:activity.title', 'Activity')}</h1>
              {totalUnread > 0 ? (
                <span className={styles.unreadCounterPill} data-unread="true">
                  <span className={styles.unreadCounterDot} aria-hidden="true" />
                  <span>{totalUnread}</span>
                </span>
              ) : (
                <span className={styles.unreadCounterPill}>0</span>
              )}
              {loading && (
                <span className={styles.loadingHint} role="status">
                  {t('chat:activity.checking', 'Checking recent activity...')}
                </span>
              )}
            </div>
            <div className={styles.headerRight}>
              <MenuRoot>
                <MenuTrigger
                  render={
                    <Button
                      size="xs"
                      variant={sender === 'all' ? 'quiet' : 'subtle'}
                      data-activity-from-filter={sender !== 'all' ? 'true' : undefined}
                      aria-label={t('chat:activity.fromSenderAria', 'From {sender}', { sender: senders[sender] })}
                    >
                      {sender === 'all'
                        ? t('chat:activity.fromLabel', 'From')
                        : t('chat:activity.fromActive', 'From: {sender}', { sender: senders[sender] })}{' '}
                      <CaretDownIcon size={13} aria-hidden="true" />
                    </Button>
                  }
                />
                <MenuPopup aria-label={t('chat:activity.fromLabel', 'From')}>
                  <MenuRadioGroup value={sender} onValueChange={value => setSender(value as ActivitySenderFilter)}>
                    {(Object.entries(senders) as Array<[ActivitySenderFilter, string]>).map(([value, label]) =>
                      <MenuRadioItem key={value} value={value} closeOnClick>{label}</MenuRadioItem>)}
                  </MenuRadioGroup>
                </MenuPopup>
              </MenuRoot>
              <span className={styles.headerDivider} aria-hidden="true" />
              <Switch
                label={t('chat:activity.unreadOnly', 'Unread')}
                checked={unreadOnly}
                onCheckedChange={onUnreadChange}
              />
            </div>
          </div>

          <div className={styles.filterTabsRow}>
            <Tabs
              variant="panel"
              size="sm"
              label={t('chat:activity.typeLabel', 'Activity type')}
              items={tabs}
              value={filter}
              onValueChange={setFilter}
            />
          </div>
        </div>
      </header>

      <div className={styles.list} aria-busy={loading}>
        <div className={styles.feedInner}>
          {allUnread && totalUnread > items.length && !loading && !failed && (
            <p className={styles.showingNote}>
              {t('chat:activity.showingLatest', 'Showing the latest {shown} of {total} unread activities.', {
                shown: items.length,
                total: totalUnread,
              })}
            </p>
          )}
          {failed && (
            <div className={styles.notice} role="alert">
              <span>{t('chat:activity.loadFailed', 'Could not load activity.')}</span>
              <Button size="sm" variant="subtle" onClick={onRefresh}>
                {t('chat:activity.retry', 'Retry activity')}
              </Button>
            </div>
          )}
          {!failed && !loading && visible.length === 0 && (
            <div className={styles.emptyCard}>
              <DotPattern size={20} dotRadius={0.9} topWash={false} className={styles.emptyDots} />
              <div className={styles.emptyInner}>
                <EmptyState
                  icon={caughtUp ? <CheckIcon size={22} /> : <BellIcon size={22} />}
                  title={
                    caughtUp
                      ? t('chat:activity.empty', "You're all caught up")
                      : unreadOnly
                        ? t('chat:activity.noUnreadInView', 'No unread activity in this view')
                        : t('chat:activity.noRecentInView', 'No recent activity in this view')
                  }
                  description={t(
                    'chat:activity.emptyDescription',
                    'Mentions, direct messages, and replies in threads you participate in appear here.',
                  )}
                />
              </div>
            </div>
          )}

          {visible.length > 0 && (
            <div className={styles.cardStack}>
              {visible.map(item => {
                const isUnread = item.unreadCount > 0;
                const cleanExcerpt = stripMarkdownExcerpt(item.excerpt);
                const channelLabel =
                  item.channelKind === 'dm' || item.channelUntitled
                    ? item.channelName
                    : `#${item.channelName}`;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.row}
                    data-activity-item={item.kind}
                    data-activity-channel-id={item.channelId}
                    data-activity-message-id={item.messageId}
                    data-unread={isUnread ? '' : undefined}
                    onClick={() => onOpenMessage(item.message)}
                  >
                    <span className={styles.leadCol}>
                      {isUnread ? (
                        <span
                          aria-label={t('chat:activity.unreadOnly', 'Unread')}
                          className={styles.dot}
                        />
                      ) : (
                        <span className={styles.dotSpacer} aria-hidden="true" />
                      )}
                      <Avatar
                        alt=""
                        fallback={item.senderName}
                        size="small"
                        shape={item.message.senderRole === 'agent' ? 'squircle' : 'circle'}
                      />
                    </span>

                    <span className={styles.copy}>
                      <span className={styles.metaLine}>
                        <span className={styles.senderLine}>
                          <strong className={styles.senderName}>{item.senderName}</strong>
                          <span className={styles.actionVerb}>{descriptions[item.kind]}</span>
                        </span>
                        <span className={styles.channelBadge} data-kind={item.channelKind}>
                          {channelLabel}
                        </span>
                      </span>
                      <span className={styles.excerpt}>
                        {cleanExcerpt || item.excerpt}
                      </span>
                    </span>

                    <span className={styles.rightCol}>
                      <time
                        className={styles.timestamp}
                        dateTime={new Date(item.createdAt).toISOString()}
                      >
                        {new Date(item.createdAt).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}
                      </time>
                      {item.unreadCount > 1 && (
                        <span className={styles.countChip} aria-hidden="true">
                          {item.unreadCount}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
