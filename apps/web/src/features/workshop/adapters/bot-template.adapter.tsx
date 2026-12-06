import { useEffect, useState } from 'react';
import { resolveBotTemplateStatus } from '@bubx/bot-adapters/workshop';
import {
  ChatsCircleIcon,
  CheckIcon,
  CopyIcon,
  PlugIcon,
  TerminalWindowIcon,
} from '../../../design-system/icons';
import { Badge } from '../../../design-system/ui/Badge';
import { Button } from '../../../design-system/ui/Button';
import { IconButton } from '../../../design-system/ui/IconButton';
import styles from '../WorkshopPage.module.css';
import type { WorkshopAdapterContext, WorkshopKindAdapter } from './types';

interface PreflightItem {
  id?: string;
  label?: string;
  check?: {
    type?: string;
    bin?: string;
    cmd?: string;
    name?: string;
    installHint?: string;
    fixHint?: string;
    hint?: string;
  };
}

function getPreflightItems(spec?: Record<string, unknown>): PreflightItem[] {
  const raw = (spec as { preflight?: unknown } | undefined)?.preflight;
  return Array.isArray(raw) ? (raw as PreflightItem[]) : [];
}

function useIsTouchMobile(): boolean {
  const [isTouchMobile, setIsTouchMobile] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(pointer: coarse) and (max-width: 760px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: coarse) and (max-width: 760px)');
    const onChange = (event: MediaQueryListEvent) => setIsTouchMobile(event.matches);
    setIsTouchMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isTouchMobile;
}

function BotTemplateActivation({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { installation, plugin, status, copiedKey, copyText } = ctx;
  const applyCmd = `bub workshop apply ${installation.id}`;
  const preflightItems = getPreflightItems(plugin.spec);
  const preflightSummary = preflightItems
    .map((item) => item.check?.bin || item.check?.cmd || item.label || '')
    .filter(Boolean);
  const isTouchMobile = useIsTouchMobile();

  return (
    <div className={styles.activationBlock}>
      <div className={styles.activationHeader}>
        <span className={styles.activationTitle}>
          <TerminalWindowIcon size={15} />
          <span>
            {status.state === 'offline'
              ? 'Reconnect local CLI'
              : 'Activate in your computer terminal'}
          </span>
        </span>
      </div>

      {isTouchMobile && (
        <p className={styles.activationNote}>
          This plugin runs via a local CLI on your computer. Copy and run the command below on your machine — this panel updates automatically once connected.
        </p>
      )}

      <div className={styles.codeRow}>
        <span className={styles.codeText}>{applyCmd}</span>
        <IconButton
          aria-label="Copy activation command"
          title={copiedKey === 'cli' ? 'Copied' : 'Copy command'}
          icon={copiedKey === 'cli' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          onClick={() => copyText('cli', applyCmd)}
        />
      </div>

      {preflightSummary.length > 0 && (
        <div className={styles.cliPrereq}>
          Requires: {preflightSummary.join(' · ')}
        </div>
      )}

      <div className={styles.liveDetectRow}>
        <span className={styles.statusDot} data-state={status.state}>
          {status.state === 'offline'
            ? 'Waiting for local daemon to reconnect…'
            : 'Listening for local CLI connection…'}
        </span>
      </div>
    </div>
  );
}

export const botTemplateAdapter: WorkshopKindAdapter = {
  kind: 'bot-template',
  kindLabel: 'CLI Template',
  filterLabel: 'CLI Templates',
  sectionTitle: 'CLI Bot Templates',
  sectionSubtitle: 'Local CLI tools hydrated via Driver × Spec',
  order: 10,
  supportsSecretRotation: false,

  resolveTransportMode: () => 'cli',

  resolveStatus(installation, _plugin, agents) {
    return resolveBotTemplateStatus(installation, agents);
  },

  getPrimaryAction(ctx) {
    const agent = ctx.status.matchedAgent;
    if (ctx.status.state !== 'active' || !agent || !ctx.onTryAgent) {
      return null;
    }
    return {
      label: 'Try in DM',
      icon: <ChatsCircleIcon size={15} />,
      onClick: () => ctx.onTryAgent?.(agent),
    };
  },

  getDiagnosticsCount({ plugin }) {
    const items = getPreflightItems(plugin.spec);
    return items.length > 0 ? items.length : null;
  },

  renderActivation(ctx) {
    return <BotTemplateActivation ctx={ctx} />;
  },

  renderDiagnostics(ctx) {
    const { plugin, status, testResult, testing, onTest } = ctx;
    const preflightItems = getPreflightItems(plugin.spec);

    return (
      <>
        <div className={styles.healthCard}>
          <div className={styles.healthMeta}>
            <span className={styles.fieldLabel}>Local runtime</span>
            <span className={styles.healthUrl}>
              {status.detail || status.label}
            </span>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={testing}
            onClick={onTest}
          >
            <PlugIcon size={14} />
            {testing ? 'Checking…' : 'Preflight check'}
          </Button>
        </div>

        {testResult && (
          <div
            className={styles.statusBanner}
            data-tone={testResult.ok ? 'success' : 'error'}
          >
            {testResult.message || (testResult.ok ? 'Preflight check passed.' : 'Preflight check failed.')}
          </div>
        )}

        <div className={styles.section}>
          <h4 className={styles.sectionTitle}>Prerequisites</h4>
          {preflightItems.length === 0 ? (
            <span className={styles.fieldHint}>No extra local prerequisites declared.</span>
          ) : (
            <div className={styles.deliveryList}>
              {preflightItems.map((item, idx) => (
                <div className={styles.deliveryRow} key={item.id ?? idx}>
                  <div className={styles.deliveryRowTop}>
                    <span className={styles.deliveryEvent}>
                      {item.label || item.check?.bin || item.check?.cmd || 'Check'}
                    </span>
                    <Badge tone="neutral">{item.check?.type ?? 'check'}</Badge>
                  </div>
                  {(item.check?.installHint || item.check?.fixHint || item.check?.hint) && (
                    <div className={styles.deliveryMeta}>
                      {item.check?.installHint || item.check?.fixHint || item.check?.hint}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </>
    );
  },
};
