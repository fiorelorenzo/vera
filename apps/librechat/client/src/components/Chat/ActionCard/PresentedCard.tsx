/**
 * TENANT-ONLY. A card a voice put in the chat on purpose (`present_card`, LOR-995, LOR-996), drawn on the action card's frame.
 *
 * A card that waits is a live `ask_user_question` pause: a press that decides something answers it with the button's id and the
 * run resumes; the effect it carries is read from the card the tool built from its own arguments, never from what this component
 * posts. A card that does not wait has no pause: `reply` and `call_tool` send a chat message, which the model answers with an
 * ordinary call that meets every gate, `dismiss` hides it, `open` goes to its target. `open` never answers a pause, and the
 * card has no approve or decline: nothing here can resolve an approval, a gate or another card.
 */
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Input } from '@librechat/client';
import { PRESENT_CARD_EMPTY_FIELD, resolveOpenTarget } from 'librechat-data-provider';
import type { PresentedCard, PresentedCardButton } from 'librechat-data-provider';
import { useOptionalMessagesOperations } from '~/Providers';
import {
  useAskSubmitStatus,
  useResumeSubmit,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import { useLocalize } from '~/hooks';
import type { TranslationKeys } from '~/hooks';
import ActionCard from './ActionCard';
import { chosenButtonId } from './presented';
import type { ActionCardButton, ActionCardState, ActionCardView } from './model';

/** What the button names, drawn after its caption: the tool a call goes to, the host or path an open goes to. */
function detailOf(button: PresentedCardButton): string | undefined {
  if (button.effect === 'call_tool') {
    return button.target;
  }
  if (button.effect === 'open') {
    const target = resolveOpenTarget(button.target);
    return target?.kind === 'link' ? target.host : target?.href;
  }
  return undefined;
}

function messageFor(button: PresentedCardButton): string {
  if (button.effect !== 'call_tool') {
    return button.label;
  }
  return [
    button.label,
    '',
    `Call the tool \`${button.target}\` with these arguments:`,
    '```json',
    JSON.stringify(button.args ?? {}, null, 2),
    '```',
  ].join('\n');
}

export default function PresentedCardView({
  card,
  toolCallId,
  actionId,
  output = '',
  settled = false,
}: {
  card: PresentedCard;
  toolCallId?: string;
  /** The live pause this card is the question of; absent for a card that does not wait or one already answered. */
  actionId?: string;
  /** The tool call's stored output, which names the button once the card was answered. */
  output?: string;
  /** The turn is over: a card that waited and has no answer was never answered. */
  settled?: boolean;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const ask = useOptionalMessagesOperations()?.ask;
  const { getAskStatus } = useAskSubmitStatus();
  const { submitAskAnswer } = useResumeSubmit();
  const [pressedId, setPressedId] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [decidedAt, setDecidedAt] = useState<Date | undefined>(undefined);

  const status = actionId != null ? getAskStatus(actionId) : 'idle';
  const answeredId = chosenButtonId(output) ?? (status === 'submitted' ? pressedId : null);
  const answered = card.buttons.find((button) => button.id === answeredId);

  if (dismissed) {
    return null;
  }

  const view: ActionCardView & { buttons: ActionCardButton[] } = {
    id: toolCallId ?? actionId ?? 'present-card',
    status: 'composed',
    title: card.title,
    note: card.body,
    facts: [],
    model: '',
    buttons: card.buttons.map((button) => ({
      id: button.id,
      effect: button.effect,
      label: button.label,
      detail: detailOf(button),
      ...(button.effect === 'reply' && {
        captionKey: 'com_ui_action_card_effect_reply_choice' as const,
      }),
    })),
  };

  let state: ActionCardState = 'waiting';
  let chipKey: TranslationKeys | null | undefined;
  if (answered != null) {
    state = answered.effect === 'dismiss' ? 'declined' : 'done';
    chipKey =
      answered.effect === 'dismiss'
        ? 'com_ui_action_card_state_closed'
        : 'com_ui_action_card_state_answered';
  } else if (actionId != null) {
    const byStatus = { submitting: 'working', error: 'failed', expired: 'expired' } as const;
    state = byStatus[status as keyof typeof byStatus] ?? 'waiting';
  } else if (card.wait) {
    state = settled ? 'expired' : 'waiting';
  } else {
    chipKey = pressedId != null ? 'com_ui_action_card_state_sent' : null;
    state = pressedId != null ? 'done' : 'waiting';
  }
  const open = (button: PresentedCardButton) => {
    const target = resolveOpenTarget(button.target);
    if (target == null) {
      return;
    }
    if (target.kind === 'path') {
      navigate(target.href);
    } else {
      window.open(target.href, '_blank', 'noopener,noreferrer');
    }
  };

  const press = (pressed: ActionCardButton) => {
    const button = card.buttons.find((candidate) => candidate.id === pressed.id);
    if (button == null || state === 'working' || state === 'done' || state === 'expired') {
      return;
    }
    if (button.effect === 'open') {
      open(button);
      return;
    }
    if (actionId != null) {
      setPressedId(button.id);
      setDecidedAt(new Date());
      const answers: Record<string, string> = { card: button.id };
      for (const field of card.fields) {
        const typed = values[field.id]?.trim() ?? '';
        answers[field.id] = typed !== '' ? typed : PRESENT_CARD_EMPTY_FIELD;
      }
      submitAskAnswer(actionId, answers);
      return;
    }
    if (button.effect === 'dismiss') {
      setDismissed(true);
      return;
    }
    setPressedId(button.id);
    setDecidedAt(new Date());
    ask?.({ text: messageFor(button) });
  };

  const callTools = card.buttons.filter((button) => button.effect === 'call_tool');
  const details =
    callTools.length > 0 ? (
      <div className="flex flex-col gap-2 text-xs" data-testid="present-card-calls">
        {callTools.map((button) => (
          <div key={button.id}>
            <div className="text-text-primary font-medium [overflow-wrap:anywhere]">
              {button.label}: {button.target}
            </div>
            <pre className="bg-surface-secondary text-text-secondary mt-1 overflow-x-auto rounded-md p-2 [overflow-wrap:anywhere] whitespace-pre-wrap">
              {JSON.stringify(button.args ?? {}, null, 2)}
            </pre>
          </div>
        ))}
      </div>
    ) : undefined;

  const fields =
    actionId != null && answered == null && card.fields.length > 0 ? (
      <div className="mt-3 flex flex-col gap-2" data-testid="present-card-fields">
        {card.fields.map((field) => (
          <label key={field.id} className="text-text-secondary flex flex-col gap-1 text-xs">
            {field.label}
            <Input
              value={values[field.id] ?? ''}
              disabled={state === 'working'}
              maxLength={500}
              onChange={(event) =>
                setValues((previous) => ({ ...previous, [field.id]: event.target.value }))
              }
            />
          </label>
        ))}
      </div>
    ) : undefined;

  return (
    <ActionCard
      card={view}
      state={state}
      chipKey={chipKey}
      pressedId={pressedId}
      decidedAt={decidedAt}
      outcome={answered?.label}
      failure={state === 'failed' ? localize('com_ui_approval_error') : undefined}
      details={details}
      fields={fields}
      onPress={press}
    />
  );
}
