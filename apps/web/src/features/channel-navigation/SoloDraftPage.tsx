import { useEffect, useRef, useState } from 'react';
import type { Channel, MessageAttachment } from '@buzz-botmux/chat-client';
import { ArrowUpIcon, ChatCircleIcon, PaperclipIcon, XIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { soloClient, type useSoloDirectory } from './NewConversation';
import styles from './ConversationSections.module.css';

type Draft = { id: string; text: string; agent: string; workspace: string; attachments: MessageAttachment[] };
function emptyDraft(): Draft {
  return { id: crypto.randomUUID(), text: '', agent: '', workspace: '', attachments: [] };
}

// Each tab can compose independently. File bytes stay on the authenticated server.
function restore(key: string): Draft {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (draft && typeof draft.id === 'string' && typeof draft.text === 'string' &&
        typeof draft.agent === 'string' && typeof draft.workspace === 'string' && Array.isArray(draft.attachments)) return draft;
  } catch { /* In-memory editing is still available. */ }
  return emptyDraft();
}

export function SoloDraftPage({ active, start, scope, organizationId, directory, close, onCreated }: {
  active: boolean;
  start?: { workspace?: string } | undefined;
  scope: string;
  organizationId?: string | null;
  directory: ReturnType<typeof useSoloDirectory>;
  close: () => void;
  onCreated: (channel: Channel, reveal: boolean) => void;
}) {
  const key = 'bubai:solo-draft:' + scope;
  const [draft, setDraft] = useState(() => restore(key));
  const [busy, setBusy] = useState<'upload' | 'send' | null>(null);
  const [error, setError] = useState('');
  const filePicker = useRef<HTMLInputElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  const visible = useRef(active);
  visible.current = active;
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current?.abort(); };
  }, []);
  useEffect(() => {
    const workspace = start?.workspace;
    if (!request.current && workspace !== undefined) setDraft(current => ({ ...current, workspace }));
  }, [start]);
  useEffect(() => {
    if (active) input.current?.focus();
  }, [active, start]);
  useEffect(() => {
    try {
      if (draft.text || draft.agent || draft.workspace || draft.attachments.length) sessionStorage.setItem(key, JSON.stringify(draft));
      else sessionStorage.removeItem(key);
    } catch { /* Preserve the current tab's in-memory draft. */ }
  }, [draft, key]);
  const assistant = draft.agent || directory.data?.agents[0]?.id || '';
  const validAssistant = !!directory.data?.agents.some(a => a.id === assistant);
  const validWorkspace = !draft.workspace || !!directory.data?.workspaces.some(w => w.id === draft.workspace);
  const canSend = !!organizationId && validAssistant && validWorkspace && (!!draft.text.trim() || draft.attachments.length > 0);

  async function attach(files: File[]) {
    if (!files.length || !organizationId || request.current) return;
    if (draft.attachments.length + files.length > 16) { setError('Choose up to 16 attachments.'); return; }
    const controller = new AbortController();
    request.current = controller;
    setBusy('upload');
    setError('');
    try {
      for (const file of files) {
        const attachment = await soloClient.uploadSoloDraftFile(file, { soloDraftId: draft.id, organizationId }, controller.signal);
        if (mounted.current) setDraft(current => ({ ...current, attachments: [...current.attachments, attachment] }));
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'The file could not be attached.');
    } finally {
      request.current = null;
      if (mounted.current) setBusy(null);
    }
  }

  async function send() {
    if (!canSend || !organizationId || request.current) return;
    request.current = new AbortController();
    setBusy('send');
    setError('');
    try {
      const { channel } = await soloClient.createSoloChat({
        id: draft.id, organizationId, agentId: assistant, workspaceId: draft.workspace || null,
        content: draft.text.trim(), attachments: draft.attachments,
      });
      if (mounted.current) {
        setDraft(emptyDraft());
        onCreated(channel, visible.current);
      }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'Could not start the chat.');
    } finally {
      request.current = null;
      if (mounted.current) setBusy(null);
    }
  }
  if (!active) return null;
  return <section data-solo-draft="" aria-label="New chat" className={styles.solo}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      void attach(Array.from(event.dataTransfer.files));
    }}>
    <PanelHeader title="New chat" icon={<ChatCircleIcon size={16} />} actions={
      <IconButton size="compact" aria-label="Close draft" title="Close draft" icon={<XIcon size={16} />} onClick={close} />
    } />
    <div className={styles.soloBody}><div className={styles.soloColumn}>
      {directory.error && <p role="alert">{directory.error} {organizationId && <Button size="xs" onClick={directory.retry}>Retry</Button>}</p>}
      {directory.data && !directory.data.agents.length && <p>Add a personal assistant before starting a Solo chat.</p>}
      {error && <p role="alert">{error}</p>}
      <form className={styles.soloComposer} onSubmit={event => { event.preventDefault(); void send(); }}>
        <textarea ref={input} aria-label="Message" placeholder="Message your agents" rows={3} value={draft.text} disabled={busy === 'send'}
          onChange={e => { const text = e.target.value; setDraft(current => ({ ...current, text })); }} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 && !e.shiftKey && !e.altKey) { e.preventDefault(); void send(); }
          }} />
        {draft.attachments.map(file => <Button key={file.id} type="button" variant="quiet" size="xs" disabled={!!busy}
          aria-label={'Remove ' + file.name} onClick={() => setDraft(current => ({ ...current, attachments: current.attachments.filter(a => a.id !== file.id) }))}>
          {file.name} ×
        </Button>)}
        <div className={styles.soloTools}>
          <IconButton type="button" size="sm" aria-label="Attach files" title="Attach files" disabled={!!busy || !organizationId}
            onClick={() => filePicker.current?.click()} icon={<PaperclipIcon size={17} />} />
          <input type="file" ref={filePicker} hidden multiple onChange={e => {
            const files = Array.from(e.target.files ?? []); e.target.value = ''; void attach(files);
          }} />
          <select aria-label="Assistant" title="Assistant" disabled={!!busy} value={validAssistant ? assistant : ''}
            onChange={e => { const agent = e.target.value; setDraft(current => ({ ...current, agent })); }}>
            {!validAssistant && <option value="">Choose an assistant</option>}
            {directory.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
          <select aria-label="Solo workspace" title="Solo workspace" disabled={!!busy} value={draft.workspace}
            onChange={e => { const workspace = e.target.value; setDraft(current => ({ ...current, workspace })); }}>
            <option value="">Solo</option>
            {directory.data?.workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <IconButton type="submit" size="sm" variant="solid" shape="round" aria-label="Start chat" title="Start chat"
            disabled={!canSend || !!busy} loading={busy === 'send'} icon={<ArrowUpIcon size={16} />} />
        </div>
        {busy === 'upload' && <p role="status">Attaching files…</p>}
      </form>
    </div></div>
  </section>;
}
