import { useState } from 'react';
import { BellIcon, CaretDownIcon, CheckIcon } from '../../design-system/icons';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { EmptyState } from '../../design-system/ui/EmptyState';
import { MenuRoot, MenuTrigger, MenuPopup, MenuRadioGroup, MenuRadioItem } from '../../design-system/ui/Menu';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs } from '../../design-system/ui/Tabs';
import type { ChatMessage } from '../messages/types';
import styles from './ActivityPanel.module.css';

export interface ActivityItem {
  id: string;
  kind: 'mention' | 'thread' | 'dm';
  channelId: string;
  channelName: string;
  channelKind: 'channel' | 'dm';
  threadId?: string;
  messageId: string;
  senderName: string;
  excerpt: string;
  unreadCount: number;
  createdAt: number;
  message: ChatMessage;
}

const views = [
  { value: 'all', label: 'All' },
  { value: 'thread', label: 'Threads' },
  { value: 'mention', label: 'Mentions' },
  { value: 'dm', label: 'DMs' },
] as const;

const senders = { all: 'Anyone', human: 'People', agent: 'Agents' } as const;
const descriptions = { mention: 'mentioned you', thread: 'replied in a thread', dm: 'sent you a message' };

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
  const [filter, setFilter] = useState<(typeof views)[number]['value']>('all');
  const [sender, setSender] = useState<keyof typeof senders>('all');
  const visible = items.filter(item => (filter === 'all' || (filter === 'dm' ? item.channelKind === 'dm' : item.kind === filter))
    && (sender === 'all' || item.message.senderRole === sender)
    && (!unreadOnly || item.unreadCount > 0));
  const allUnread = unreadOnly && filter === 'all' && sender === 'all';
  const caughtUp = allUnread && totalUnread === 0;
  const tabs = unreadOnly ? views.map(view => view.value === 'all' ? { ...view, label: `All (${totalUnread})` } : view) : views;

  return (
    <section className={styles.page} aria-label="Activity" data-activity-panel="true">
      <header className={styles.filters}>
        <Tabs variant="panel" size="sm" label="Activity type" items={tabs} value={filter} onValueChange={setFilter} />
        <MenuRoot>
          <MenuTrigger render={<Button size="sm" variant={sender === 'all' ? 'ghost' : 'subtle'}
            aria-label={`From ${senders[sender].toLowerCase()}`}>From <CaretDownIcon size={14} /></Button>} />
          <MenuPopup aria-label="From">
            <MenuRadioGroup value={sender} onValueChange={value => setSender(value as keyof typeof senders)}>
              {Object.entries(senders).map(([value, label]) =>
                <MenuRadioItem key={value} value={value} closeOnClick>{label}</MenuRadioItem>)}
            </MenuRadioGroup>
          </MenuPopup>
        </MenuRoot>
        <Switch label="Unread" checked={unreadOnly} onCheckedChange={onUnreadChange} />
        {loading && <span className="text-caption text-subtle" role="status">Checking recent activity…</span>}
      </header>
      <div className={styles.list} aria-busy={loading}>
        {allUnread && totalUnread > items.length && !loading && !failed && <p className="text-caption text-subtle">
          Showing the latest {items.length} of {totalUnread} unread activities.
        </p>}
        {failed && <div className={styles.notice} role="alert">Could not load activity.
          <Button size="sm" onClick={onRefresh}>Retry activity</Button></div>}
        {!failed && !loading && visible.length === 0 && <div className={styles.empty}>
          <EmptyState icon={caughtUp ? <CheckIcon size={22} /> : <BellIcon size={22} />}
            title={caughtUp ? 'All caught up' : unreadOnly ? 'No unread activity in this view' : 'No recent activity in this view'}
            description="Mentions, direct messages, and replies in threads you participate in appear here." />
        </div>}
        {visible.map(item => <button key={item.id} type="button" className={styles.row}
          data-activity-item={item.kind} data-activity-channel-id={item.channelId} data-activity-message-id={item.messageId}
          onClick={() => onOpenMessage(item.message)}>
          <Avatar alt="" fallback={item.senderName} size="small" />
          <span className={styles.copy}><span><strong>{item.senderName}</strong> {descriptions[item.kind]}</span>
            <small>{item.channelKind === 'dm' ? '' : '# '}{item.channelName}</small>
            <span className={styles.excerpt}>{item.excerpt}</span>
          </span>
          <time dateTime={new Date(item.createdAt).toISOString()}>
            {new Date(item.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
          </time>
          {item.unreadCount > 0 && <span aria-label="Unread" className={styles.dot} />}
        </button>)}
      </div>
    </section>
  );
}
