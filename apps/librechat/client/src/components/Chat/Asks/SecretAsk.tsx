/**
 * TENANT-ONLY. The card a password request is answered in (LOR-672): where the owner sees what is asked (the site
 * and the browser profile, both the escalation service's own facts, never the page's or the model's word for them)
 * and types the one value, in one step, inside the app. The push opens the app on it (`/c/new?browser=<profile>&ask=<id>`).
 *
 * The value:
 *   - lives in the input's own DOM node, never in React state, a query, a cache entry or a log line: the card
 *     reads it once, on submit, hands it to `onSubmit` and clears the field. Only "is it long enough" is state;
 *   - the input is `type=password` with `autocomplete=one-time-code` and the password managers' opt-out
 *     attributes, because Chrome ignores `off` on a password field and would offer to save it as Vera's own
 *     password (measured on Android 2026-10-20);
 *   - the page the model drives is not this page: nothing here is reachable from it (the route behind it needs the
 *     signed-in session).
 *
 * Drawn on the action card's frame (LOR-997): its states (waiting with the form, working with the V in the pressed button, done, declined,
 * expired, failed with the field kept, what went wrong and one button to try again), its chip, its facts band and its buttons. Each
 * state keeps its own wording: sent, cancelled, expired, answered on another device.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '@librechat/client';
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
import { Check, Clock, Eye, EyeOff, KeyRound, X } from 'lucide-react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { TenantAskError } from '~/hooks/useTenantAsks';
import type { PasswordAsk } from '~/hooks/useTenantAsks';
import { cn } from '~/utils';
import { CARD_STATE_KEY } from '../ActionCard/model';
import { MAX_PASSWORD_CHARS, hasLapsed, isPlausiblePassword, minutesLeft } from './askModel';

/** The card is shown for this long after the password was sent, then folds away. */
export const SENT_LINGER_MS = 4000;

type Phase = 'idle' | 'sending' | 'cancelling' | 'sent' | 'cancelled' | 'failed';

const ERROR_KEY: Record<string, TranslationKeys> = {
  badValue: 'com_ui_ask_error_bad_value',
  busy: 'com_ui_ask_error_busy',
  closed: 'com_ui_ask_error_closed',
  answered: 'com_ui_ask_error_closed',
  'no-ask': 'com_ui_ask_error_closed',
  unreachable: 'com_ui_ask_error_unreachable',
};

const ASKER_KEY = {
  person: 'com_ui_ask_asker_person',
  worker: 'com_ui_ask_asker_worker',
} as const satisfies Record<PasswordAsk['initiator'], TranslationKeys>;

export interface SecretAskProps {
  ask: PasswordAsk;
  /** Sends the typed value. Rejects with a `TenantAskError`. The card never calls it with anything but the field's value. */
  onSubmit: (gateId: string, value: string) => Promise<void>;
  onCancel: (gateId: string) => Promise<void>;
  /** The card has nothing left to say (sent, cancelled or closed and acknowledged). */
  onDone?: (gateId: string) => void;
  /** Opened from a push: take the keyboard to the field. */
  takeFocus?: boolean;
  /** The clock, for a test. */
  now?: () => number;
}

