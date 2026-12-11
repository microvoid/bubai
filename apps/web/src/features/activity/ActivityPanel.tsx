import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BellIcon, CaretDownIcon, CheckIcon } from '../../design-system/icons';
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
      <h1 className="sr-only">{t('chat:activity.title', 'Activity')}</h1>
      <header className={styles.filters}>
        <Tabs
          variant="panel"
          size="sm"
          label={t('chat:activity.typeLabel', 'Activity type')}
          items={tabs}
          value={filter}
          onValueChange={setFilter}
        />
        <MenuRoot>
          <MenuTrigger
            render={
              <Button
                size="sm"
                variant={sender === 'all' ? 'ghost' : 'subtle'}
                aria-label={t('chat:activity.fromSenderAria', 'From {sender}', { sender: senders[sender] })}
              >
                {t('chat:activity.fromLabel', 'From')} <CaretDownIcon size={14} />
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
        <Switch label={t('chat:activity.unreadOnly', 'Unread')} checked={unreadOnly} onCheckedChange={onUnreadChange} />
        {loading && (
          <span className="text-caption text-subtle" role="status">
            {t('chat:activity.checking', 'Checking recent activity...')}
          </span>
        )}
      </header>
      <div className={styles.list} aria-busy={loading}>
        {allUnread && totalUnread > items.length && !loading && !failed && (
          <p className="text-caption text-subtle">
            {t('chat:activity.showingLatest', 'Showing the latest {shown} of {total} unread activities.', {
              shown: items.length,
              total: totalUnread,
            })}
          </p>
        )}
        {failed && (
          <div className={styles.notice} role="alert">
            {t('chat:activity.loadFailed', 'Could not load activity.')}
            <Button size="sm" onClick={onRefresh}>
              {t('chat:activity.retry', 'Retry activity')}
            </Button>
          </div>
        )}
        {!failed && !loading && visible.length === 0 && (
          <div className={styles.empty}>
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
        )}
        {visible.map(item => (
          <button
            key={item.id}
            type="button"
            className={styles.row}
            data-activity-item={item.kind}
            data-activity-channel-id={item.channelId}
            data-activity-message-id={item.messageId}
            onClick={() => onOpenMessage(item.message)}
          >
            <Avatar alt="" fallback={item.senderName} size="small" />
            <span className={styles.copy}>
              <span><strong>{item.senderName}</strong> {descriptions[item.kind]}</span>
              <small>
                {item.channelKind === 'dm' || item.channelUntitled ? '' : '# '}
                {item.channelName}
              </small>
              <span className={styles.excerpt}>{item.excerpt}</span>
            </span>
            <time dateTime={new Date(item.createdAt).toISOString()}>
              {new Date(item.createdAt).toLocaleDateString(locale, { month: 'short', day: 'numeric' })}
            </time>
            {item.unreadCount > 0 && (
              <span aria-label={t('chat:activity.unreadOnly', 'Unread')} className={styles.dot} />
            )}
          </button>
        ))}
      </div>
    </section>
  );
}
