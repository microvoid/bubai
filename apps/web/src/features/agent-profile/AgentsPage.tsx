import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChatCircleIcon,
  CopyIcon,
  FolderSimpleIcon,
  PlusIcon,
  RobotIcon,
} from '../../design-system/icons';
import { DotPattern, MagicCard } from '../../design-system/magic';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuItem,
  MenuPopup,
} from '../../design-system/ui/Menu';
import { Tabs, type TabItem } from '../../design-system/ui/Tabs';
import { writeClipboardText } from '../../shared/clipboard';
import type { Participant } from '../messages/types';
import { HarnessIcon } from './HarnessIcon';
import styles from './AgentsPage.module.css';

function formatShortDir(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const compact = trimmed.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
  const parts = compact.split('/').filter(Boolean);
  if (parts.length <= 3) return compact;
  return `${parts[0] === '~' ? '~' : ''}/…/${parts.slice(-2).join('/')}`;
}

type AgentsTab = 'yours' | 'archived';

const AGENT_ORDER_STORAGE_KEY = 'bubai:agent-order';

function shellArgument(value: string): string {
  if (/^[a-z\d:/._-]+$/i.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readStoredOrder(): string[] {
  try {
    const raw = localStorage.getItem(AGENT_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeStoredOrder(ids: readonly string[]) {
  try {
    localStorage.setItem(AGENT_ORDER_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function sortByOrder<T extends { id: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0) return [...items];
  const rank = new Map(order.map((id, idx) => [id, idx]));
  return [...items].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

export function AgentsPage({
  agents,
  archived,
  selected,
  onSelect,
  onOpenDm,
  onOpenWorkshop,
  onCreateLocalAgent,
  serverUrl,
  communityId,
}: {
  agents: readonly Participant[];
  archived: readonly Participant[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onOpenDm?: (agent: Participant) => void;
  onOpenWorkshop?: () => void;
  onCreateLocalAgent?: () => void;
  serverUrl?: string;
  communityId?: string;
}) {
  const { t } = useTranslation(['agents']);
  const [tab, setTab] = useState<AgentsTab>('yours');
  const [showCliSetup, setShowCliSetup] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [order, setOrder] = useState<string[]>(() => readStoredOrder());
  const [focusedId, setFocusedId] = useState<string | null>(selected);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listUid = useId();

  const usesLoopbackServer = Boolean(serverUrl &&
    /^https?:\/\/(?:localhost|127(?:\.\d+){3}|\[::1\])(?:[:/]|$)/i.test(serverUrl));
  const loginCommand = [
    'bub login',
    ...(serverUrl ? [`--server ${shellArgument(serverUrl)}`] : []),
    ...(communityId ? [`--community ${shellArgument(communityId)}`] : []),
  ].join(' ');
  const cliSteps = [
    { id: 'install', title: 'Install BubAI CLI', command: 'npm install -g @bubx/cli' },
    { id: 'login', title: 'Sign in to BubAI', command: loginCommand },
    { id: 'add', title: 'Add your agent', command: 'bub agent add --cli codex' },
  ];

  const openCliSetup = () => {
    setCopyStatus('');
    setShowCliSetup(true);
  };

  const copyCommand = async (step: (typeof cliSteps)[number]) => {
    try {
      await writeClipboardText(step.command);
      setCopyStatus(`Copied the ${step.id} command.`);
    } catch {
      setCopyStatus('Couldn’t copy automatically. Select and copy the command above.');
    }
  };

  useEffect(() => {
    if (selected) setFocusedId(selected);
  }, [selected]);

  const activeTab: AgentsTab =
    tab === 'archived' && archived.length === 0 ? 'yours' : tab;

  const visibleAgents = useMemo(
    () => (activeTab === 'archived' ? [...archived] : sortByOrder(agents, order)),
    [activeTab, archived, agents, order],
  );

  const commitOrder = (nextIds: string[]) => {
    setOrder(nextIds);
    writeStoredOrder(nextIds);
  };

  const moveAgent = (fromId: string, toId: string) => {
    if (activeTab !== 'yours' || fromId === toId) return;
    const ids = visibleAgents.map((a) => a.id);
    const fromIdx = ids.indexOf(fromId);
    const toIdx = ids.indexOf(toId);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    commitOrder(next);
  };

  const tabs: TabItem<AgentsTab>[] = [
    { value: 'yours', label: 'Your agents', panelId: 'agents-yours' },
    ...(archived.length > 0
      ? [
          {
            value: 'archived' as const,
            label: `Archived (${archived.length})`,
            panelId: 'agents-archived',
          },
        ]
      : []),
  ];

  // Roving tabIndex: selected item, else last focused item in this list, else first item.
  const tabbableId = useMemo(() => {
    if (selected && visibleAgents.some((a) => a.id === selected)) return selected;
    if (focusedId && visibleAgents.some((a) => a.id === focusedId)) return focusedId;
    return visibleAgents[0]?.id ?? null;
  }, [selected, focusedId, visibleAgents]);

  const focusAgentRow = (id: string) => {
    setFocusedId(id);
    requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLElement>(`button[data-agent="${CSS.escape(id)}"]`)
        ?.focus();
    });
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLButtonElement) || !target.dataset.agent) {
      return;
    }
    const id = target.dataset.agent;
    const index = visibleAgents.findIndex((item) => item.id === id);
    if (index < 0) return;

    // Alt+Shift+ArrowUp / ArrowDown reorders rows in "Your agents"
    if (
      activeTab === 'yours' &&
      event.altKey &&
      event.shiftKey &&
      (event.key === 'ArrowUp' || event.key === 'ArrowDown')
    ) {
      const delta = event.key === 'ArrowUp' ? -1 : 1;
      const nextIdx = index + delta;
      if (nextIdx >= 0 && nextIdx < visibleAgents.length) {
        event.preventDefault();
        moveAgent(visibleAgents[index].id, visibleAgents[nextIdx].id);
        focusAgentRow(visibleAgents[index].id);
      }
      return;
    }

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft'
    ) {
      const delta =
        event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
      const next = Math.max(0, Math.min(visibleAgents.length - 1, index + delta));
      if (next !== index) {
        event.preventDefault();
        const nextAgent = visibleAgents[next];
        if (nextAgent) focusAgentRow(nextAgent.id);
      }
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      if (visibleAgents[0]) focusAgentRow(visibleAgents[0].id);
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      const last = visibleAgents[visibleAgents.length - 1];
      if (last) focusAgentRow(last.id);
      return;
    }
  };

  const handleDragStart = (event: DragEvent<HTMLDivElement>, id: string) => {
    if (activeTab !== 'yours') return;
    setDraggingId(id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>, id: string) => {
    if (!draggingId || activeTab !== 'yours') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dragOverId !== id) setDragOverId(id);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = draggingId || event.dataTransfer.getData('text/plain');
    if (sourceId && sourceId !== targetId) {
      moveAgent(sourceId, targetId);
    }
    setDraggingId(null);
    setDragOverId(null);
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDragOverId(null);
  };

  const onlineCount = useMemo(
    () => agents.filter((a) => a.status === 'online').length,
    [agents],
  );

  const renderRow = (agent: Participant) => {
    const isSelected = selected === agent.id;
    const isTabbable = tabbableId === agent.id;
    const isOnline = agent.status === 'online';
    const subtitle =
      agent.description?.trim() ||
      (isOnline
        ? t('agents:status.readyHint', 'Ready to collaborate in channels and threads.')
        : t('agents:status.offlineHint', 'Offline — reconnect local bridge to resume.'));
    const shortDir = formatShortDir(agent.workingDir);
    const descId = `${listUid}-desc-${agent.id}`;
    const srSummary = [agent.cliId, isOnline ? 'Online' : 'Offline', subtitle]
      .filter(Boolean)
      .join(', ');

    const rowNode = (
      <MagicCard
        radius={280}
        draggable={activeTab === 'yours'}
        data-selected={isSelected || undefined}
        data-unavailable={!isOnline || undefined}
        data-dragging={draggingId === agent.id || undefined}
        data-drag-over={
          dragOverId === agent.id && draggingId && draggingId !== agent.id
            ? ''
            : undefined
        }
        className={styles.agentCard}
        bodyClassName={styles.agentCardBody}
        onDragStart={(event) => handleDragStart(event, agent.id)}
        onDragOver={(event) => handleDragOver(event, agent.id)}
        onDrop={(event) => handleDrop(event, agent.id)}
        onDragEnd={handleDragEnd}
      >
        <div className={styles.cardHeader}>
          <span className={styles.avatarWrap} aria-hidden="true">
            <Avatar
              src={agent.avatarUrl}
              alt=""
              fallback={agent.name}
              fallbackSurface="panel"
              shape="squircle"
              size="fill"
            />
            <span
              className={styles.statusDot}
              data-online={isOnline}
            />
          </span>

          <div className={styles.cardIdentity}>
            <div className={styles.topLine}>
              <button
                type="button"
                className={styles.agentSelectBtn}
                data-agent={agent.id}
                data-selected={isSelected || undefined}
                aria-pressed={isSelected}
                aria-label={agent.name}
                aria-describedby={descId}
                tabIndex={isTabbable ? 0 : -1}
                onFocus={() => setFocusedId(agent.id)}
                onClick={() => onSelect(isSelected ? null : agent.id)}
              >
                <span className={styles.name}>{agent.name}</span>
              </button>
            </div>
            <div className={styles.badgeLine} aria-hidden="true">
              {agent.cliId && (
                <span className={styles.cliPill}>
                  <HarnessIcon cliId={agent.cliId} size={12} />
                  <span>{agent.cliId}</span>
                </span>
              )}
              <span className={styles.presencePill} data-online={isOnline}>
                <span className={styles.presenceDot} />
                <span>{isOnline ? 'Online' : 'Offline'}</span>
              </span>
            </div>
          </div>
        </div>

        <p className={styles.description} aria-hidden="true">
          {subtitle}
        </p>

        <span id={descId} className="sr-only">
          {srSummary}
        </span>

        <div className={styles.cardFooter}>
          {shortDir ? (
            <span
              className={styles.workingDirBadge}
              title={agent.workingDir}
              aria-hidden="true"
            >
              <FolderSimpleIcon size={12} />
              <span>{shortDir}</span>
            </span>
          ) : (
            <span className={styles.cardMetaHint} aria-hidden="true">
              {agent.archived ? 'Archived' : 'Workspace agent'}
            </span>
          )}

          {onOpenDm && (
            <span className={styles.rowActions}>
              <Button
                size="xs"
                variant="subtle"
                onClick={() => onOpenDm(agent)}
              >
                <ChatCircleIcon size={13} aria-hidden="true" />
                <span>Message</span>
              </Button>
            </span>
          )}
        </div>
      </MagicCard>
    );

    return (
      <li key={agent.id} className={styles.agentItem}>
        <ContextMenuRoot>
          <ContextMenuTrigger render={rowNode} />
          <MenuPopup aria-label={`Actions for ${agent.name}`}>
            <MenuItem onClick={() => onSelect(agent.id)}>Open details</MenuItem>
            {onOpenDm && (
              <MenuItem onClick={() => onOpenDm(agent)}>Message</MenuItem>
            )}
          </MenuPopup>
        </ContextMenuRoot>
      </li>
    );
  };

  return (
    <main
      id="main-content"
      tabIndex={-1}
      data-agents-page=""
      data-split-open={selected ? 'true' : undefined}
      className={styles.page}
      aria-label={t('agents:title', 'Agents')}
    >
      <div className={styles.inventory}>
        <header className={styles.heroBanner}>
          <DotPattern size={20} dotRadius={0.95} topWash={false} className={styles.heroDots} />
          <div className={styles.heroInner}>
            <div className={styles.heroCopy}>
              <div className={styles.heroTitleRow}>
                <span className={styles.heroEmblem} aria-hidden="true">
                  <RobotIcon size={18} />
                </span>
                <h1 className={styles.heroTitle}>{t('agents:title', 'Agents')}</h1>
              </div>
              <p className={styles.heroSubtitle}>
                {onCreateLocalAgent
                  ? t(
                      'agents:subtitleDesktop',
                      'Manage local agents running on this computer and remote team agents.',
                    )
                  : t(
                      'agents:subtitle',
                      'Orchestrate local agents and workspace bots across channels and threads.',
                    )}
              </p>
              <div className={styles.kpiStrip} aria-label="Agent summary">
                <span className={styles.kpiPill} data-tone="online">
                  <span className={styles.kpiDot} aria-hidden="true" />
                  <span>{onlineCount} online</span>
                </span>
                <span className={styles.kpiPill}>
                  <span>{agents.length} total</span>
                </span>
                {archived.length > 0 && (
                  <span className={styles.kpiPill}>
                    <span>{archived.length} archived</span>
                  </span>
                )}
              </div>
            </div>

            {visibleAgents.length > 0 && (
              <div className={styles.agentActions}>
                {onCreateLocalAgent && (
                  <Button
                    size="sm"
                    variant="subtle"
                    data-agent-action="connect-remote"
                    onClick={openCliSetup}
                  >
                    Connect from another machine
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="prominent"
                  data-agent-action="new"
                  onClick={onCreateLocalAgent ?? openCliSetup}
                >
                  <PlusIcon size={15} aria-hidden="true" />
                  <span>New agent</span>
                </Button>
              </div>
            )}
          </div>
        </header>

        <div className={styles.content}>
          {tabs.length > 1 && (
            <div className={styles.toolbar}>
              <Tabs
                variant="panel"
                label="Agent tabs"
                value={activeTab}
                onValueChange={setTab}
                items={tabs}
              />
            </div>
          )}

          <section
            id={`agents-${activeTab}`}
            role={tabs.length > 1 ? 'tabpanel' : undefined}
            aria-labelledby={tabs.length > 1 ? `agents-${activeTab}-tab` : undefined}
          >
            {visibleAgents.length > 0 ? (
              <ul
                ref={listRef}
                aria-label={
                  activeTab === 'archived' ? 'Archived agents' : 'Your agents'
                }
                className={styles.bentoGrid}
                data-split-open={selected ? 'true' : undefined}
                onKeyDown={handleListKeyDown}
              >
                {visibleAgents.map(renderRow)}
              </ul>
            ) : onCreateLocalAgent ? (
              <div className={styles.emptyCard}>
                <DotPattern size={20} dotRadius={0.9} topWash={false} className={styles.emptyDots} />
                <div className={styles.emptyInner}>
                  <span className={styles.emptyEmblem} aria-hidden="true">
                    <RobotIcon size={22} />
                  </span>
                  <h2 className={styles.emptyTitle}>Add your first agent</h2>
                  <p className={styles.emptyHint}>
                    Use Codex, Claude Code, or another supported tool to run an agent on this computer.
                  </p>
                  <div className={styles.agentActions}>
                    <Button
                      size="sm"
                      variant="prominent"
                      data-agent-action="new"
                      onClick={onCreateLocalAgent}
                    >
                      <PlusIcon size={15} aria-hidden="true" />
                      <span>New agent</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="subtle"
                      data-agent-action="connect-remote"
                      onClick={openCliSetup}
                    >
                      Connect from another machine
                    </Button>
                  </div>
                </div>
              </div>
            ) : (
              <div className={styles.emptyCard}>
                <DotPattern size={20} dotRadius={0.9} topWash={false} className={styles.emptyDots} />
                <div className={styles.emptyInner}>
                  <span className={styles.emptyEmblem} aria-hidden="true">
                    <RobotIcon size={22} />
                  </span>
                  <h2 className={styles.emptyTitle}>Connect your first agent</h2>
                  <p className={styles.emptyHint}>
                    Use BubAI CLI on the machine running your agent to connect it to
                    this workspace.
                  </p>
                  <div className={styles.agentActions}>
                    <Button
                      size="sm"
                      variant="prominent"
                      data-agent-action="new"
                      onClick={openCliSetup}
                    >
                      <PlusIcon size={15} aria-hidden="true" />
                      <span>Connect your first agent</span>
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <Dialog
        open={showCliSetup}
        onOpenChange={setShowCliSetup}
        title={onCreateLocalAgent ? 'Connect from another machine' : 'Connect a new agent'}
        description="On the computer that will run the agent, install Node.js 22 or later. This example also requires Codex to be installed and signed in."
        actions={
          !onCreateLocalAgent && onOpenWorkshop ? (
            <Button
              variant="primary"
              onClick={() => {
                setShowCliSetup(false);
                onOpenWorkshop();
              }}
            >
              Open Workshop
            </Button>
          ) : undefined
        }
      >
        <div className={styles.commandSetup}>
          <p className={styles.commandHint}>Run each command in order in the agent’s working directory.</p>
          <ol className={styles.commandSteps}>
            {cliSteps.map((step) => (
              <li key={step.id}>
                <span className={styles.commandTitle}>{step.title}</span>
                <div className={styles.commandRow}>
                  <pre className={styles.command}><code>{step.command}</code></pre>
                  <IconButton
                    aria-label={`Copy ${step.id} command`}
                    title={`Copy ${step.id} command`}
                    size="compact"
                    variant="subtle"
                    data-connect-command={step.id}
                    icon={<CopyIcon size={15} aria-hidden="true" />}
                    onClick={() => void copyCommand(step)}
                  />
                </div>
                {step.id === 'login' && (
                  <p className={styles.commandHint}>
                    {onCreateLocalAgent && usesLoopbackServer &&
                      'Use an address the other computer can reach for this BubAI server. '}
                    Complete sign-in before adding the agent.
                    {!communityId && (
                      <> If sign-in lists several workspaces, select yours with <code>bub community use &lt;workspace&gt;</code>.</>
                    )}
                  </p>
                )}
              </li>
            ))}
          </ol>
          <div className={copyStatus ? styles.commandHint : 'sr-only'} role="status">
            {copyStatus}
          </div>
        </div>
      </Dialog>
    </main>
  );
}
