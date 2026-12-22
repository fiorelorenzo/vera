import { useMemo } from 'react';
import type { TAttachment } from 'librechat-data-provider';
import { AttachmentGroup } from './index';

type ViewedAttachment = TAttachment & { viewed?: boolean; modelView?: boolean; file_id?: string };

/**
 * TENANT-ONLY. The pictures the voice opened to look at during the answer, under it, so the person judging them does not have to open the
 * call. Each is shown once, however often it was looked at; the call's card keeps its own folded copy.
 */
export default function ViewedPictures({ attachments }: { attachments?: TAttachment[] }) {
  const viewed = useMemo(() => {
    const byFile = new Map<string, TAttachment>();
    for (const attachment of (attachments ?? []) as ViewedAttachment[]) {
      if (attachment.viewed === true) {
        /* Drawn as the answer's own picture, not folded as the call's. */
        const shown: ViewedAttachment = { ...attachment, modelView: false };
        byFile.set(attachment.file_id ?? String(byFile.size), shown);
      }
    }
    return [...byFile.values()];
  }, [attachments]);
  if (viewed.length === 0) {
    return null;
  }
  return (
    <div data-testid="viewed-pictures">
      <AttachmentGroup attachments={viewed} />
    </div>
  );
}
