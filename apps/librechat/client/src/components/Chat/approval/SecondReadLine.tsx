/**
 * TENANT-ONLY. The one line a second model leaves on the card of a payment or a deletion (docs/develop/write-approval-gate.md, "A second read
 * of payments and deletions"): its remark, or that it did not re-read it. Nothing where it agrees, and for every other call. The
 * remark is text and is drawn as text; the card's buttons are the same with or without it.
 */
import { useContext } from 'react';
import { useAtomValue } from 'jotai';
import { Info, TriangleAlert } from 'lucide-react';
import { Constants } from 'librechat-data-provider';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { ChatContext } from '~/Providers/ChatContext';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export default function SecondReadLine({
  actionId,
  toolCallId,
  className,
}: {
  actionId: string;
  toolCallId: string;
  className?: string;
}) {
  const localize = useLocalize();
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const read =
    pendingAction?.actionId === actionId ? pendingAction.secondRead?.[toolCallId] : undefined;
  if (read == null) {
    return null;
  }
  const remark = read.state === 'remark' ? read.text : undefined;
  const Icon = remark != null ? TriangleAlert : Info;
  return (
    <p
      data-testid="approval-second-read"
      data-state={read.state}
      className={cn(
        'flex items-start gap-1.5 text-xs [overflow-wrap:anywhere]',
        remark != null ? 'text-text-warning' : 'text-text-secondary',
        className,
      )}
    >
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">
        {remark != null ? (
          <>
            <span className="font-medium">{localize('com_ui_approval_second_read_remark')}</span>{' '}
            {remark}
          </>
        ) : (
          localize('com_ui_approval_second_read_unread')
        )}
      </span>
    </p>
  );
}
