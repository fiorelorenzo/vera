/**
 * TENANT-ONLY. Where a yes is answered: right above the composer, in sight whatever the thread shows, a delegated voice's call
 * included (docs/develop/decisions.md, "A yes is asked in one plain sentence"). One question at a time, "1 of 3" where several
 * calls wait; the last answer sends them together. A pause of messages is the message card's, not this one.
 */
import { memo, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents } from 'librechat-data-provider';
import type { CardState } from '@librechat/chat/components';
import {
  useApprovalContext,
  useResumeSubmit,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { isSendPause } from '~/components/Chat/Messages/Send/pause';
import { Reveal } from '~/components/Chat/Reveal';
import { isTouchFirst } from '~/components/Chat/welcome';
import { mainTextareaId } from '~/common';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import { parseToolName } from '@librechat/chat';
import { callText } from './callText';
import YesCard from './YesCard';

/** A press this soon after a question took the last one's place was meant for the last one. */
export const SETTLE_MS = 400;

const UNAVAILABLE_KEY: Record<
  NonNullable<Agents.ToolReviewConfig['remember_unavailable']>,
  TranslationKeys
> = {
  connection: 'com_ui_tool_approval_connection_unavailable',
  disabled: 'com_ui_tool_approval_remember_disabled',
  storage: 'com_ui_tool_approval_storage_unavailable',
  background: 'com_ui_tool_approval_background_unavailable',
};

function callArguments(args: Agents.ToolApprovalRequest['arguments']): Record<string, unknown> {
  if (typeof args !== 'string') {
    return args;
  }
  try {
    return JSON.parse(args) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function Pause({
  pendingAction,
  payload,
}: {
  pendingAction: Agents.PendingAction;
  payload: Agents.ToolApprovalInterruptPayload;
}): ReactNode {
  const localize = useLocalize();
  const { actionId } = pendingAction;
  const { setDecision, getDecision, isReady, getStatus, registerToolCall, unregisterToolCall } =
    useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const [pressed, setPressed] = useState<'yes' | 'no' | null>(null);
  const [always, setAlways] = useState(false);
  /** Counts the answers given, so the next question is drawn: the batch keeps them in a ref. */
  const [, setAnswered] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  /** When the question on screen replaced an answered one. */
  const advancedAt = useRef(0);
  const hadFocus = useRef(false);
  const requests = payload.action_requests;

  useEffect(() => {
    requests.forEach((request) => registerToolCall(actionId, request.tool_call_id));
    return () => requests.forEach((request) => unregisterToolCall(actionId, request.tool_call_id));
  }, [requests, actionId, registerToolCall, unregisterToolCall]);

  const open = requests.findIndex((request) => getDecision(actionId, request.tool_call_id) == null);
  /** All answered: the last stays on screen while the answers go, and to send them again if they did not. */
  const index = open === -1 ? requests.length - 1 : open;
  const request = requests[index];
  const id = request.tool_call_id;

  /**
   * The keyboard follows from a question to the next one, on its sentence and never its yes, so a held Enter approves nothing
   * unread; it goes to the composer when none is left, except on a phone, where that would raise the keyboard.
   */
  useEffect(() => {
    if (hadFocus.current) {
      root.current?.querySelector<HTMLElement>('[data-question-title]')?.focus();
    }
  }, [id]);
  useEffect(
    () => () => {
      if (hadFocus.current && !isTouchFirst()) {
        document.getElementById(mainTextareaId)?.focus();
      }
    },
    [],
  );

  const config = payload.review_configs.find((entry) => entry.tool_call_id === id);
  const allowed = config?.allowed_decisions ?? [];
  const status = getStatus(actionId);
  let state: CardState = 'waiting';
  if (status === 'submitting' || status === 'submitted') {
    state = 'working';
  } else if (status === 'expired') {
    state = 'expired';
  }

  /** Yes and no in the words the pause accepts: a call that takes only an edit or an answer of its own is still answered. */
  const decisionOfAnswer = (yes: boolean): Agents.ToolApprovalResolution => {
    if (yes && allowed.includes('approve')) {
      return {
        tool_call_id: id,
        decision: 'approve',
        ...(always && { scope: 'session' as const }),
      };
    }
    if (yes && allowed.includes('edit')) {
      return {
        tool_call_id: id,
        decision: 'edit',
        editedArguments: callArguments(request.arguments),
      };
    }
    if (!yes && allowed.includes('reject')) {
      return { tool_call_id: id, decision: 'reject' };
    }
    return {
      tool_call_id: id,
      decision: 'respond',
      responseText: localize(yes ? 'com_ui_yes_card_fallback_yes' : 'com_ui_yes_card_no'),
    };
  };

  const answer = (yes: boolean) => {
    if (Date.now() - advancedAt.current < SETTLE_MS) {
      return;
    }
    setPressed(yes ? 'yes' : 'no');
    setDecision(actionId, id, decisionOfAnswer(yes));
    if (isReady(actionId)) {
      submitToolApproval(actionId);
      return;
    }
    advancedAt.current = Date.now();
    setPressed(null);
    setAlways(false);
    setAnswered((count) => count + 1);
  };

  const { toolName, mcpServer } = parseToolName(request.name);
  /** A pause stored before questions were written has none: the tool is named and its arguments are open. */
  const written = pendingAction.questions?.[id];
  const question = written ?? {
    ask: localize('com_ui_yes_card_fallback', {
      0: mcpServer ? `${toolName} (${mcpServer})` : toolName,
    }),
    line: request.description ?? '',
    yes: localize('com_ui_yes_card_fallback_yes'),
    done: toolName,
    facts: Object.entries(callArguments(request.arguments)).map(([label, value]) => ({
      label,
      value: typeof value === 'string' ? value : JSON.stringify(value),
    })),
  };
  let note: string | undefined;
  if (config?.remember_unavailable != null) {
    note = localize(UNAVAILABLE_KEY[config.remember_unavailable]);
  } else if (config?.remember_scope != null) {
    note = localize(
      config.remember_scope === 'chat'
        ? 'com_ui_tool_approval_remember_chat'
        : 'com_ui_tool_approval_remember_always',
    );
  }
  let failure: string | undefined;
  if (status === 'error') {
    failure = localize('com_ui_approval_error');
  } else if (status === 'expired') {
    failure = localize('com_ui_approval_expired');
  }

  return (
    <div
      ref={root}
      onFocus={() => (hadFocus.current = true)}
      onBlur={(event) => {
        if (event.relatedTarget != null && !event.currentTarget.contains(event.relatedTarget)) {
          hadFocus.current = false;
        }
      }}
      role="region"
      aria-label={localize('com_ui_yes_card_region')}
      aria-live="polite"
      data-testid="ask-dock"
      className="w-full"
    >
      <Reveal key={id} ids={[`approval:${id}`]}>
        <YesCard
          id={id}
          question={question}
          call={callText(request.name, request.arguments)}
          state={state}
          pressed={pressed}
          position={
            requests.length > 1
              ? localize('com_ui_yes_card_position', { 0: index + 1, 1: requests.length })
              : undefined
          }
          warning={pendingAction.secondRead?.[id]}
          note={note}
          reason={written == null ? undefined : request.description}
          detailsOpen={written == null}
          always={
            config?.allow_always === true && allowed.includes('approve')
              ? { checked: always, onChange: setAlways }
              : undefined
          }
          failure={failure}
          canApprove={allowed.some((decision) => decision !== 'reject')}
          onYes={() => answer(true)}
          onNo={() => answer(false)}
        />
      </Reveal>
    </div>
  );
}

function AskDock({ conversationId }: { conversationId: string }): ReactNode {
  const pendingAction = useAtomValue(pendingApprovalActionFamily(conversationId));
  const payload = pendingAction?.payload.type === 'tool_approval' ? pendingAction.payload : null;
  if (
    pendingAction == null ||
    payload == null ||
    payload.action_requests.length === 0 ||
    /* The message card answers these. */
    isSendPause(pendingAction)
  ) {
    return null;
  }
  return <Pause key={pendingAction.actionId} pendingAction={pendingAction} payload={payload} />;
}

export default memo(AskDock);