export default function SecretAsk({
  ask,
  onSubmit,
  onCancel,
  onDone,
  takeFocus = false,
  now = Date.now,
}: SecretAskProps) {
  const localize = useLocalize();
  const titleId = useId();
  const fieldId = useId();
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [plausible, setPlausible] = useState(false);
  const [shown, setShown] = useState(false);
  const [failure, setFailure] = useState<TranslationKeys | null>(null);
  const [clock, setClock] = useState(() => now());

  // A request counts its time down in whole minutes; a tick every 15 s is as often as that can change the text.
  useEffect(() => {
    const timer = window.setInterval(() => setClock(now()), 15_000);
    return () => window.clearInterval(timer);
  }, [now]);

  useEffect(() => {
    if (takeFocus && phase === 'idle') {
      input.current?.focus();
    }
  }, [takeFocus, phase]);

  const lapsed = ask.status === 'pending' && hasLapsed(ask.expiresAt, clock);
  /** What the card is, from what this device did and what the service says. This device's own answer wins. */
  const view = ((): 'form' | 'sent' | 'cancelled' | 'expired' | 'elsewhere' => {
    if (phase === 'sent') {
      return 'sent';
    }
    if (phase === 'cancelled' || ask.status === 'cancelled') {
      return 'cancelled';
    }
    if (ask.status === 'answered') {
      return 'elsewhere';
    }
    return ask.status === 'expired' || lapsed ? 'expired' : 'form';
  })();

  // A card that has said its piece folds away on its own after a moment; the person can also close it.
  useEffect(() => {
    if (view !== 'sent') {
      return undefined;
    }
    const timer = window.setTimeout(() => onDone?.(ask.id), SENT_LINGER_MS);
    return () => window.clearTimeout(timer);
  }, [view, onDone, ask.id]);

  // The field is emptied whenever the form goes away, whatever took it away.
  useEffect(() => {
    if (view !== 'form' && input.current) {
      input.current.value = '';
    }
  }, [view]);

  const fail = useCallback((error: unknown) => {
    const code = error instanceof TenantAskError ? error.code : 'unreachable';
    setFailure(ERROR_KEY[code] ?? 'com_ui_ask_error_unreachable');
    setPhase('failed');
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const field = input.current;
    if (
      !field ||
      phase === 'sending' ||
      phase === 'cancelling' ||
      !isPlausiblePassword(field.value)
    ) {
      return;
    }
    setPhase('sending');
    setFailure(null);
    try {
      await onSubmit(ask.id, field.value);
      field.value = '';
      setPlausible(false);
      setPhase('sent');
    } catch (error) {
      fail(error);
    }
  };

  const cancel = async () => {
    if (phase === 'sending' || phase === 'cancelling') {
      return;
    }
    setPhase('cancelling');
    setFailure(null);
    try {
      await onCancel(ask.id);
      if (input.current) {
        input.current.value = '';
      }
      setPhase('cancelled');
    } catch (error) {
      fail(error);
    }
  };

  const busy = phase === 'sending' || phase === 'cancelling';
  const left = minutesLeft(ask.expiresAt, clock);
  const sendKey = ((): TranslationKeys => {
    if (phase === 'sending') {
      return 'com_ui_ask_sending';
    }
    return phase === 'failed' ? 'com_ui_ask_retry' : 'com_ui_ask_password_send';
  })();
  const state = ((): CardState => {
    switch (view) {
      case 'form':
        if (busy) {
          return 'working';
        }
        return phase === 'failed' ? 'failed' : 'waiting';
      case 'sent':
      case 'elsewhere':
        return 'done';
      case 'cancelled':
        return 'declined';
      default:
        return 'expired';
    }
  })();
  const chipKey =
    (
      {
        sent: 'com_ui_action_card_state_sent',
        elsewhere: 'com_ui_action_card_state_answered',
        cancelled: 'com_ui_action_card_state_cancelled',
      } as Partial<Record<typeof view, TranslationKeys>>
    )[view] ?? CARD_STATE_KEY[state];
  const closedKey = (
    {
      sent: 'com_ui_ask_sent',
      cancelled: 'com_ui_ask_cancelled',
      elsewhere: 'com_ui_ask_answered_elsewhere',
      expired: 'com_ui_ask_expired',
      form: 'com_ui_ask_expired',
    } as const satisfies Record<typeof view, TranslationKeys>
  )[view];
  const Icon = ((): typeof Check => {
    if (view === 'sent') {
      return Check;
    }
    return view === 'form' ? KeyRound : Clock;
  })();

  return (
    <CardFrame
      state={state}
      labelledBy={titleId}
      testId="ask-secret"
      askId={ask.id}
      highlighted={takeFocus && view === 'form'}
    >
      <CardHeader
        titleId={titleId}
        leading={<Icon aria-hidden="true" className="text-text-secondary size-4" />}
        title={localize('com_ui_ask_password_title', { 0: ask.host })}
        trailing={
          <>
            {view === 'form' && left != null && (
              <span
                className="text-text-secondary shrink-0 self-center text-xs"
                data-testid="ask-secret-expiry"
              >
                {localize('com_ui_ask_expires_in', { 0: left })}
              </span>
            )}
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

      {view !== 'form' ? (
        <CardStatus testId="ask-secret-closed">{localize(closedKey)}</CardStatus>
      ) : (
        <form onSubmit={submit} autoComplete="off" className="mt-2.5" data-testid="ask-secret-form">
          <p className="text-text-secondary text-sm">{localize('com_ui_ask_password_lead')}</p>
          <CardFacts
            facts={[
              {
                key: 'site',
                label: localize('com_ui_ask_site'),
                testId: 'ask-secret-site',
                value: (
                  <>
                    <span className="font-semibold">{ask.host}</span>
                    <span className="text-text-secondary mt-0.5 block text-xs font-normal">
                      {ask.origin}
                    </span>
                  </>
                ),
              },
              { key: 'profile', label: localize('com_ui_ask_profile'), value: ask.profile },
              {
                key: 'asker',
                label: localize('com_ui_ask_asked_by'),
                value: localize(ASKER_KEY[ask.initiator] ?? ASKER_KEY.person),
              },
              ...(ask.title !== ''
                ? [{ key: 'page', label: localize('com_ui_ask_page'), value: ask.title }]
                : []),
              {
                key: 'words',
                label: localize('com_ui_ask_asked_for'),
                testId: 'ask-secret-model-words',
                value: (
                  <>
                    <span className="font-normal italic">{ask.label}</span>
                    {ask.reason !== '' && (
                      <span className="mt-0.5 block font-normal italic">{ask.reason}</span>
                    )}
                    <span className="text-text-secondary mt-0.5 block text-xs font-normal not-italic">
                      {localize('com_ui_ask_model_words')}
                    </span>
                  </>
                ),
              },
            ]}
          />
          <p className="text-text-primary mt-3 text-sm font-medium">
            {localize('com_ui_ask_check')}
          </p>

          <label htmlFor={fieldId} className="text-text-primary mt-3 block text-sm font-medium">
            {localize('com_ui_ask_password_field')}
          </label>
          <div className="mt-1 flex items-stretch gap-1.5">
            <input
              ref={input}
              id={fieldId}
              type={shown ? 'text' : 'password'}
              inputMode="text"
              autoComplete="one-time-code"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore
              data-bwignore="true"
              data-form-type="other"
              maxLength={MAX_PASSWORD_CHARS}
              aria-describedby={hintId}
              aria-invalid={phase === 'failed' && failure === 'com_ui_ask_error_bad_value'}
              disabled={busy}
              onInput={(event) => setPlausible(isPlausiblePassword(event.currentTarget.value))}
              className={cn(
                'border-border-medium bg-surface-primary text-text-primary h-11 min-w-0 flex-1 rounded-md border px-3 text-base',
                'transition-colors duration-150 motion-reduce:transition-none',
                'focus-visible:ring-ring-primary focus-visible:ring-2 focus-visible:outline-none',
                'disabled:opacity-60',
              )}
              data-testid="ask-secret-input"
            />
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-11 shrink-0"
              aria-pressed={shown}
              aria-label={localize(shown ? 'com_ui_ask_password_hide' : 'com_ui_ask_password_show')}
              onClick={() => setShown((value) => !value)}
            >
              {shown ? (
                <EyeOff aria-hidden="true" className="size-4" />
              ) : (
                <Eye aria-hidden="true" className="size-4" />
              )}
            </Button>
          </div>
          <p id={hintId} className="text-text-secondary mt-1 text-xs">
            {localize('com_ui_ask_password_hint')}
          </p>

          {phase === 'failed' && failure != null && (
            <CardFailure testId="ask-secret-error">{localize(failure)}</CardFailure>
          )}

          <CardActions labelledBy={titleId}>
            <CardButton
              type="submit"
              intent="primary"
              disabled={!plausible || phase === 'cancelling'}
              loading={phase === 'sending'}
              data-testid="ask-secret-send"
            >
              {localize(sendKey)}
            </CardButton>
            <CardButton
              disabled={phase === 'sending'}
              loading={phase === 'cancelling'}
              onClick={() => void cancel()}
              data-testid="ask-secret-cancel"
            >
              {localize('com_ui_ask_cancel')}
            </CardButton>
          </CardActions>
        </form>
      )}
    </CardFrame>
  );
}
