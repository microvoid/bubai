import { createElement } from 'react';
import styles from '../WorkshopPage.module.css';
import { botTemplateAdapter } from './bot-template.adapter';
import { remoteBotAdapter } from './remote-bot.adapter';
import type { WorkshopKindAdapter } from './types';

const fallbackAdapter: WorkshopKindAdapter = {
  kind: 'custom',
  kindLabel: 'Plugin',
  filterLabel: 'Other',
  sectionTitle: 'Other Plugins',
  sectionSubtitle: 'Custom workspace plugins',
  order: 99,
  supportsSecretRotation: false,
  resolveTransportMode: () => 'webhook',
  resolveStatus(installation) {
    if (installation.status === 'degraded') {
      return { state: 'degraded', label: 'Degraded' };
    }
    return { state: 'active', label: installation.status || 'Active' };
  },
  getPrimaryAction: () => null,
  renderActivation: () =>
    createElement('span', { className: styles.fieldHint }, 'No additional activation steps required.'),
  renderDiagnostics: () =>
    createElement('span', { className: styles.fieldHint }, 'No diagnostics available for this plugin kind.'),
};

const ADAPTER_REGISTRY: Record<string, WorkshopKindAdapter> = {
  [botTemplateAdapter.kind]: botTemplateAdapter,
  [remoteBotAdapter.kind]: remoteBotAdapter,
};

export function getWorkshopKindAdapter(kind: string): WorkshopKindAdapter {
  return ADAPTER_REGISTRY[kind] ?? fallbackAdapter;
}

export function listWorkshopKindAdapters(): WorkshopKindAdapter[] {
  return Object.values(ADAPTER_REGISTRY).sort((a, b) => a.order - b.order);
}

export type {
  WorkshopAdapterContext,
  WorkshopKindAdapter,
  WorkshopPrimaryAction,
  WorkshopResolvedStatus,
  WorkshopResolveStatusOptions,
} from './types';
