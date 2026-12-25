import { memo, useEffect, useMemo, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Button, TooltipAnchor } from '@librechat/client';
import { ChevronDown, ChevronUp, ShieldQuestion, TriangleAlert } from 'lucide-react';
import type { MemoExoticComponent, ReactElement, ReactNode, RefObject } from 'react';
import type { Agents } from 'librechat-data-provider';
import {
  approvalPanelOpenFamily,
  browserBandIdsFamily,
  isActionOwnedByCards,
  pendingApprovalActionFamily,
} from '../../react/approval';
import { buildApprovalPreview, buildApprovalPreviews } from '../../core/parts/approval';
import { useApprovalContext, useResumeSubmit } from './context';
import { useComposerOverlay } from '../../react/overlay';
import { isCancelKey } from '../../core/shortcuts';

/** Copy for the review panel. A method, so a host localize typed with its own
 *  key union still fits. The keys passed here come from this panel. */
export type ApprovalReviewCopy = {
  translate(key: string, values?: Record<string, string | number>): string;
}['translate'];

/** One paused call, drawn by the host's tool-approval card. */
export type ApprovalRequestRenderProps = {
  approval: NonNullable<Agents.ToolCall['approval']>;
  toolCallId: string;
  /** TENANT-ONLY: the mounted tool name, which words the card's sentence. */
  toolName: string;
  args: Agents.ToolApprovalRequest['arguments'];
};

/** What the host's preview slot draws for one request in the panel. */
export type ApprovalPreviewRenderProps = {
  request: Agents.ToolApprovalRequest;
  preview: ReturnType<typeof buildApprovalPreview>;
  actionId: string;
  /** The policy lets the person send this call with edited arguments. */
  editable?: boolean;
};

/**
 * The tool approval the composer's review UI draws, or `null`. TENANT-ONLY: an action whose every request is a browser
 * call a mounted browser card is answering is the card's, so the panel and its button have nothing to add; any other
 * action, and every action while no card holds it, is drawn here.
 */
function usePendingToolApproval(conversationId: string) {
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const ownedByCards = useAtomValue(browserBandIdsFamily(conversationId));
  if (
    pendingAction?.payload.type !== 'tool_approval' ||
    isActionOwnedByCards(pendingAction, ownedByCards)
  ) {
    return null;
  }
  return pendingAction as Agents.PendingAction & {
    payload: Agents.ToolApprovalInterruptPayload;
  };
}

const KIND_LABELS: Record<ReturnType<typeof buildApprovalPreview>['kind'], string> = {
  command: 'com_ui_proposed_command',
  create: 'com_ui_proposed_contents',
  edit: 'com_ui_proposed_replacements',
  generic: 'com_ui_proposed_arguments',
  email: 'com_ui_message_preview',
  whatsapp: 'com_ui_message_preview',
  message: 'com_ui_message_preview',
};

function previewTitle(
  preview: ReturnType<typeof buildApprovalPreview>,
  localize: ApprovalReviewCopy,
): string {
  if (preview.kind === 'command') return localize('com_ui_review_run_command');
  if (preview.kind === 'create') {
    return preview.target
      ? localize('com_ui_review_create_file', { 0: preview.target })
      : localize('com_ui_review_create_file_generic');
  }
  if (preview.kind === 'edit') {
    return preview.target
      ? localize('com_ui_review_edit_file', { 0: preview.target })
      : localize('com_ui_review_edit_file_generic');
  }
  if (preview.kind === 'email') return localize('com_ui_review_send_email');
  if (preview.kind === 'whatsapp') return localize('com_ui_review_send_whatsapp');
  if (preview.kind === 'message') return localize('com_ui_review_send_message');
  return preview.toolName;
}

