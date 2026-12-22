/**
 * TENANT-ONLY. The card a worker's question is answered in when it belongs to no run's task panel: the
 * question as the worker wrote it (data, shown as plain text, never as markup or a link), drawn from its schema: one
 * button per option, or a line of text when it offers none. The push opens the app on it (`/c/new?ask=<id>`).
 *
 * What is sent is `{ action: 'accept', content: { answer } }`, which the service accepts only if it fits the schema it
 * holds. A second tap while one is in flight does nothing, and a retry after a failure is the same answer
 * (the hook keeps the idempotency key).
 *
 * Drawn on the action card's frame: the states are the card's (waiting, working with the V in the chosen button, done, expired,
 * failed with the question still open and what went wrong), the chip says which, and the buttons are the card's.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { Button, disabledFillClasses } from '@librechat/client';
import {
  CardActions,
  CardButton,
  CardChip,
  CardFacts,
  CardFailure,
  CardFrame,
  CardHeader,
  CardStatus,
} from '@librechat/chat/components';
import type { CardState } from '@librechat/chat/components';
import { Check, CircleHelp, Clock, X } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { CARD_STATE_KEY } from '../ActionCard/model';
import { LeaseNote, isDeny, leaseOption, leaseTitle, leaseFacts } from './LeaseFacts';
import { TenantAskError } from '~/hooks/useTenantAsks';
import type { GateAsk as GateAskModel, GateChoice } from '~/hooks/useTenantAsks';
import { cn } from '~/utils';

/** The card is shown for this long after the answer was sent, then folds away. */
export const ANSWERED_LINGER_MS = 4000;
const MAX_TEXT_CHARS = 2000;
/** A field that may take more than this is written over several lines. */
const ONE_LINE_CHARS = 200;
const fieldClasses = cn(
  'border-border-medium bg-surface-primary text-text-primary mt-1 w-full resize-y rounded-md border px-3 py-2 text-base',
  'transition-colors duration-150 motion-reduce:transition-none',
  'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none disabled:opacity-60',
);

type Phase = 'idle' | 'sending' | 'sent' | 'failed';

const ERROR_KEY: Record<string, TranslationKeys> = {
  answered: 'com_ui_ask_gate_error_answered',
  closed: 'com_ui_ask_gate_error_answered',
  'no-ask': 'com_ui_ask_gate_error_answered',
  invalid: 'com_ui_ask_gate_error_invalid',
  unreachable: 'com_ui_ask_error_unreachable',
};

export interface GateAskProps {
  ask: GateAskModel;
  onAnswer: (gateId: string, choice: GateChoice) => Promise<void>;
  onDone?: (gateId: string) => void;
  /** Opened from a push: take the keyboard to the text field, when there is one. */
  takeFocus?: boolean;
}

