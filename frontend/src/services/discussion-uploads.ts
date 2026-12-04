import { attachmentType, validateAttachmentFile } from '@/lib/attachment-policy';
import { sendFileUpload } from './file-transfers';
import { discussionsService, type DiscussionFile, type DiscussionScope } from './discussions';

export async function uploadDiscussionFile(
  scope: DiscussionScope,
  discussionId: string,
  attachmentId: string,
  file: File,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<DiscussionFile> {
  const mimeType = attachmentType(file);
  validateAttachmentFile(file);
  const upload = await discussionsService.reserveAttachment(scope, discussionId, {
    attachmentId,
    filename: file.name,
    mimeType,
    size: file.size,
  });
  signal.throwIfAborted();
  if (upload.attachment) return upload.attachment;
  await sendFileUpload(upload, file, { signal, onProgress });
  signal.throwIfAborted();
  const committed = await discussionsService.commitAttachment(scope, discussionId, attachmentId);
  signal.throwIfAborted();
  return committed;
}
