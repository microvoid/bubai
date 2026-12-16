import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '../../design-system/ui/Avatar';
import { Badge } from '../../design-system/ui/Badge';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { useToastNotification } from '../../design-system/ui/Toast';
import {
  ArrowLeftIcon,
  ArrowsClockwiseIcon,
  ArrowsInIcon,
  ArrowsOutIcon,
  CaretDownIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  DotsThreeIcon,
  PlayIcon,
  StopIcon,
  TerminalWindowIcon,
  XIcon,
} from '../../design-system/icons/index';
import { TerminalHeader } from '../../design-system/magic';
import { writeClipboardText } from '../../shared/clipboard';
import styles from './TerminalPane.module.css';

export interface TerminalSessionOption {
  sessionId: string;
  label: string;
  state: string;
  workingDir?: string;
}

export interface TerminalPaneProps {
  sessionId: string;
  agent?: {
    id: string;
    name: string;
    avatarUrl?: string;
    cliId?: string;
    status: 'online' | 'offline';
    workingDir?: string;
  };
  sessionLabel?: string;
  sessionState?: string;
  workingDir?: string;
  siblingSessions: readonly TerminalSessionOption[];
  terminalUrl: string | null;
  terminalLinkLoaded: boolean;
  historyContent: string | null;
  showingHistory: boolean;
  actionBusy: string | null;
  expanded: boolean;
  canReturnToProfile: boolean;
  onReturnToProfile?: () => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onSessionAction: (op: 'resume' | 'restart' | 'close') => void;
  onToggleHistory: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
}

