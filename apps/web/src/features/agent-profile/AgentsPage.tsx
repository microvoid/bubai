import { useState } from 'react';
import { RobotIcon, CaretDownIcon, CaretRightIcon } from '../../design-system/icons';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import type { Participant } from '../messages/types';
import styles from './AgentsPage.module.css';

export function AgentsPage({ agents, archived, selected, onSelect }: {
  agents: readonly Participant[];
  archived: readonly Participant[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const [setup, setSetup] = useState(false);
  const row = (agent: Participant) => (
    <button key={agent.id} type="button" className={styles.agent} aria-label={agent.name}
      aria-pressed={selected === agent.id} onClick={() => onSelect(agent.id)}>
      <Avatar src={agent.avatarUrl} alt="" fallback={agent.name} shape="squircle" size="small"
        statusBadge={agent.status} />
      <span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}</span>
      <small>{agent.cliId}</small>
    </button>
  );

  return (
    <main className={styles.page} aria-label="Agents">
      <PanelHeader title="Agents" icon={<RobotIcon size={16} />} />
      <div className={styles.scroller}><div className={styles.directory}>
        <div className={styles.tools}><h2>Your agents</h2>
          <Button size="sm" variant="primary" onClick={() => setSetup(true)}>New agent</Button>
        </div>
        <div className={styles.list}>{agents.length ? agents.map(row) : <p>No agents in this workspace yet.</p>}</div>
        {archived.length > 0 && <>
          <button className={styles.archive} aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? <CaretDownIcon size={16} /> : <CaretRightIcon size={16} />} 已归档 ({archived.length})
          </button>
          {showArchived && <div className={styles.list}>{archived.map(row)}</div>}
        </>}
      </div></div>
      <Dialog open={setup} onOpenChange={setSetup} title="Connect a new agent" description="在运行 Agent 的电脑上，用 BubAI CLI 登录当前工作区并连接 Agent。">
        <pre className={styles.command}>bub login{'\n'}bub agent add --cli codex</pre>
      </Dialog>
    </main>
  );
}
