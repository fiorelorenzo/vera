/**
 * TENANT-ONLY. The surfaces tool results carried (`a2ui` attachments), drawn under their calls, and the output of a project's checks,
 * which is drawn wherever those are. A server's surface only shows: its buttons open a place or dismiss it, never answer or call anything.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Tools } from 'librechat-data-provider';
import type { TAttachment } from 'librechat-data-provider';
import { useMessageContext } from '~/Providers';
import { useMCPServerTitles } from '~/hooks/MCP';
import CheckOutput from '~/components/Chat/Messages/Content/CheckOutput';
import { codeCheck } from '~/utils/codeCalls';
import { useLocalize } from '~/hooks';
import SurfaceView from './SurfaceView';

const ACCEPTED = ['dismiss'] as const;
const ARTIFACTS_SERVER = 'artifacts';

function ResultSurface({ document, toolCallId }: { document: unknown; toolCallId: string }) {
  const localize = useLocalize();
  /** The head writes it beside the document (`callbacks.js`, `ofServer`). */
  const server = (document as { server?: string } | undefined)?.server ?? '';
  const titles = useMCPServerTitles();
  /** The artifacts service is the product's own: its card says what it is, and naming the server says nothing to the person. */
  const origin =
    server === ARTIFACTS_SERVER
      ? undefined
      : localize('com_ui_surface_origin', { 0: titles.get(server) ?? server });
  const { isSubmitting, isLatestMessage } = useMessageContext();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) {
    return null;
  }
  return (
    <SurfaceView
      document={document}
      testId="result-surface"
      origin={origin}
      accepts={ACCEPTED}
      onPress={() => setDismissed(true)}
      pictures={{ call: toolCallId, pending: isSubmitting === true && isLatestMessage === true }}
    />
  );
}

export default function ResultSurfaces({
  attachments,
}: {
  attachments?: TAttachment[];
}): ReactNode {
  return attachments?.map((attachment, index) => {
    if (attachment.type === Tools.a2ui) {
      return (
        <ResultSurface
          key={`${attachment.toolCallId}:${index}`}
          toolCallId={attachment.toolCallId}
          document={attachment[Tools.a2ui]}
        />
      );
    }
    const check = codeCheck(attachment);
    return check ? <CheckOutput key={`${attachment.toolCallId}:${index}`} check={check} /> : null;
  });
}
