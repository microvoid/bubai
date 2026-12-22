import { AUTH_SERVER_HTTP } from '../auth/auth-client';
import type { UploadedAttachment } from './ProseMirrorComposer';
import { FilePreviewDialog, isMarkdownAttachment } from './FilePreviewDialog';

export { isMarkdownAttachment };

export function MarkdownAttachmentDialog({
  attachment,
  url,
  serverHttp = AUTH_SERVER_HTTP,
  onClose,
}: {
  attachment: UploadedAttachment | null;
  url: string | null;
  serverHttp?: string;
  onClose: () => void;
}) {
  return (
    <FilePreviewDialog
      attachment={attachment}
      url={url}
      serverHttp={serverHttp}
      onClose={onClose}
    />
  );
}
