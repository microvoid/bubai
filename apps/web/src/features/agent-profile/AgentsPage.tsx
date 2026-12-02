import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import {
  ChatCircleIcon,
  DotsThreeIcon,
  PlusIcon,
  RobotIcon,
} from '../../design-system/icons';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  ContextMenuRoot,
  ContextMenuTrigger,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { Tabs, type TabItem } from '../../design-system/ui/Tabs';
import type { Participant } from '../messages/types';
import { HarnessIcon } from './HarnessIcon';
import { ProfileBackdrop } from './ProfileBackdrop';
import styles from './AgentsPage.module.css';

type AgentsTab = 'yours' | 'archived';

const AGENT_ORDER_STORAGE_KEY = 'bubai:agent-order';

function readStoredOrder(): string[] {
  try {
    const raw = localStorage.getItem(AGENT_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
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

function sortByOrder<T extends { id: string }>(items: readonly T[], order: readonly string[]): T[] {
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
}: {
  agents: readonly Participant[];
  archived: readonly Participant[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onOpenDm?: (agent: Participant) => void;
}) {
  const [tab, setTab] = useState<AgentsTab>('yours');
  const [setup, setSetup] = useState(false);
  const [order, setOrder] = useState<string[]>(() => readStoredOrder());
  const [focusedId, setFocusedId] = useState<string | null>(selected);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);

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

  const focusAgentCard = (id: string) => {
    setFocusedId(id);
    requestAnimationFrame(() => {
      gridRef.current
        ?.querySelector<HTMLElement>(`[role="option"][data-agent="${CSS.escape(id)}"]`)
        ?.focus();
    });
  };

  const handleGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'option') {
      return;
    }
    const id = target.dataset.agent;
    const index = visibleAgents.findIndex((item) => item.id === id);
    if (index < 0) return;

    // Alt+Shift+ArrowLeft / ArrowRight reorders cards in "Your agents"
    if (
      activeTab === 'yours' &&
      event.altKey &&
      event.shiftKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      const delta = event.key === 'ArrowLeft' ? -1 : 1;
      const nextIdx = index + delta;
      if (nextIdx >= 0 && nextIdx < visibleAgents.length) {
        event.preventDefault();
        moveAgent(visibleAgents[index].id, visibleAgents[nextIdx].id);
        focusAgentCard(visibleAgents[index].id);
      }
      return;
    }

    const cols = gridRef.current
      ? getComputedStyle(gridRef.current).gridTemplateColumns.split(' ').length
      : 1;
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: cols,
      ArrowUp: -cols,
    };

    if (event.key in step) {
      const next = Math.max(0, Math.min(visibleAgents.length - 1, index + step[event.key]));
      if (next !== index) {
        event.preventDefault();
        const nextAgent = visibleAgents[next];
        if (nextAgent) focusAgentCard(nextAgent.id);
      }
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      if (visibleAgents[0]) focusAgentCard(visibleAgents[0].id);
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      const last = visibleAgents[visibleAgents.length - 1];
      if (last) focusAgentCard(last.id);
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const current = visibleAgents[index];
      onSelect(selected === current.id ? null : current.id);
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

  const renderCard = (agent: Participant) => {
    const isSelected = selected === agent.id;
    const isTabbable = tabbableId === agent.id;
    const detail =
      agent.description?.trim() ||
      agent.cliId ||
      (agent.status === 'online' ? 'Online' : 'Offline');

    const cardNode = (
      <div
        role="option"
        tabIndex={isTabbable ? 0 : -1}
        draggable={activeTab === 'yours'}
        data-agent={agent.id}
        data-selected={isSelected || undefined}
        data-unavailable={agent.status === 'offline' || undefined}
        data-dragging={draggingId === agent.id || undefined}
        data-drag-over={
          dragOverId === agent.id && draggingId && draggingId !== agent.id
            ? ''
            : undefined
        }
        aria-selected={isSelected}
        aria-label={agent.name}
        className={styles.agentCard}
        onFocus={() => setFocusedId(agent.id)}
        onDragStart={(event) => handleDragStart(event, agent.id)}
        onDragOver={(event) => handleDragOver(event, agent.id)}
        onDrop={(event) => handleDrop(event, agent.id)}
        onDragEnd={handleDragEnd}
        onClick={() => onSelect(isSelected ? null : agent.id)}
      >
        <ProfileBackdrop src={agent.avatarUrl} />
        <span className={styles.grain} aria-hidden="true" />
        <div
          className={styles.menu}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton
                  aria-label={`Actions for ${agent.name}`}
                  variant={agent.avatarUrl ? 'glass' : 'subtle'}
                  size="sm"
                  icon={<DotsThreeIcon size={16} aria-hidden="true" />}
                />
              }
            />
            <MenuPopup align="end">
              <MenuItem onClick={() => onSelect(agent.id)}>Open details</MenuItem>
              {onOpenDm && (
                <MenuItem onClick={() => onOpenDm(agent)}>Message</MenuItem>
              )}
            </MenuPopup>
          </MenuRoot>
        </div>

        <span className={styles.portrait} aria-hidden="true">
          <Avatar
            src={agent.avatarUrl}
            alt=""
            fallback={agent.name}
            fallbackSurface="panel"
            shape="squircle"
            size="fill"
          />
        </span>

        <span className={styles.identity}>
          <span className={`${styles.name} text-label`}>{agent.name}</span>
          <span className={styles.detail}>
            <HarnessIcon cliId={agent.cliId} size={14} />
            <span className={styles.detailText}>{detail}</span>
          </span>
          {onOpenDm && (
            <span
              className={styles.actions}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <Button
                size="sm"
                variant={agent.avatarUrl ? 'glass' : 'subtle'}
                onClick={() => onOpenDm(agent)}
              >
                <ChatCircleIcon size={15} aria-hidden="true" />
                <span>Message</span>
              </Button>
            </span>
          )}
        </span>
      </div>
    );

    return (
      <ContextMenuRoot key={agent.id}>
        <ContextMenuTrigger render={cardNode} />
        <MenuPopup aria-label={`Actions for ${agent.name}`}>
          <MenuItem onClick={() => onSelect(agent.id)}>Open details</MenuItem>
          {onOpenDm && (
            <MenuItem onClick={() => onOpenDm(agent)}>Message</MenuItem>
          )}
        </MenuPopup>
      </ContextMenuRoot>
    );
  };

  return (
    <main className={styles.page} aria-label="Agents">
      <PanelHeader
        title={
          <Tabs
            variant="navigation"
            label="Agents header"
            value="agents"
            onValueChange={() => {}}
            showSelection={false}
            items={[
              {
                value: 'agents',
                label: 'Agents',
                icon: <RobotIcon size="1rem" />,
              },
            ]}
          />
        }
      />

      <div className={styles.inventory}>
        <div className={styles.content}>
          <div className={styles.toolbar}>
            <Tabs
              variant="panel"
              label="Agent tabs"
              value={activeTab}
              onValueChange={setTab}
              items={tabs}
            />
            {visibleAgents.length > 0 && (
              <Button
                size="sm"
                variant="prominent"
                onClick={() => setSetup(true)}
              >
                <PlusIcon size={16} aria-hidden="true" />
                <span>New agent</span>
              </Button>
            )}
          </div>

          <section
            id={`agents-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`agents-${activeTab}-tab`}
          >
            {visibleAgents.length > 0 ? (
              <div
                ref={gridRef}
                role="listbox"
                aria-label={activeTab === 'archived' ? 'Archived agents' : 'Your agents'}
                className={styles.grid}
                onKeyDown={handleGridKeyDown}
              >
                {visibleAgents.map(renderCard)}
              </div>
            ) : (
              <div className={styles.starts}>
                <button
                  type="button"
                  className={styles.newTile}
                  onClick={() => setSetup(true)}
                >
                  <span className={styles.newLabel}>
                    <PlusIcon size={16} aria-hidden="true" />
                    <span>Connect your first agent</span>
                  </span>
                  <p className={styles.newHint}>
                    Use BubAI CLI on the machine running your agent to connect it to this workspace.
                  </p>
                </button>
              </div>
            )}
          </section>
        </div>
      </div>

      <Dialog
        open={setup}
        onOpenChange={setSetup}
        title="Connect a new agent"
        description="在运行 Agent 的电脑上，用 BubAI CLI 登录当前工作区并连接 Agent。"
      >
        <pre className={styles.command}>
          bub login{'\n'}bub agent add --cli codex
        </pre>
      </Dialog>
    </main>
  );
}
