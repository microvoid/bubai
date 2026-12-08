import { mobileI18n } from '@/i18n';

export function displayLabel(value: string): string {
  switch (value.toLowerCase()) {
    case 'owner':
      return mobileI18n.t('common:labels.owner', 'Owner');
    case 'admin':
      return mobileI18n.t('common:labels.admin', 'Admin');
    case 'member':
      return mobileI18n.t('common:labels.member', 'Member');
    case 'guest':
      return mobileI18n.t('common:labels.guest', 'Guest');
    case 'active':
      return mobileI18n.t('common:status.active');
    case 'idle':
      return mobileI18n.t('common:status.idle', 'Idle');
    case 'running':
      return mobileI18n.t('common:status.running', 'Running');
    case 'pending':
      return mobileI18n.t('common:status.pending');
    case 'waiting':
      return mobileI18n.t('common:status.waiting', 'Waiting');
    case 'ready':
      return mobileI18n.t('common:status.ready', 'Ready');
    case 'closed':
      return mobileI18n.t('common:status.closed', 'Closed');
    case 'stopped':
      return mobileI18n.t('common:status.stopped', 'Stopped');
    case 'completed':
      return mobileI18n.t('agents:progress.status.completed');
    case 'failed':
      return mobileI18n.t('common:status.failed', 'Failed');
    case 'disconnected':
      return mobileI18n.t('common:status.disconnected');
    case 'online':
      return mobileI18n.t('common:status.online');
    case 'offline':
      return mobileI18n.t('common:status.offline');
    case 'live':
      return mobileI18n.t('common:status.live', 'Live');
    default:
      return value;
  }
}