export function TerminalPane({
  sessionId,
  agent,
  sessionLabel,
  sessionState = 'active',
  workingDir,
  siblingSessions,
  terminalUrl,
  terminalLinkLoaded,
  historyContent,
  showingHistory,
  actionBusy,
  expanded,
  canReturnToProfile,
  onReturnToProfile,
  onOpenAgentProfile,
  onSelectSession,
  onSessionAction,
  onToggleHistory,
  onToggleExpand,
  onClose,
}: TerminalPaneProps) {
  const { t } = useTranslation(['agents', 'common']);
  const notify = useToastNotification();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const normalizedState = sessionState.toLowerCase();
  const isLive = normalizedState !== 'closed' && normalizedState !== 'offline';
  const shortId = sessionId.slice(0, 8);
  const displayLabel = sessionLabel || shortId;
  const effectiveWorkingDir = workingDir || agent?.workingDir;

  const handleCopySessionId = () => {
    void writeClipboardText(sessionId)
      .then(() => {
        setCopied(true);
        notify(t('common:feedback.copySuccess', 'Copied to clipboard'), 'success');
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {
        setCopied(false);
        notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
      });
  };

  return (
    <aside className={styles.pane} aria-label={t('agents:terminal.title', 'Terminal')}>
      {/* Semantic Top Bar */}
      <header className={styles.header}>
        <div className={styles.identity}>
          {canReturnToProfile && onReturnToProfile && (
            <IconButton
              hint="familiar"
              size="sm"
              aria-label={t('agents:terminal.backToProfile', 'Back to agent profile')}
              title={t('agents:terminal.backToProfile', 'Back to agent profile')}
              icon={<ArrowLeftIcon size={15} />}
              onClick={onReturnToProfile}
            />
          )}

          {agent ? (
            <button
              type="button"
              className={styles.agentNameBtn}
              onClick={() => onOpenAgentProfile?.(agent.id)}
              title={t('agents:terminal.viewAgentProfile', 'View {name} profile', { name: agent.name })}
            >
              <Avatar
                src={agent.avatarUrl}
                alt={agent.name}
                fallback={agent.name}
                size="tiny"
                shape="squircle"
                statusBadge={agent.status === 'online' ? 'online' : 'offline'}
              />
              <span className={styles.agentName}>{agent.name}</span>
            </button>
          ) : (
            <div className={styles.titleStack}>
              <TerminalWindowIcon size={16} />
              <span className={styles.agentName}>{t('agents:terminal.title', 'Terminal')}</span>
            </div>
          )}

          {siblingSessions.length > 1 ? (
            <MenuRoot>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    className={styles.sessionSwitcher}
                    title={t('agents:terminal.switchSession', 'Switch to another session of this agent')}
                  >
                    <span className={styles.sessionSwitcherLabel}>{displayLabel}</span>
                    <CaretDownIcon size={12} />
                  </button>
                }
              />
              <MenuPopup size="compact" align="start" sideOffset={6}>
                {siblingSessions.map((opt) => (
                  <MenuItem
                    key={opt.sessionId}
                    onClick={() => onSelectSession(opt.sessionId)}
                  >
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {opt.label}
                    </span>
                    {opt.sessionId === sessionId && <CheckIcon size={14} />}
                  </MenuItem>
                ))}
              </MenuPopup>
            </MenuRoot>
          ) : (
            <span className={styles.sessionPillStatic} title={sessionId}>
              {displayLabel}
            </span>
          )}

          {agent?.cliId && <Badge size="xs">{agent.cliId}</Badge>}
        </div>

        <div className={styles.actions}>
          <IconButton
            hint="familiar"
            size="sm"
            aria-label={showingHistory ? t('agents:terminal.backToLive', 'Back to live terminal') : t('agents:terminal.viewHistory', 'View session history')}
            title={showingHistory ? t('agents:terminal.backToLive', 'Back to live terminal') : t('agents:terminal.viewHistory', 'View session history')}
            icon={showingHistory ? <TerminalWindowIcon size={15} /> : <ClockIcon size={15} />}
            onClick={onToggleHistory}
          />
          <IconButton
            hint="familiar"
            size="sm"
            aria-label={t('agents:terminal.restartSession', 'Restart session')}
            title={t('agents:terminal.restartSession', 'Restart session')}
            disabled={actionBusy !== null}
            icon={<ArrowsClockwiseIcon size={15} />}
            onClick={() => onSessionAction('restart')}
          />
          <IconButton
            hint="familiar"
            size="sm"
            aria-label={expanded ? t('agents:terminal.restoreWidth', 'Restore standard width') : t('agents:terminal.expandWidth', 'Expand width')}
            title={expanded ? t('agents:terminal.restoreWidth', 'Restore standard width') : t('agents:terminal.expandWidth', 'Expand width')}
            icon={expanded ? <ArrowsInIcon size={15} /> : <ArrowsOutIcon size={15} />}
            onClick={onToggleExpand}
          />

          <MenuRoot>
            <MenuTrigger
              render={
                <IconButton
                  hint="familiar"
                  size="sm"
                  aria-label={t('agents:terminal.moreActions', 'More actions')}
                  title={t('agents:terminal.moreActions', 'More actions')}
                  icon={<DotsThreeIcon size={16} />}
                />
              }
            />
            <MenuPopup size="compact" align="end" sideOffset={6}>
              <MenuItem
                disabled={actionBusy !== null}
                onClick={() => onSessionAction('resume')}
              >
                <PlayIcon size={14} />
                <span>{t('agents:terminal.resumeSession', 'Resume session')}</span>
              </MenuItem>
              <MenuItem onClick={handleCopySessionId}>
                <CopyIcon size={14} />
                <span>{t('agents:terminal.copySessionId', 'Copy Session ID')}</span>
              </MenuItem>
              <MenuItem
                tone="danger"
                disabled={actionBusy !== null}
                onClick={() => onSessionAction('close')}
              >
                <StopIcon size={14} />
                <span>{t('agents:terminal.closeSession', 'Close session')}</span>
              </MenuItem>
            </MenuPopup>
          </MenuRoot>

          <IconButton
            hint="familiar"
            size="sm"
            aria-label={t('agents:terminal.closeTerminal', 'Close terminal')}
            title={t('agents:terminal.closeTerminal', 'Close terminal')}
            icon={<XIcon size={16} />}
            onClick={onClose}
          />
        </div>
      </header>

      {/* Inset Framed Terminal Container */}
      <div className={styles.stage}>
        <div className={styles.frame}>
          <TerminalHeader
            title={`${agent?.cliId || 'shell'} — ${displayLabel}`}
            rightSlot={
              <span className={styles.frameLivePill} data-live={isLive ? 'true' : undefined}>
                <span className={`${styles.statusDot} ${isLive ? styles.statusDotLive : ''}`} />
                <span>{showingHistory ? 'history' : isLive ? 'live' : sessionState}</span>
              </span>
            }
          />
          <div className={styles.viewport}>
            {showingHistory ? (
              <pre className={styles.historyPre}>
                {historyContent ?? t('agents:terminal.loadingHistory', 'Loading session history...')}
              </pre>
            ) : terminalUrl ? (
              <iframe
                src={terminalUrl}
                title={`${agent?.name || t('agents:terminal.title', 'Terminal')} · ${displayLabel}`}
                className={styles.iframe}
              />
            ) : (
              <div className={styles.placeholder}>
                <TerminalWindowIcon size={22} />
                <span>
                  {terminalLinkLoaded
                    ? t('agents:terminal.unavailable', 'Terminal is not available for this Botmux session.')
                    : t('agents:terminal.connecting', 'Connecting to Botmux native terminal...')}
                </span>
              </div>
            )}
          </div>

          <footer className={styles.statusBar}>
            <div className={styles.statusLeft}>
              <span className={styles.statusIndicator}>
                <span
                  className={`${styles.statusDot} ${isLive ? styles.statusDotLive : ''}`}
                />
                <span>{actionBusy ? `${actionBusy}…` : sessionState}</span>
              </span>
              {effectiveWorkingDir && (
                <span className={styles.workingDir} title={effectiveWorkingDir}>
                  {effectiveWorkingDir}
                </span>
              )}
            </div>
            <button
              type="button"
              className={styles.sessionIdBtn}
              onClick={handleCopySessionId}
              title={t('agents:terminal.copyFullSessionId', 'Click to copy full Session ID: {sessionId}', { sessionId })}
            >
              {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              <span>{copied ? t('common:actions.copied') : shortId}</span>
            </button>
          </footer>
        </div>
      </div>
    </aside>
  );
}