export default function GateAsk({ ask, onAnswer, onDone, takeFocus = false }: GateAskProps) {
  const localize = useLocalize();
  const titleId = useId();
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [chosen, setChosen] = useState<string | null>(null);
  const [chosenIndex, setChosenIndex] = useState<number | null>(null);
  const [failure, setFailure] = useState<TranslationKeys | null>(null);
  const [typed, setTyped] = useState('');
  const options = ask.requestedSchema?.properties.answer?.enum ?? ask.options;
  const freeText = options.length === 0;
  /** What may be changed before answering; sent only when it was. */
  const editable = Object.entries(ask.requestedSchema?.properties ?? {}).filter(
    ([name, field]) => name !== 'answer' && field?.default !== undefined,
  );
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});

  useEffect(() => {
    if (takeFocus && freeText && phase === 'idle') {
      field.current?.focus();
    }
  }, [takeFocus, freeText, phase]);

  const view = ((): 'form' | 'sent' | 'elsewhere' | 'expired' => {
    if (phase === 'sent') {
      return 'sent';
    }
    if (ask.status === 'answered') {
      return 'elsewhere';
    }
    return ask.status === 'expired' || ask.status === 'cancelled' ? 'expired' : 'form';
  })();

  useEffect(() => {
    if (view !== 'sent') {
      return undefined;
    }
    const timer = window.setTimeout(() => onDone?.(ask.id), ANSWERED_LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [view, onDone, ask.id]);

  const answer = async (choice: GateChoice, shownAs: string, index: number | null) => {
    if (phase === 'sending') {
      return;
    }
    setPhase('sending');
    setFailure(null);
    setChosen(shownAs);
    setChosenIndex(index);
    try {
      await onAnswer(ask.id, choice);
      setPhase('sent');
    } catch (error) {
      const code = error instanceof TenantAskError ? error.code : 'unreachable';
      setFailure(ERROR_KEY[code] ?? 'com_ui_ask_error_unreachable');
      setPhase('failed');
    }
  };

  const sendText = (event: FormEvent) => {
    event.preventDefault();
    const text = typed.trim();
    if (text !== '') {
      void answer({ action: 'accept', content: { answer: text } }, text, null);
    }
  };

  const busy = phase === 'sending';
  const lease = ask.lease;
  const leaseRows = lease ? leaseFacts(lease, localize) : [];
  /** A lease's options are the service's English words; the card says them in the person's language, and the answer is still the position. */
  const shown = (option: string) => (lease ? leaseOption(option, localize) : option);
  const intentOf = (index: number, option: string) => {
    if (lease && isDeny(option)) {
      return 'destructive';
    }
    return index === 0 ? 'primary' : 'secondary';
  };
  const sendKey = ((): TranslationKeys => {
    if (busy) {
      return 'com_ui_ask_sending';
    }
    return phase === 'failed' ? 'com_ui_ask_retry' : 'com_ui_ask_gate_send';
  })();
  const state = ((): CardState => {
    if (view === 'form') {
      if (phase === 'sending') {
        return 'working';
      }
      return phase === 'failed' ? 'failed' : 'waiting';
    }
    return view === 'expired' ? 'expired' : 'done';
  })();
  const chipKey = ((): TranslationKeys => {
    if (state === 'done') {
      return 'com_ui_action_card_state_answered';
    }
    return state === 'expired' ? 'com_ui_action_card_state_closed' : CARD_STATE_KEY[state];
  })();
  const titleKey = ((): TranslationKeys => {
    if (view === 'form') {
      return lease ? leaseTitle : 'com_ui_ask_gate_title';
    }
    return view === 'expired' ? 'com_ui_ask_gate_title_closed' : 'com_ui_ask_gate_title_answered';
  })();
  const Icon = ((): typeof Check => {
    if (view === 'sent') {
      return Check;
    }
    return view === 'form' ? CircleHelp : Clock;
  })();

  return (
    <CardFrame
      state={state}
      labelledBy={titleId}
      testId="ask-gate"
      askId={ask.id}
      highlighted={takeFocus && view === 'form'}
    >
      <CardHeader
        titleId={titleId}
        leading={<Icon aria-hidden="true" className="text-text-secondary size-4" />}
        title={localize(titleKey)}
        trailing={
          <>
            <CardChip state={state} label={localize(chipKey)} />
            {view !== 'form' && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="-my-1.5 -mr-1.5 size-8 shrink-0"
                aria-label={localize('com_ui_ask_dismiss')}
                onClick={() => onDone?.(ask.id)}
              >
                <X aria-hidden="true" className="size-4" />
              </Button>
            )}
          </>
        }
      />

      {ask.from ? (
        <p className="text-text-secondary mt-2 text-xs font-semibold" data-testid="ask-gate-from">
          {localize('com_ui_ask_gate_from', { 0: ask.from })}
        </p>
      ) : null}

      {lease ? (
        <CardFacts facts={leaseRows} testId="ask-lease" />
      ) : (
        <p
          className="text-text-primary mt-2 max-h-48 overflow-y-auto text-sm [overflow-wrap:anywhere] whitespace-pre-wrap"
          data-testid="ask-gate-question"
        >
          {ask.question}
        </p>
      )}

      {view === 'sent' && (
        <CardStatus testId="ask-gate-closed">
          {localize('com_ui_ask_gate_answered', { 0: chosen ?? '' })}
        </CardStatus>
      )}
      {view === 'elsewhere' && (
        <CardStatus testId="ask-gate-closed">
          {localize('com_ui_ask_answered_elsewhere')}
        </CardStatus>
      )}
      {view === 'expired' && (
        <CardStatus testId="ask-gate-closed">{localize('com_ui_ask_gate_expired')}</CardStatus>
      )}

      {view === 'form' && !freeText && (
        <CardActions labelledBy={titleId}>
          {options.map((option, index) => {
            const pressed = busy && chosenIndex === index;
            return (
              <CardButton
                key={`${index}:${option}`}
                intent={intentOf(index, option)}
                className="text-left [overflow-wrap:anywhere] whitespace-normal"
                disabled={busy && !pressed}
                loading={pressed}
                onClick={() =>
                  void answer(
                    { action: 'accept', content: { ...edits, answer: option } },
                    shown(option),
                    index,
                  )
                }
                data-testid={`ask-gate-option-${index}`}
              >
                {shown(option)}
              </CardButton>
            );
          })}
        </CardActions>
      )}
      {view === 'form' && !freeText && lease && <LeaseNote options={options} />}

      {view === 'form' && editable.length > 0 && !editing && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mt-2"
          disabled={busy}
          onClick={() => setEditing(true)}
          data-testid="ask-gate-edit"
        >
          {localize('com_ui_ask_gate_edit')}
        </Button>
      )}
      {view === 'form' && editing && (
        <div className="mt-3 space-y-2">
          {editable.map(([name, field]) => {
            const props = {
              id: `${fieldId}-${name}`,
              maxLength: field.maxLength,
              value: edits[name] ?? field.default,
              disabled: busy,
              onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                const { value } = event.target;
                setEdits((current) => ({ ...current, [name]: value }));
              },
              className: cn(fieldClasses, disabledFillClasses),
              'data-testid': `ask-gate-field-${name}`,
            };
            return (
              <div key={name}>
                <label htmlFor={props.id} className="text-text-primary block text-sm font-medium">
                  {field.title ?? name}
                </label>
                {(field.maxLength ?? 0) > ONE_LINE_CHARS ? (
                  <textarea rows={8} {...props} />
                ) : (
                  <input type="text" {...props} />
                )}
              </div>
            );
          })}
        </div>
      )}

      {view === 'form' && freeText && (
        <form onSubmit={sendText} className="mt-3">
          <label htmlFor={fieldId} className="text-text-primary block text-sm font-medium">
            {localize('com_ui_ask_gate_field')}
          </label>
          <textarea
            ref={field}
            id={fieldId}
            rows={3}
            maxLength={MAX_TEXT_CHARS}
            value={typed}
            disabled={busy}
            onChange={(event) => setTyped(event.target.value)}
            className={cn(fieldClasses, disabledFillClasses)}
            data-testid="ask-gate-input"
          />
          <CardButton
            type="submit"
            intent="primary"
            className="mt-2"
            disabled={typed.trim() === ''}
            loading={busy}
            data-testid="ask-gate-send"
          >
            {localize(sendKey)}
          </CardButton>
        </form>
      )}

      {phase === 'failed' && failure != null && view === 'form' && (
        <CardFailure testId="ask-gate-error">{localize(failure)}</CardFailure>
      )}
    </CardFrame>
  );
}
