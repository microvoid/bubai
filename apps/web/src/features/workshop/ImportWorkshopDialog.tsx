import { useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Input } from '../../design-system/ui/Input';
import type { WorkshopPluginManifest } from './types';
import { importWorkshopPlugin } from './workshop-api';
import styles from './WorkshopPage.module.css';

const SAMPLE_MANIFEST = JSON.stringify(
  {
    id: 'community.my-remote-bot',
    version: '1.0.0',
    kind: 'remote-bot',
    name: 'My Remote Bot',
    tagline: 'Custom stateless webhook bot deployed on my VPS or Worker.',
    category: 'remote',
    author: { name: 'Community' },
    icon: { type: 'emoji', value: '🚀', background: '#1e293b', glyph: 'webhook', tone: 'blue' },
    source: { type: 'custom' },
    permissions: ['bot:provision', 'network:outbound'],
    configSchema: {
      type: 'object',
      required: ['endpointUrl'],
      properties: {
        endpointUrl: {
          type: 'string',
          title: 'Webhook Endpoint URL',
          format: 'uri',
          'x-placeholder': 'https://my-bot.example.com/bub/webhook',
          'x-group': 'basic',
        },
        apiKey: {
          type: 'string',
          title: 'Upstream API Key',
          'x-secret': true,
          'x-group': 'advanced',
        },
      },
    },
    secretFields: ['apiKey'],
    onboarding: {
      examples: [
        { label: 'Ping my remote bot', prompt: 'Hello! Can you summarize today’s updates?' },
      ],
    },
    spec: {
      transport: 'webhook',
      provider: 'custom',
      supportsPing: true,
    },
  },
  null,
  2,
);

export function ImportWorkshopDialog({
  open,
  serverHttp,
  onOpenChange,
  onImported,
}: {
  open: boolean;
  serverHttp: string;
  onOpenChange: (open: boolean) => void;
  onImported: (plugin: WorkshopPluginManifest) => void;
}) {
  const [sourceUrl, setSourceUrl] = useState('');
  const [manifestText, setManifestText] = useState(SAMPLE_MANIFEST);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleImport = async () => {
    setError(null);
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(manifestText) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Manifest must be a JSON object');
      }
      parsed = raw as Record<string, unknown>;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid JSON');
      return;
    }

    setSubmitting(true);
    try {
      const plugin = await importWorkshopPlugin(serverHttp, {
        manifest: parsed,
        sourceUrl: sourceUrl.trim() || undefined,
      });
      onImported(plugin);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import plugin');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Import Workshop plugin"
      description="Paste a declarative workshop.json manifest (bot-template or remote-bot). No untrusted code is executed on the server."
      size="wide"
      actions={
        <>
          <Button variant="quiet" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={submitting} onClick={() => void handleImport()}>
            {submitting ? 'Importing…' : 'Import plugin'}
          </Button>
        </>
      }
    >
      <div className={styles.dialogStack}>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="workshop-import-source-url">
            Source Repository URL (optional)
          </label>
          <Input
            id="workshop-import-source-url"
            placeholder="https://github.com/org/my-bub-plugin"
            value={sourceUrl}
            onChange={(e) => setSourceUrl(e.target.value)}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="workshop-import-manifest">
            workshop.json Manifest
          </label>
          <textarea
            id="workshop-import-manifest"
            className={styles.textarea}
            value={manifestText}
            onChange={(e) => setManifestText(e.target.value)}
            spellCheck={false}
          />
        </div>
        {error && (
          <div className={styles.statusBanner} data-tone="error">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