export type PendingToolApprovalPanelProps = {
  conversationId: string;
  /** The composer toggle that reopens the panel; collapsing returns focus to it. */
  triggerRef?: RefObject<HTMLButtonElement>;
  localize: ApprovalReviewCopy;
  /** The host's approval card for one paused call. */
  renderRequest: (props: ApprovalRequestRenderProps) => ReactNode;
  /** TENANT-ONLY: the host's drawing of what a request will run (a message as a ledger, the arguments as text).
   *  Omitted, the package draws the preview body as plain text. */
  renderPreview?: (props: ApprovalPreviewRenderProps) => ReactNode;
  /** TENANT-ONLY: the host's own title for a request (the connector's words), or undefined for the package's. */
  titleFor?: (
    request: Agents.ToolApprovalRequest,
    preview: ReturnType<typeof buildApprovalPreview>,
  ) => string | undefined;
  /** Host-drawn collapse control. Omitted, the package draws a quiet icon button. */
  renderCollapse?: (props: { onClick: () => void; label: string }) => ReactElement;
};

export const PendingToolApprovalPanel: MemoExoticComponent<
  (props: PendingToolApprovalPanelProps) => ReactNode
> = memo(function PendingToolApprovalPanel({
  conversationId,
  triggerRef,
  localize,
  renderRequest,
  renderPreview,
  titleFor,
  renderCollapse,
}: PendingToolApprovalPanelProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));
  const { getDecisions, getStatus, isReady } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const actionId = pendingAction?.actionId;

  useEffect(() => {
    if (actionId != null) {
      setOpen(true);
    }
  }, [actionId, setOpen]);

  useComposerOverlay(conversationId, open && pendingAction != null);

  const reviews = useMemo(() => {
    if (pendingAction == null) return [];
    const configById = new Map(
      pendingAction.payload.review_configs.map((config) => [config.tool_call_id, config]),
    );
    const previews = buildApprovalPreviews(pendingAction.payload.action_requests);
    return pendingAction.payload.action_requests.map((request, index) => ({
      request,
      config: configById.get(request.tool_call_id),
      preview: previews[index],
      title: titleFor?.(request, previews[index]),
    }));
  }, [pendingAction, titleFor]);

  const regionRef = useRef<HTMLDivElement>(null);
  const collapseRef = useRef<() => void>(() => undefined);

  /** Collapsing unmounts the focused control, so focus goes back to the
   *  toggle rather than falling to the page. Decisions and drafts are kept. */
  collapseRef.current = () => {
    setOpen(false);
    triggerRef?.current?.focus();
  };

  useEffect(() => {
    const region = regionRef.current;
    if (!open || pendingAction == null || region == null) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const isComposing = event.isComposing || event.key === 'Process' || event.keyCode === 229;
      if (!isCancelKey(event) || isComposing) {
        return;
      }
      event.preventDefault();
      collapseRef.current();
    };
    region.addEventListener('keydown', onKeyDown);
    return () => region.removeEventListener('keydown', onKeyDown);
  }, [open, pendingAction]);

  if (!open || pendingAction == null) {
    return null;
  }

  const collapse = () => collapseRef.current();

  const decisions = getDecisions(pendingAction.actionId);
  const status = getStatus(pendingAction.actionId);
  const locked = status === 'submitting' || status === 'submitted' || status === 'expired';

  return (
    <div
      id="pending-tool-approval-panel"
      /* The absolute review layer spans the composer width, but only its card
       * is painted and interactive. Let the thread receive clicks through the
       * transparent remainder of the layer. */
      ref={regionRef}
      /* TENANT-ONLY: above the composer whatever its height: a phone's row wraps under a waiting request, and the
       * toggle that closes this panel is in it. The height cap keeps its header on screen with the keyboard up. */
      className="pointer-events-none absolute bottom-full z-10 w-full pb-2"
      role="region"
      aria-labelledby="pending-tool-approval-title"
      aria-live="polite"
    >
      <div className="popover border-border-light bg-surface-primary-alt rounded-theme-popover pointer-events-auto flex max-h-[min(70vh,calc(100dvh_-_16rem))] flex-col border shadow-lg">
        <div className="border-border-light flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2">
          <p id="pending-tool-approval-title" className="text-text-primary text-sm font-medium">
            {localize(reviews.length === 1 ? 'com_ui_review_action' : 'com_ui_review_actions', {
              0: reviews.length,
            })}
          </p>
          <TooltipAnchor
            description={localize('com_ui_collapse')}
            side="top"
            render={
              renderCollapse != null ? (
                renderCollapse({
                  onClick: collapse,
                  label: localize('com_ui_collapse'),
                })
              ) : (
                <Button
                  type="button"
                  variant="quiet"
                  size="icon"
                  aria-label={localize('com_ui_collapse')}
                  onClick={collapse}
                >
                  <ChevronDown className="size-4" aria-hidden="true" />
                </Button>
              )
            }
          />
        </div>
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {reviews.map(({ request, config, preview, title }, index) => (
            <section
              key={request.tool_call_id}
              aria-labelledby={`approval-${request.tool_call_id}`}
            >
              <div className="mb-2">
                <h3
                  id={`approval-${request.tool_call_id}`}
                  className="text-text-primary text-sm font-medium [overflow-wrap:anywhere]"
                >
                  {reviews.length > 1
                    ? `${index + 1}. ${title ?? previewTitle(preview, localize)}`
                    : (title ?? previewTitle(preview, localize))}
                </h3>
                <p className="text-text-secondary text-xs">{localize(KIND_LABELS[preview.kind])}</p>
              </div>
              {renderPreview != null ? (
                renderPreview({
                  request,
                  preview,
                  actionId: pendingAction.actionId,
                  editable: config?.allowed_decisions.includes('edit') === true,
                })
              ) : (
                <>
                  <pre className="border-border-light bg-surface-tertiary text-text-primary max-h-52 overflow-auto rounded-lg border p-3 font-mono text-xs break-words whitespace-pre-wrap">
                    {preview.body || localize('com_ui_no_arguments')}
                  </pre>
                  {preview.truncated && (
                    <p className="text-text-secondary mt-1 text-xs">
                      {localize('com_ui_preview_truncated')}
                    </p>
                  )}
                </>
              )}
              {config != null ? (
                renderRequest({
                  approval: {
                    actionId: pendingAction.actionId,
                    allowed_decisions: config.allowed_decisions,
                    remember_scope: config.remember_scope,
                    remember_unavailable: config.remember_unavailable,
                    description: preview.description,
                    allow_always: config.allow_always === true,
                  },
                  toolCallId: request.tool_call_id,
                  toolName: request.name,
                  args: request.arguments,
                })
              ) : (
                <p className="text-text-warning mt-2 flex items-center text-xs" role="alert">
                  <TriangleAlert className="me-1.5 size-4" aria-hidden="true" />
                  {localize('com_ui_approval_unavailable')}
                </p>
              )}
            </section>
          ))}
        </div>
        <div className="border-border-light flex shrink-0 items-center justify-between gap-3 border-t px-3 py-2">
          <span className="text-text-secondary text-xs">
            {localize('com_ui_decisions_selected', {
              0: decisions.length,
              1: reviews.length,
            })}
          </span>
          <div className="flex items-center gap-2">
            {(status === 'expired' || status === 'error') && (
              <span className="text-text-warning flex items-center text-xs" role="alert">
                <TriangleAlert className="me-1.5 size-4" aria-hidden="true" />
                {localize(
                  status === 'expired' ? 'com_ui_approval_expired' : 'com_ui_approval_error',
                )}
              </span>
            )}
            {/* Nothing to confirm until a decision exists: a disabled Continue read as a dead control. */}
            {(isReady(pendingAction.actionId) || locked) && (
              <Button
                type="button"
                size="sm"
                variant="submit"
                disabled={!isReady(pendingAction.actionId) || locked}
                onClick={() => submitToolApproval(pendingAction.actionId)}
              >
                {status === 'submitting'
                  ? localize('com_ui_submitting')
                  : localize('com_ui_continue')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

/** TENANT-ONLY: puts the question of a browser card on screen: scrolls its band to the middle, at once (never smooth), and focuses its first button. */
function showBrowserBand(requestIds: readonly string[]) {
  for (const id of requestIds) {
    const band = document.querySelector<HTMLElement>(`[data-browser-band="${CSS.escape(id)}"]`);
    if (band == null) {
      continue;
    }
    band.scrollIntoView({ block: 'center', behavior: 'instant' });
    band.querySelector<HTMLElement>('button:not([disabled])')?.focus({ preventScroll: true });
    return;
  }
}

/**
 * TENANT-ONLY: what stays in the composer while a browser card holds the question. The card is anchored where the profile
 * was first used, which in a long turn is far above the stream's tail and the composer, so without this nothing near the
 * person says a yes is needed. One button, nothing to answer here: it takes the person to the band. Never scrolls by itself.
 */
function PendingBrowserApprovalNotice({
  conversationId,
  localize,
}: {
  conversationId: string;
  localize: ApprovalReviewCopy;
}) {
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const ownedByCards = useAtomValue(browserBandIdsFamily(conversationId));
  if (
    pendingAction?.payload.type !== 'tool_approval' ||
    !isActionOwnedByCards(pendingAction, ownedByCards)
  ) {
    return null;
  }
  const ids = pendingAction.payload.action_requests.map((request) => request.tool_call_id);
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => showBrowserBand(ids)}
      className="bg-status-warning-subtle text-status-warning hover:bg-status-warning-subtle hover:text-status-warning h-auto min-h-8 min-w-0 gap-1.5 rounded-full px-2 whitespace-normal"
      data-testid="pending-browser-approval-notice"
    >
      <ShieldQuestion className="size-4 shrink-0" aria-hidden="true" />
      <span>{localize('com_ui_browser_card_composer_waiting')}</span>
    </Button>
  );
}

export type PendingToolApprovalButtonProps = {
  conversationId: string;
  triggerRef?: RefObject<HTMLButtonElement>;
  localize: ApprovalReviewCopy;
  /** Host-drawn composer toggle. Omitted, the package draws a quiet button. */
  renderToggle?: (props: {
    ref?: RefObject<HTMLButtonElement>;
    expanded: boolean;
    onClick: () => void;
    children: ReactNode;
  }) => ReactNode;
};

export const PendingToolApprovalButton: MemoExoticComponent<
  (props: PendingToolApprovalButtonProps) => ReactNode
> = memo(function PendingToolApprovalButton({
  conversationId,
  triggerRef,
  localize,
  renderToggle,
}: PendingToolApprovalButtonProps) {
  const pendingAction = usePendingToolApproval(conversationId);
  const [open, setOpen] = useAtom(approvalPanelOpenFamily(conversationId));

  if (pendingAction == null) {
    return <PendingBrowserApprovalNotice conversationId={conversationId} localize={localize} />;
  }

  const count = pendingAction.payload.action_requests.length;
  const onClick = () => setOpen((current) => !current);
  const content = (
    <>
      <ShieldQuestion className="size-4" aria-hidden="true" />
      <span>
        {localize(count === 1 ? 'com_ui_review_action' : 'com_ui_review_actions', { 0: count })}
      </span>
      {open ? (
        <ChevronDown className="size-3.5" aria-hidden="true" />
      ) : (
        <ChevronUp className="size-3.5" aria-hidden="true" />
      )}
    </>
  );
  if (renderToggle != null) {
    return renderToggle({ ref: triggerRef, expanded: open, onClick, children: content });
  }
  return (
    <Button
      ref={triggerRef}
      type="button"
      variant="quiet"
      size="sm"
      aria-expanded={open}
      aria-controls="pending-tool-approval-panel"
      onClick={onClick}
      data-testid="pending-tool-approval-button"
    >
      {content}
    </Button>
  );
});
