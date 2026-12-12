import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowSquareOutIcon,
  FileTextIcon,
  GitPullRequestIcon,
  GlobeIcon,
  PlayIcon,
} from '../../design-system/icons/index';
import { extractMessageDeliverables, type DeliverableKind } from './deliverables';
import styles from './MessageDeliverablesBar.module.css';

export interface MessageDeliverablesBarProps {
  content: string;
}

function renderKindIcon(kind: DeliverableKind) {
  switch (kind) {
    case 'pr':
      return <GitPullRequestIcon size={12} aria-hidden="true" className={styles.icon} />;
    case 'ci':
      return <PlayIcon size={12} aria-hidden="true" className={styles.icon} />;
    case 'doc':
      return <FileTextIcon size={12} aria-hidden="true" className={styles.icon} />;
    default:
      return <GlobeIcon size={12} aria-hidden="true" className={styles.icon} />;
  }
}

export const MessageDeliverablesBar = memo(function MessageDeliverablesBar({
  content,
}: MessageDeliverablesBarProps) {
  const { t } = useTranslation('chat');
  const deliverables = useMemo(() => extractMessageDeliverables(content), [content]);

  if (deliverables.length === 0) {
    return null;
  }

  const kindLabel = (kind: DeliverableKind): string => {
    switch (kind) {
      case 'pr':
        return t('chat:deliverables.pr', 'PR');
      case 'ci':
        return t('chat:deliverables.ci', 'CI');
      case 'doc':
        return t('chat:deliverables.doc', 'Doc');
      default:
        return t('chat:deliverables.preview', 'Preview');
    }
  };

  return (
    <div
      data-testid="message-deliverables-bar"
      className={styles.bar}
      role="region"
      aria-label={t('chat:deliverables.regionLabel', 'Deliverables')}
    >
      {deliverables.map((item) => (
        <a
          key={item.url}
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.chip}
          data-deliverable-kind={item.kind}
          title={item.url}
        >
          {renderKindIcon(item.kind)}
          <span className={styles.kindBadge}>{kindLabel(item.kind)}</span>
          <span className={styles.label}>{item.label}</span>
          <ArrowSquareOutIcon size={11} aria-hidden="true" className={styles.externalIcon} />
        </a>
      ))}
    </div>
  );
});
