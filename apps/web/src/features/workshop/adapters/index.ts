import { createElement } from 'react';
import { translate } from '../../../shared/i18n/service';
import styles from '../WorkshopPage.module.css';
import { botCapabilityAdapter } from './bot-capability.adapter';
import { botTemplateAdapter } from './bot-template.adapter';
import { remoteBotAdapter } from './remote-bot.adapter';
import type { WorkshopAdapterLabels, WorkshopKindAdapter } from './types';

const fallbackAdapter: WorkshopKindAdapter = {
  kind: 'custom',
  kindLabel: 'Plugin',
  filterLabel: 'Other',
  sectionTitle: 'Other Plugins',
  sectionSubtitle: 'Custom workspace plugins',
  order: 99,
  supportsSecretRotation: false,
  getLabels: () => ({
    kindLabel: translate('agents:workshop.kinds.fallback.kindLabel', 'Plugin'),
    filterLabel: translate('agents:workshop.kinds.fallback.filterLabel', 'Other'),
    sectionTitle: translate('agents:workshop.kinds.fallback.sectionTitle', 'Other Plugins'),
    sectionSubtitle: translate(
      'agents:workshop.kinds.fallback.sectionSubtitle',
      'Custom workspace plugins',
    ),
  }),
  resolveTransportMode: () => 'webhook',
  resolveStatus(installation) {
    if (installation.status === 'degraded') {
      return {
        state: 'degraded',
        label: translate('agents:workshop.remote.statusDegraded', 'Degraded'),
      };
    }
    return {
      state: 'active',
      label:
        installation.status && installation.status !== 'active'
          ? installation.status
          : translate('agents:workshop.remote.statusActive', 'Active'),
    };
  },
  getPrimaryAction: () => null,
  renderActivation: () =>
    createElement(
      'span',
      { className: styles.fieldHint },
      translate(
        'agents:workshop.kinds.fallback.noActivation',
        'No additional activation steps required.',
      ),
    ),
  renderDiagnostics: () =>
    createElement(
      'span',
      { className: styles.fieldHint },
      translate(
        'agents:workshop.kinds.fallback.noDiagnostics',
        'No diagnostics available for this plugin kind.',
      ),
    ),
};

const ADAPTER_REGISTRY: Record<string, WorkshopKindAdapter> = {
  [botTemplateAdapter.kind]: botTemplateAdapter,
  [botCapabilityAdapter.kind]: botCapabilityAdapter,
  [remoteBotAdapter.kind]: remoteBotAdapter,
};

export function getWorkshopKindAdapter(kind: string): WorkshopKindAdapter {
  return ADAPTER_REGISTRY[kind] ?? fallbackAdapter;
}

export function listWorkshopKindAdapters(): WorkshopKindAdapter[] {
  return Object.values(ADAPTER_REGISTRY).sort((a, b) => a.order - b.order);
}

export function resolveWorkshopAdapterLabels(
  adapter: WorkshopKindAdapter,
): WorkshopAdapterLabels {
  return (
    adapter.getLabels?.() ?? {
      kindLabel: adapter.kindLabel,
      filterLabel: adapter.filterLabel,
      sectionTitle: adapter.sectionTitle,
      sectionSubtitle: adapter.sectionSubtitle,
    }
  );
}

export type {
  WorkshopAdapterContext,
  WorkshopAdapterLabels,
  WorkshopKindAdapter,
  WorkshopPrimaryAction,
  WorkshopResolvedStatus,
  WorkshopResolveStatusOptions,
} from './types';
