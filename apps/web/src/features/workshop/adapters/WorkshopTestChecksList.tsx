import { useTranslation } from 'react-i18next';
import { CheckCircleIcon, WarningCircleIcon } from '../../../design-system/icons';
import type { WorkshopTestResult } from '../types';
import styles from '../WorkshopPage.module.css';

type TestCheckItem = NonNullable<WorkshopTestResult['checks']>[number];
type AgentsT = ReturnType<typeof useTranslation<'agents'>>['t'];

function localizeCheckName(item: TestCheckItem, t: AgentsT): string {
  const params = item.params ?? {};
  switch (item.code) {
    case 'bot_online':
      return t('workshop.staticServe.checks.botOnline', { defaultValue: item.name });
    case 'protocol_v1':
      return t('workshop.staticServe.checks.protocolV1', { defaultValue: item.name });
    case 'mount_readable':
      return t('workshop.staticServe.checks.mountReadable', {
        defaultValue: item.name,
        mount: params.mount ?? '',
      });
    case 'isolated_origin':
      return t('workshop.staticServe.checks.isolatedOrigin', { defaultValue: item.name });
    default:
      return item.name;
  }
}

function localizeCheckDetail(item: TestCheckItem, t: AgentsT): string {
  const params = item.params ?? {};
  switch (item.detailCode) {
    case 'bot_online_connected':
      return t('workshop.staticServe.checks.botOnlineConnected', { defaultValue: item.detail, ...params });
    case 'bot_online_offline':
      return t('workshop.staticServe.checks.botOnlineOffline', { defaultValue: item.detail, ...params });
    case 'protocol_v1_supported':
      return t('workshop.staticServe.checks.protocolV1Supported', { defaultValue: item.detail, ...params });
    case 'protocol_v1_unsupported':
      return t('workshop.staticServe.checks.protocolV1Unsupported', { defaultValue: item.detail, ...params });
    case 'protocol_v1_offline':
      return t('workshop.staticServe.checks.protocolV1Offline', { defaultValue: item.detail, ...params });
    case 'mount_disabled':
      return t('workshop.staticServe.checks.mountDisabled', { defaultValue: item.detail, ...params });
    case 'mount_upstream_valid':
      return t('workshop.staticServe.checks.mountUpstreamValid', { defaultValue: item.detail, ...params });
    case 'mount_upstream_invalid':
      return t('workshop.staticServe.checks.mountUpstreamInvalid', { defaultValue: item.detail, ...params });
    case 'mount_bot_offline':
      return t('workshop.staticServe.checks.mountBotOffline', { defaultValue: item.detail, ...params });
    case 'mount_rejected':
      return t('workshop.staticServe.checks.mountRejected', { defaultValue: item.detail, ...params });
    case 'mount_readable_empty':
      return t('workshop.staticServe.checks.mountReadableEmpty', { defaultValue: item.detail, ...params });
    case 'mount_readable_http':
      return t('workshop.staticServe.checks.mountReadableHttp', { defaultValue: item.detail, ...params });
    case 'mount_probe_failed':
      return t('workshop.staticServe.checks.mountProbeFailed', { defaultValue: item.detail, ...params });
    case 'isolated_origin_active':
      return t('workshop.staticServe.checks.isolatedOriginActive', { defaultValue: item.detail, ...params });
    case 'isolated_origin_missing':
      return t('workshop.staticServe.checks.isolatedOriginMissing', { defaultValue: item.detail, ...params });
    default:
      return item.detail;
  }
}

export function WorkshopTestChecksList({
  checks,
}: {
  checks: NonNullable<WorkshopTestResult['checks']>;
}) {
  const { t } = useTranslation('agents');

  return (
    <div
      className={styles.preflightList}
      data-testid="workshop-test-checks"
      aria-label={t('workshop.feishuWs.checksTitle', 'Connection checks')}
    >
      {checks.map((item, idx) => {
        const passed = item.status === 'pass';
        const displayName = localizeCheckName(item, t);
        const displayDetail = item.detail ? localizeCheckDetail(item, t) : '';
        return (
          <div
            key={`${item.name}-${idx}`}
            className={styles.preflightRow}
            data-state={passed ? 'pass' : 'fail'}
          >
            <div className={styles.preflightRowTop}>
              <span className={styles.preflightLabelWrap}>
                {passed ? (
                  <CheckCircleIcon size={14} className={styles.preflightIconPass} aria-hidden="true" />
                ) : (
                  <WarningCircleIcon size={14} className={styles.preflightIconFail} aria-hidden="true" />
                )}
                <span className={styles.deliveryEvent}>{displayName}</span>
              </span>
              <span
                className={styles.preflightStatusBadge}
                data-state={passed ? 'pass' : 'fail'}
              >
                {passed
                  ? t('workshop.feishuWs.checkPass', 'Pass')
                  : t('workshop.feishuWs.checkFail', 'Fail')}
              </span>
            </div>
            {displayDetail && <div className={styles.preflightHint}>{displayDetail}</div>}
          </div>
        );
      })}
    </div>
  );
}
