import { useId, useContext, useEffect, useMemo } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { Button, TextareaAutosize } from '@librechat/client';
import { useOptionalChatSurface } from '@librechat/chat/react';
import {
  X,
  Check,
  Pencil,
  CheckCheck,
  MessageSquare,
  ShieldQuestion,
  TriangleAlert,
} from 'lucide-react';
import {
  isReboundSubmitChord,
  resolveComposerKeyDown,
  bindingFromEvent,
  bindingsMatch,
  bindingHash,
  boundApprovalLabel,
  buildApprovalPreview,
  resolveEffectiveArguments,
} from '@librechat/chat';
import type { Agents } from 'librechat-data-provider';
import type { KeyboardEvent } from 'react';
import type { TranslationKeys } from '~/hooks';
import { approvalWording, fileApprovalWording } from '~/components/Chat/approval/wording';
import { isSendPause } from '~/components/Chat/Messages/Send/pause';
import { ArgumentsPreview } from '~/components/Chat/approval/ArgumentsPreview';
import SecondReadLine from '~/components/Chat/approval/SecondReadLine';
import {
  approvalPanelOpenFamily,
  browserBandIdsFamily,
  isApprovalArgumentsShown,
  pendingApprovalActionFamily,
  useComposerPresentsApproval,
} from '@librechat/chat/react';
import { useApprovalContext, useResumeSubmit } from './ApprovalContext';
import { NO_HOST_BINDINGS } from '~/hooks/Input/useComposerBindings';
import { ChatContext } from '~/Providers/ChatContext';
import { useMCPServersQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { Reveal } from '~/components/Chat/Reveal';
import ComposedApprovalCard from '~/components/Chat/ActionCard/ComposedApprovalCard';
import { useComposedCard } from '~/components/Chat/ActionCard/useComposedCard';
import { cn, forceResize, insertTextAtCursor, logger } from '~/utils';

/**
 * The resume route rejects an `edit` whose `editedArguments` isn't a plain object
 * (`findIncompleteDecisions`), so mirror that here — `JSON.parse` alone also accepts
 * `null`/arrays/primitives, which would enable Submit for a value that can only 400.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type DecisionType = Agents.ToolApprovalDecisionType;

const DECISION_ICON: Record<DecisionType, React.ComponentType<{ className?: string }>> = {
  approve: Check,
  reject: X,
  edit: Pencil,
  respond: MessageSquare,
};

const DECISION_LABEL: Record<DecisionType, TranslationKeys> = {
  approve: 'com_ui_approve',
  reject: 'com_ui_reject',
  edit: 'com_ui_edit',
  respond: 'com_ui_respond',
};

/**
 * Chrome shared by the three decision fields. `TextareaAutosize` renders a bare
 * `textarea`, which preflight leaves at `color: inherit`, so a field that names
 * no colour token draws the typed text in whatever colour it inherits — on the
 * dark theme that was near-black over the `surface-primary` fill, about 1.1:1.
 * The value and the placeholder each name their token, and the boundary is
 * `border-xheavy` so the field reads as a control at WCAG 1.4.11's 3:1
 * (`border-light` measures ~1.4:1 against this fill).
 */
const fieldClasses =
  'w-full resize-none rounded-md border border-border-xheavy bg-surface-primary p-2 text-text-primary placeholder:text-text-secondary';

/** Pretty-print tool args as JSON for the `edit` textarea seed. */
function seedArgs(args: string | Record<string, unknown> | undefined): string {
  if (args == null) {
    return '{}';
  }
  if (typeof args === 'string') {
    try {
      return JSON.stringify(JSON.parse(args), null, 2);
    } catch {
      return args;
    }
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch (e) {
    logger.error('ToolApproval - failed to stringify args', e);
    return '{}';
  }
}

/**
 * Renders approve / reject / edit / respond controls for a paused tool call,
 * scoped to the decisions the server allows. Records its decision in the
 * batch {@link useApprovalContext}; the lead card additionally renders the
 * single submit button covering every paused call in the action.
 *
 * Nobody may decide a call whose arguments are not on screen. The composer's approval panel is the
 * one place that draws them, so a card anywhere else (the thread's own, which stays reachable when
 * the panel is collapsed) holds its decision buttons, its Edit text and its Submit disabled, says
 * why and offers to open the panel, until the panel is showing this call. Only the panel's own
 * cards pass `surface="composer"`; a card from any other caller is held by default. A card in a side-by-side
 * pane (index above 0) has no panel at all: it draws the arguments inline and is never held on it.
 * While the panel is open on the same action, a thread card renders only the record of the
 * request: the panel owns the decisions and the submit, and it overlays the tail of the thread
 * where this card sits.
 */
export default function ToolApproval({
  approval,
  toolCallId,
  toolName,
  args,
  surface = 'thread',
}: {
  approval: NonNullable<Agents.ToolCall['approval']>;
  toolCallId: string;
  /** The paused call's tool name: a gated MCP write is worded from its server, never from `approval.description`. */
  toolName?: string;
  args: string | Record<string, unknown> | undefined;
  /**
   * `composer`: the card sits inside the approval panel, next to the arguments it decides on, and the
   * panel owns the one batch submit. `thread`: every other caller keeps the lead button and is held
   * until the panel shows the call. `page`: a page with no composer (the Responses review) draws the
   * arguments itself, so the card decides in place and keeps its own submit.
   */
  surface?: 'thread' | 'composer' | 'page';
}) {
  const inPanel = surface === 'composer';
  const localize = useLocalize();
  const invalidJsonId = useId();
  const allowAlwaysHintId = useId();
  const chatConversationId = useContext(ChatContext)?.conversation?.conversationId;
  const conversationId = chatConversationId ?? Constants.NEW_CONVO;
  const [panelOpen, setPanelOpen] = useAtom(approvalPanelOpenFamily(conversationId));
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const { actionId } = approval;
  const { data: mcpServers } = useMCPServersQuery();
  /** The one source of the card's sentence, for the thread card and the review panel alike: the stored
   *  `description` is what the model was told (English, with the tool id) and is only the text of a call
   *  that is not an MCP write. */
  const description =
    (toolName != null
      ? approvalWording(toolName, mcpServers, localize, approval.description)?.description
      : undefined) ??
    (toolName != null ? fileApprovalWording(toolName, args, localize) : null) ??
    approval.description;
  /** A stored approval can lack the decision list. The hooks below still run on an empty one, and
   *  the card renders nothing for it rather than crashing the message. */
  const hasDecisions = Array.isArray(approval.allowed_decisions);
  const allowedDecisions = hasDecisions ? approval.allowed_decisions : [];
  const rememberScope = approval.remember_scope;
  const rememberUnavailable = approval.remember_unavailable;
  const unavailableLabels: Record<NonNullable<typeof rememberUnavailable>, TranslationKeys> = {
    connection: 'com_ui_tool_approval_connection_unavailable',
    disabled: 'com_ui_tool_approval_remember_disabled',
    storage: 'com_ui_tool_approval_storage_unavailable',
    background: 'com_ui_tool_approval_background_unavailable',
  };
  const composerPresents = useComposerPresentsApproval(chatConversationId, actionId);
  const canAllowAlways = approval.allow_always === true && allowedDecisions.includes('approve');
  const {
    registerToolCall,
    unregisterToolCall,
    setDecision,
    getDecision,
    getDecisionDraft,
    setDecisionDraft,
    isReady,
    getStatus,
    getLeadToolCallId,
    getRegisteredCount,
  } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const chatSurface = useOptionalChatSurface();
  const enterToSend = chatSurface?.enterToSend ?? false;
  const { shortcutsEnabled, submitOverride, yieldedChords } =
    chatSurface?.composerBindings ?? NO_HOST_BINDINGS;

  const retainedDecision = getDecision(actionId, toolCallId);
  const initialDecision =
    retainedDecision != null && allowedDecisions.includes(retainedDecision.decision)
      ? retainedDecision
      : undefined;
  const initialEditText =
    initialDecision?.decision === 'edit'
      ? (JSON.stringify(initialDecision.editedArguments, null, 2) ?? '{}')
      : seedArgs(args);
  const decisionDraft = getDecisionDraft(actionId, toolCallId) ?? {
    active: initialDecision?.decision ?? null,
    allowAlways: canAllowAlways && initialDecision?.scope === 'session',
    editText: initialEditText,
    responseText:
      initialDecision?.decision === 'respond' ? (initialDecision.responseText ?? '') : '',
    reason: initialDecision?.decision === 'reject' ? (initialDecision.reason ?? '') : '',
  };
  const { active, editText, responseText, reason } = decisionDraft;
  const allowAlways = canAllowAlways && active === 'approve' && decisionDraft.allowAlways === true;
  const changed = resolveEffectiveArguments(args ?? {}, { active: 'approve', editText }).edited;
  const updateDecisionDraft = (updates: Partial<typeof decisionDraft>) =>
    setDecisionDraft(actionId, toolCallId, { ...decisionDraft, ...updates });

  useEffect(() => {
    registerToolCall(actionId, toolCallId);
    // Drop the registration when this card unmounts (e.g. the tool resolved and the
    // card was replaced) so a stale entry can't keep the batch's `isReady` false.
    return () => unregisterToolCall(actionId, toolCallId);
  }, [registerToolCall, unregisterToolCall, actionId, toolCallId]);

  const status = getStatus(actionId);
  const locked = status === 'submitting' || status === 'submitted' || status === 'expired';
  /** Only pane 0 mounts the review panel (ChatForm). A card in a side-by-side pane has no panel to wait
   *  for, so it is never held on it: it draws the arguments itself and decides in place. */
  const chatIndex = useContext(ChatContext)?.index ?? 0;
  const panelMounted = surface !== 'page' && chatIndex === 0;
  const argumentsShown =
    inPanel ||
    !panelMounted ||
    isApprovalArgumentsShown(panelOpen, pendingAction, actionId, toolCallId);
  const deferToComposer = !inPanel && panelMounted && composerPresents;
  const held = locked || !argumentsShown;
  const inlineRequest =
    !inPanel && !panelMounted && pendingAction?.payload.type === 'tool_approval'
      ? pendingAction.payload.action_requests.find((r) => r.tool_call_id === toolCallId)
      : undefined;
  const inlinePreview = useMemo(
    () => (inlineRequest != null ? buildApprovalPreview(inlineRequest) : null),
    [inlineRequest],
  );
  const safeDescription =
    description == null ? undefined : boundApprovalLabel(description, 1024).label;

  /** Recompute and store this card's decision whenever inputs change. A null
   *  resolution (e.g. invalid edit JSON) clears it so submit stays disabled. */
  useEffect(() => {
    if (locked) {
      return;
    }
    if (active == null) {
      setDecision(actionId, toolCallId, null);
      return;
    }
    if (active === 'approve') {
      /** Approving after an edit sends what was edited, never the arguments the preview no longer shows. */
      const effective = resolveEffectiveArguments(args ?? {}, { active, editText });
      if (effective.invalid) {
        setDecision(actionId, toolCallId, null);
        return;
      }
      if (effective.edited) {
        setDecision(actionId, toolCallId, {
          tool_call_id: toolCallId,
          decision: 'edit',
          editedArguments: effective.arguments as Record<string, unknown>,
        });
        return;
      }
      setDecision(actionId, toolCallId, {
        tool_call_id: toolCallId,
        decision: 'approve',
        ...(allowAlways && { scope: 'session' }),
      });
      return;
    }
    if (active === 'reject') {
      setDecision(actionId, toolCallId, {
        tool_call_id: toolCallId,
        decision: 'reject',
        reason: reason.trim() || undefined,
      });
      return;
    }
    if (active === 'respond') {
      const trimmed = responseText.trim();
      setDecision(
        actionId,
        toolCallId,
        trimmed.length > 0
          ? { tool_call_id: toolCallId, decision: 'respond', responseText: trimmed }
          : null,
      );
      return;
    }
    if (active === 'edit') {
      try {
        const parsed = JSON.parse(editText) as unknown;
        setDecision(
          actionId,
          toolCallId,
          isPlainObject(parsed)
            ? { tool_call_id: toolCallId, decision: 'edit', editedArguments: parsed }
            : null,
        );
      } catch {
        setDecision(actionId, toolCallId, null);
      }
    }
  }, [
    active,
    allowAlways,
    args,
    editText,
    responseText,
    reason,
    locked,
    setDecision,
    actionId,
    toolCallId,
  ]);

  const editIsValid = useMemo(() => {
    if (active !== 'edit') {
      return true;
    }
    try {
      return isPlainObject(JSON.parse(editText));
    } catch {
      return false;
    }
  }, [active, editText]);

  const isLead = getLeadToolCallId(actionId) === toolCallId;
  const count = getRegisteredCount(actionId);
  const ready = isReady(actionId);

  const submitLabel = useMemo(() => {
    if (status === 'submitting') {
      return localize('com_ui_submitting');
    }
    if (count > 1) {
      return localize('com_ui_submit_decisions', { 0: count });
    }
    return localize('com_ui_submit');
  }, [status, count, localize]);

  if (status === 'submitted') {
    return null;
  }

  /** Every card submits the whole batch, the same as the lead card's button,
   *  so a field can submit from any card once every call has a decision. */
  const submitFromField = (repeat: boolean) => {
    if (!repeat && ready && !locked) {
      submitToolApproval(actionId);
    }
  };

  const isComposingKey = (e: KeyboardEvent<HTMLTextAreaElement>) =>
    e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229;

  /** The reason and response fields are prose, so they follow the composer's
   *  Enter table, Enter-to-send included. */
  const handleTextKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const isComposing = isComposingKey(e);
    if (!isComposing && isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      submitFromField(e.repeat);
      return;
    }
    const action = resolveComposerKeyDown(e.nativeEvent, {
      isComposing,
      isSubmitting: false,
      allowSubmitWhileGenerating: false,
      hasDuringRunModifier: false,
      shortcutsEnabled,
      enterToSend,
      submitOverride,
      yieldedChords,
    });
    if (action === 'none') {
      return;
    }
    e.preventDefault();
    if (action === 'newline') {
      insertTextAtCursor(e.currentTarget, '\n');
      forceResize(e.currentTarget);
      return;
    }
    if (action === 'submit') {
      submitFromField(e.repeat);
    }
  };

  /** The edit field holds JSON, where plain Enter is always a newline. The
   *  submit chord is the composer's: Ctrl/Cmd+Enter by default, the rebound
   *  chord when one is set, and none while shortcuts are off or unbound. */
  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(e)) {
      return;
    }
    if (isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      submitFromField(e.repeat);
      return;
    }
    const binding = bindingFromEvent(e.nativeEvent);
    if (binding == null || binding.key !== 'Enter' || yieldedChords.has(bindingHash(binding))) {
      return;
    }
    const isPlainEnter = !binding.ctrl && !binding.meta && !binding.alt && !binding.shift;
    const isSubmitChord =
      submitOverride === undefined
        ? (binding.ctrl || binding.meta) && !binding.shift && !binding.alt
        : !isPlainEnter && bindingsMatch(binding, submitOverride);
    if (!isSubmitChord) {
      return;
    }
    e.preventDefault();
    submitFromField(e.repeat);
  };

  const descriptionNode = safeDescription != null && safeDescription.length > 0 && (
    <p className="text-text-secondary text-sm">{safeDescription}</p>
  );

  if (!hasDecisions) {
    return null;
  }

  if (deferToComposer) {
    return (
      <div
        className="border-border-light bg-surface-secondary my-2 flex w-full flex-col gap-2 rounded-lg border p-3"
        data-testid="tool-approval"
        data-tool-call-id={toolCallId}
      >
        <SecondReadLine actionId={actionId} toolCallId={toolCallId} />
        {descriptionNode}
        <p className="text-text-secondary flex items-center gap-1.5 text-xs">
          <ShieldQuestion className="size-4 shrink-0" aria-hidden="true" />
          {localize('com_ui_approval_review_in_composer')}
        </p>
      </div>
    );
  }

  return (
    <div
      className="border-border-light bg-surface-secondary my-2 flex w-full flex-col gap-2 rounded-lg border p-3"
      data-testid="tool-approval"
      data-tool-call-id={toolCallId}
    >
      <SecondReadLine actionId={actionId} toolCallId={toolCallId} />
      {descriptionNode}
      {inlineRequest != null && inlinePreview != null && (
        <ArgumentsPreview request={inlineRequest} preview={inlinePreview} actionId={actionId} />
      )}
      {!argumentsShown && (
        <div
          className="text-text-warning flex flex-wrap items-center gap-2 text-xs"
          data-testid="tool-approval-review-first"
        >
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{localize('com_ui_approval_review_first')}</span>
          <Button size="sm" variant="outline" onClick={() => setPanelOpen(true)}>
            {localize('com_ui_approval_open_review')}
          </Button>
        </div>
      )}
      {rememberUnavailable && (
        <p className="text-text-warning text-xs" role="status">
          {localize(unavailableLabels[rememberUnavailable])}
        </p>
      )}
      {rememberScope && (
        <p className="text-text-secondary text-xs">
          {localize(
            rememberScope === 'chat'
              ? 'com_ui_tool_approval_remember_chat'
              : 'com_ui_tool_approval_remember_always',
          )}
        </p>
      )}
      <div
        className={cn(
          'flex flex-wrap gap-2',
          /** The panel scrolls on a phone and the arguments can fill it: pinning the decision row to the
           *  bottom of that scroll keeps Approve and Reject on screen under any amount of arguments. */
          inPanel &&
            'border-border-light bg-surface-secondary sticky bottom-0 z-10 -mx-3 border-t px-3 py-2',
        )}
        data-testid={inPanel ? 'tool-approval-decisions-pinned' : undefined}
      >
        {allowedDecisions.map((decision) => {
          const Icon = DECISION_ICON[decision];
          const pressed = active === decision && (decision !== 'approve' || !allowAlways);
          return (
            <Button
              key={decision}
              size="sm"
              variant={pressed ? 'default' : 'outline'}
              disabled={held}
              aria-pressed={pressed}
              onClick={() =>
                updateDecisionDraft({ active: pressed ? null : decision, allowAlways: false })
              }
              className="inline-flex items-center gap-1.5"
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              {localize(
                decision === 'approve' && changed
                  ? 'com_ui_approve_edited'
                  : DECISION_LABEL[decision],
              )}
            </Button>
          );
        })}
        {canAllowAlways && (
          <Button
            size="sm"
            variant={allowAlways ? 'default' : 'outline'}
            disabled={locked}
            aria-pressed={allowAlways}
            aria-describedby={allowAlwaysHintId}
            onClick={() =>
              updateDecisionDraft({
                active: allowAlways ? null : 'approve',
                allowAlways: !allowAlways,
              })
            }
          >
            <CheckCheck className="h-4 w-4" aria-hidden="true" />
            {localize('com_ui_approve_always')}
          </Button>
        )}
      </div>
      {canAllowAlways && (
        <p
          id={allowAlwaysHintId}
          className={cn('text-text-secondary text-xs', !allowAlways && 'sr-only')}
        >
          {localize('com_ui_approve_always_hint')}
        </p>
      )}

      {active === 'edit' && (
        <div className="flex flex-col gap-1">
          <TextareaAutosize
            value={editText}
            disabled={held}
            onChange={(e) => updateDecisionDraft({ editText: e.target.value })}
            onKeyDown={handleEditKeyDown}
            minRows={3}
            maxRows={16}
            className={cn(fieldClasses, 'font-mono text-xs')}
            aria-label={localize('com_ui_edit')}
            aria-invalid={!editIsValid}
            aria-describedby={editIsValid ? undefined : invalidJsonId}
          />
          {!editIsValid && (
            <span id={invalidJsonId} className="text-text-warning text-xs">
              {localize('com_ui_invalid_json')}
            </span>
          )}
        </div>
      )}

      {active === 'respond' && (
        <TextareaAutosize
          value={responseText}
          disabled={locked}
          onChange={(e) => updateDecisionDraft({ responseText: e.target.value })}
          onKeyDown={handleTextKeyDown}
          minRows={2}
          maxRows={12}
          placeholder={localize('com_ui_tool_response_placeholder')}
          className={cn(fieldClasses, 'text-sm')}
          aria-label={localize('com_ui_respond')}
        />
      )}

      {active === 'reject' && (
        <TextareaAutosize
          value={reason}
          disabled={locked}
          onChange={(e) => updateDecisionDraft({ reason: e.target.value })}
          onKeyDown={handleTextKeyDown}
          minRows={1}
          maxRows={6}
          placeholder={localize('com_ui_reject_reason_placeholder')}
          className={cn(fieldClasses, 'text-sm')}
          aria-label={localize('com_ui_reject')}
        />
      )}

      {!inPanel && isLead && (
        <div className="mt-1 flex items-center gap-3">
          <Button
            size="sm"
            variant="submit"
            loading={status === 'submitting'}
            disabled={status !== 'submitting' && (!ready || held)}
            onClick={() => submitToolApproval(actionId)}
          >
            {submitLabel}
          </Button>
          {status === 'expired' && (
            <span className="text-text-warning flex items-center text-xs">
              <TriangleAlert className="me-1.5 h-4 w-4" aria-hidden="true" />
              {localize('com_ui_approval_expired')}
            </span>
          )}
          {status === 'error' && (
            <span className="text-text-warning flex items-center text-xs">
              <TriangleAlert className="me-1.5 h-4 w-4" aria-hidden="true" />
              {localize('com_ui_approval_error')}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The card the thread draws under a paused call: the composed card when the card composer worded this call, else the review card
 * below. A browser card that is answering this call holds the question
 * (its band is the only place to answer it), so the thread's own card stands down for exactly the calls a mounted
 * card holds; every other paused call, and every call of an action that also holds another tool, keeps it.
 */
export function ThreadToolApproval(props: React.ComponentProps<typeof ToolApproval>) {
  const conversationId =
    useContext(ChatContext)?.conversation?.conversationId ?? Constants.NEW_CONVO;
  const ownedByCard = useAtomValue(browserBandIdsFamily(conversationId));
  const composed = useComposedCard(props.toolCallId);
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  /** A message is answered on the message card, which the thread draws in place of the step. */
  if (isSendPause(pendingAction)) {
    return null;
  }
  if (ownedByCard.includes(props.toolCallId)) {
    return null;
  }
  /** A call the card composer worded is answered on its card, in the thread where the call happened. */
  /** One `Reveal` for both: the composed card taking the plain one's place is no second arrival. */
  return (
    <Reveal ids={[`approval:${props.toolCallId}`]}>
      {composed != null ? (
        <ComposedApprovalCard
          card={composed}
          actionId={props.approval.actionId}
          toolCallId={props.toolCallId}
        />
      ) : (
        <ToolApproval {...props} />
      )}
    </Reveal>
  );
}
