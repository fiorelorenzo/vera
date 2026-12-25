import { memo, useCallback } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@librechat/client';
import { useAtomValue } from 'jotai';
import { ApprovalResumeHostProvider, pendingApprovalActionFamily } from '@librechat/chat/react';
import {
  PendingToolApprovalButton as PackageButton,
  PendingToolApprovalPanel as PackagePanel,
} from '@librechat/chat/components';
import type {
  ApprovalPreviewRenderProps,
  ApprovalRequestRenderProps,
} from '@librechat/chat/components';
import type { ReactNode, RefObject } from 'react';
import { useChatApprovalHost } from '~/components/Chat/Messages/Content/ApprovalContext';
import ToolApproval from '~/components/Chat/Messages/Content/ToolApproval';
import { ArgumentsPreview } from '~/components/Chat/approval/ArgumentsPreview';
import { approvalWording } from '~/components/Chat/approval/wording';
import { useMCPServersQuery } from '~/data-provider';
import ApprovalPointer from '~/components/Chat/ActionCard/ApprovalPointer';
import { drawnCardIdsFamily } from '~/components/Chat/ActionCard/drawnCards';
import { useLocalize } from '~/hooks';

/** The composed card the thread is showing for this conversation's pause, if any: it is answered there, not in the panel. */
function useCardInThread(conversationId: string) {
  const card = useAtomValue(pendingApprovalActionFamily(conversationId))?.card;
  const drawn = useAtomValue(drawnCardIdsFamily(conversationId));
  return card != null && drawn.includes(card.id) ? card : undefined;
}

/** The composer's line that points to the card waiting in the thread. */
export const ApprovalPointerLine = memo(function ApprovalPointerLine({
  conversationId,
}: {
  conversationId: string;
}) {
  const card = useCardInThread(conversationId);
  return card != null ? <ApprovalPointer card={card} /> : null;
});

/**
 * The app's review panel: package chrome, with this app's approval card in each row. The
 * panel's Continue button resumes through the host, which only this app can build from
 * the active conversation.
 */
export const PendingToolApprovalPanel = memo(function PendingToolApprovalPanel({
  conversationId,
  triggerRef,
}: {
  conversationId: string;
  /** The composer toggle that reopens the panel; collapsing returns focus to it. */
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const host = useChatApprovalHost();
  const cardInThread = useCardInThread(conversationId);
  const { data: mcpServers } = useMCPServersQuery();
  const renderPreview = useCallback(
    ({ request, preview, actionId, editable }: ApprovalPreviewRenderProps) => (
      <ArgumentsPreview
        request={request}
        preview={preview}
        actionId={actionId}
        editable={editable}
      />
    ),
    [],
  );
  /** The one source of the sentence: a write to a connector is worded from its tool, never from what the model was told. */
  const titleFor = useCallback(
    (request: { name: string; description?: string }, preview: { kind: string }) =>
      preview.kind === 'generic'
        ? approvalWording(request.name, mcpServers, localize, request.description)?.title
        : undefined,
    [mcpServers, localize],
  );
  const renderRequest = useCallback(
    (props: ApprovalRequestRenderProps) => <ToolApproval {...props} surface="composer" />,
    [],
  );
  const renderCollapse = useCallback(
    ({ onClick, label }: { onClick: () => void; label: string }) => (
      <Button
        type="button"
        variant="quiet"
        size="icon"
        aria-label={label}
        className="size-auto rounded-md p-1"
        onClick={onClick}
      >
        <ChevronDown className="size-4" aria-hidden="true" />
      </Button>
    ),
    [],
  );
  /**
   * A call with a card is answered on its card where the call happened (`ApprovalPointerLine` points to it), while that card
   * is on screen. A call the thread does not draw (one a subagent made) has no card to point to: the review panel answers it.
   */
  if (cardInThread != null) {
    return null;
  }
  return (
    <ApprovalResumeHostProvider host={host}>
      <PackagePanel
        conversationId={conversationId}
        triggerRef={triggerRef}
        localize={localize}
        renderRequest={renderRequest}
        renderPreview={renderPreview}
        titleFor={titleFor}
        renderCollapse={renderCollapse}
      />
    </ApprovalResumeHostProvider>
  );
});

/** The composer toggle that opens the review panel. */
export const PendingToolApprovalButton = memo(function PendingToolApprovalButton({
  conversationId,
  triggerRef,
}: {
  conversationId: string;
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const localize = useLocalize();
  const composed = useCardInThread(conversationId) != null;
  const renderToggle = useCallback(
    ({
      ref,
      expanded,
      onClick,
      children,
    }: {
      ref?: RefObject<HTMLButtonElement>;
      expanded: boolean;
      onClick: () => void;
      children: ReactNode;
    }) => (
      <Button
        ref={ref}
        type="button"
        variant="quiet"
        size="sm"
        aria-expanded={expanded}
        aria-controls="pending-tool-approval-panel"
        onClick={onClick}
        className="h-8 gap-1.5 rounded-full px-2"
        data-testid="pending-tool-approval-button"
      >
        {children}
      </Button>
    ),
    [],
  );
  if (composed) {
    return null;
  }
  return (
    <PackageButton
      conversationId={conversationId}
      triggerRef={triggerRef}
      localize={localize}
      renderToggle={renderToggle}
    />
  );
});
