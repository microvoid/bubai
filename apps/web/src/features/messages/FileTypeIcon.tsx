/** Monochrome file type glyph aligned with Buzz attachment row vocabulary. */
import {
  FileCodeIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FileTypePdfIcon,
  FileZipIcon,
  GlobeIcon,
} from '../../design-system/icons/index';
import type { MessageAttachmentPreviewKind } from '@bubai/chat-client';
import styles from './FileTypeIcon.module.css';

export type FileTypeIconKind = 'web' | 'pdf' | 'sheet' | 'archive' | 'code' | 'text';

const WEB_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'svg']);
const SHEET_EXTENSIONS = new Set(['csv', 'tsv', 'xls', 'xlsx', 'ods']);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'gz', 'tar', '7z', 'rar', 'bz2', 'xz', 'dmg']);
const CODE_EXTENSIONS = new Set([
  'js',
  'ts',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'py',
  'go',
  'rs',
  'sql',
  'css',
  'scss',
  'sh',
  'bash',
  'zsh',
  'yaml',
  'yml',
  'xml',
  'toml',
  'diff',
  'patch',
]);

export function resolveFileTypeKind(
  name = '',
  mime = '',
  previewKind?: MessageAttachmentPreviewKind,
): FileTypeIconKind {
  const normalizedMime = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  const extension = name.toLowerCase().split('.').at(-1) ?? '';

  if (
    previewKind === 'static-site' ||
    normalizedMime === 'text/html' ||
    normalizedMime === 'application/xhtml+xml' ||
    normalizedMime === 'image/svg+xml' ||
    WEB_EXTENSIONS.has(extension)
  ) {
    return 'web';
  }
  if (normalizedMime === 'application/pdf' || extension === 'pdf') {
    return 'pdf';
  }
  if (
    normalizedMime === 'text/csv' ||
    normalizedMime === 'text/tab-separated-values' ||
    SHEET_EXTENSIONS.has(extension)
  ) {
    return 'sheet';
  }
  if (ARCHIVE_EXTENSIONS.has(extension)) {
    return 'archive';
  }
  if (normalizedMime === 'application/json' || CODE_EXTENSIONS.has(extension)) {
    return 'code';
  }
  return 'text';
}

export function FileTypeIcon({
  name = '',
  mime = '',
  previewKind,
}: {
  name?: string | undefined;
  mime?: string | undefined;
  previewKind?: MessageAttachmentPreviewKind | undefined;
}) {
  const kind = resolveFileTypeKind(name, mime, previewKind);
  const Icon = {
    web: GlobeIcon,
    pdf: FileTypePdfIcon,
    sheet: FileSpreadsheetIcon,
    archive: FileZipIcon,
    code: FileCodeIcon,
    text: FileTextIcon,
  }[kind];

  return (
    <span className={styles.icon} data-kind={kind} aria-hidden="true">
      <Icon size={20} />
    </span>
  );
}
