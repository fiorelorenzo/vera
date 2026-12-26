/**
 * TENANT-ONLY. The one card an approval is drawn in (docs/develop/decisions.md, the 2026-12-01 action card rows): a header
 * (the connector's logo, the title a model wrote, a status chip), the facts band code drew from the call's arguments (for a message,
 * the draft itself instead), the model's
 * note (collapsible), the buttons with the effect of each written under it, and a footer naming the model. After the decision it
 * folds to one line with the outcome and the time. Presentational: the thread, the composer's pointer and the browser band all draw
 * this and nothing else.
 *
 * The card is drawn at once, before the composer model has written anything (`card.status === 'composing'`): the facts band and the
 * plain yes and no, which already work, with the small V mark where the title will be and no note or footer yet. The words arrive on
 * the same card (the title, the note, the labels) without anything moving: no skeleton, and a button keeps its place. A plain card, one
 * no model has worded (yet, or at all), says what the gate would (`wording`) under its header and opens with its arguments
 * shown, since the facts band holds only the first few, cut short, and one press runs all of them.
 *
 * Nothing here is written by the model except the title, the note and the button labels; the facts, the chip, the colours, the
 * icons and the effect captions come from code and from the state. States: waiting, working (the small V drawing inside the pressed
 * button, the others dimmed), done, declined, expired, failed with its reason. Motion: enter 200 ms (fade and an 8 px rise), press
 * 120 ms, fold 200 ms; none of it under reduced motion.
 */
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@librechat/client';
import {
  CardActions,
  CardButton,
  CardChip,
  CardFacts,
  CardFailure,
  CardFolded,
  CardFrame,
  CardHeader,
} from '@librechat/chat/components';
import type { CardButtonRole, CardFact } from '@librechat/chat/components';
import { ChevronDown } from 'lucide-react';
import type { Agents } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn, formatTime } from '~/utils';
import { InlineMark } from '~/components/Loading';
import CardNote from './CardNote';
import { CARD_STATE_KEY } from './model';
import type { ActionCardButton, ActionCardEffect, ActionCardState, ActionCardView } from './model';

const FACT_KEY: Record<Exclude<Agents.ApprovalCardFact['kind'], 'field'>, TranslationKeys> = {
  recipient: 'com_ui_action_card_fact_recipient',
  amount: 'com_ui_action_card_fact_amount',
  page: 'com_ui_action_card_fact_page',
  file: 'com_ui_action_card_fact_file',
};

const CAPTION_KEY: Record<ActionCardEffect, TranslationKeys> = {
  approve: 'com_ui_action_card_effect_approve',
  decline: 'com_ui_action_card_effect_decline',
  reply: 'com_ui_action_card_effect_reply',
};

/** The reference sheet's colours: a yes is green, a no a red outline, the rest a neutral outline. */
const BUTTON_INTENT: Record<ActionCardEffect, CardButtonRole> = {
  approve: 'approve',
  decline: 'decline',
  reply: 'secondary',
};

const CAPTION_CLASS: Record<ActionCardEffect, string> = {
  approve: 'text-status-success',
  decline: 'text-text-destructive',
  reply: 'text-text-secondary',
};

export interface ActionCardProps<B extends ActionCardButton = ActionCardButton> {
  card: Omit<ActionCardView, 'buttons'> & { buttons: B[] };
  state: ActionCardState;
  /** The button that was pressed, once one was: it carries the loader while the answer is in flight. */
  pressedId?: string | null;
  /** The connector's logo, drawn by the caller from the tool's server. */
  logo?: ReactNode;
  /** The call's arguments drawn by code, shown on demand: nobody decides a call whose arguments cannot be read. */
  details?: ReactNode;
  /** The message the call would send, drawn open in place of the facts band; its raw arguments are behind its own fold. */
  draft?: ReactNode;
  /** A line the card opens with, above the facts: what a second model made of a payment or a deletion. */
  notice?: ReactNode;
  /** When the person answered, for the folded line. */
  decidedAt?: Date;
  /** Why the answer failed, under the buttons; the buttons stay so the same answer can be sent again. */
  failure?: string;
  /** The gate's own words for the call, drawn while no model's words are on the card: who reads what is saved, a call nobody could read. */
  wording?: { title?: string; description: string };
  /** A narrow surface (the browser band): the same card with less padding. */
  compact?: boolean;
  /** What the person chose, on a decided card: shown after the title on the folded line. */
  outcome?: string;
  onPress: (button: B) => void;
}

/** A folding part of the card: a quiet button that names what it would show or hide, and a panel that rolls open (not under reduced motion). */
function Disclosure({
  showKey,
  hideKey,
  defaultOpen = false,
  toggleTestId,
  contentTestId,
  className,
  children,
}: {
  showKey: TranslationKeys;
  hideKey: TranslationKeys;
  defaultOpen?: boolean;
  toggleTestId?: string;
  contentTestId?: string;
  className?: string;
  children: ReactNode;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={className}>
      <CollapsibleTrigger asChild>
        <Button type="button" variant="quiet" size="xs" data-testid={toggleTestId}>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'duration-motion-enter size-3.5 transition-transform motion-reduce:transition-none',
              !open && '-rotate-90',
            )}
          />
          {localize(open ? hideKey : showKey)}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent motion="height" className="overflow-hidden">
        <div className="pt-1.5" data-testid={contentTestId}>
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export default function ActionCard<B extends ActionCardButton = ActionCardButton>({
  card,
  state,
  pressedId = null,
  logo,
  details,
  draft,
  notice,
  decidedAt,
  failure,
  wording,
  compact = false,
  outcome,
  onPress,
}: ActionCardProps<B>) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const titleId = useId();
  const folded = state === 'done' || state === 'declined' || state === 'expired';
  const working = state === 'working';
  const hasNote = card.note.trim() !== '';
  const composing = card.status === 'composing';
  const plain = composing || card.model === '';
  const title = card.title !== '' ? card.title : localize('com_ui_action_card_title_fallback');
  const chipLabel = localize(CARD_STATE_KEY[state]);
  const time = decidedAt == null ? null : formatTime(decidedAt, i18n.language);
  const facts: CardFact[] = card.facts.map((fact, index) => ({
    key: `${fact.kind}:${fact.name ?? ''}:${index}`,
    label: fact.kind === 'field' ? (fact.name ?? '') : localize(FACT_KEY[fact.kind]),
    value: fact.value,
    masked: fact.masked === true,
  }));

  return (
    <CardFrame
      state={state}
      labelledBy={titleId}
      testId="action-card"
      askId={card.id}
      cardId={card.id}
      compact={compact}
    >
      {folded ? (
        <>
          <span id={titleId} className="sr-only">
            {title}
          </span>
          <CardFolded
            title={title}
            state={state}
            outcome={outcome}
            stamp={`${chipLabel}${time != null ? ` · ${time}` : ''}`}
          />
        </>
      ) : (
        <div>
          <CardHeader
            titleId={titleId}
            leading={logo}
            busy={composing}
            titleTestId={composing ? 'action-card-composing' : undefined}
            title={
              composing ? (
                <span className="text-text-secondary inline-flex items-center gap-1.5 font-normal">
                  <InlineMark className="shrink-0" />
                  {localize('com_ui_action_card_composing')}
                </span>
              ) : (
                title
              )
            }
            trailing={<CardChip state={state} label={chipLabel} />}
          />

          {plain && wording != null && (
            <div className="mt-3 text-sm" data-testid="action-card-wording">
              {wording.title != null && (
                <p className="text-text-primary font-semibold">{wording.title}</p>
              )}
              <p className="text-text-secondary">{wording.description}</p>
            </div>
          )}

          {notice}

          {draft != null ? (
            <div className="mt-3">{draft}</div>
          ) : (
            <CardFacts facts={facts} testId="action-card-facts" />
          )}

          {hasNote && (
            <Disclosure
              showKey="com_ui_action_card_note_show"
              hideKey="com_ui_action_card_note_hide"
              defaultOpen
              className="mt-3"
            >
              <CardNote text={card.note} />
            </Disclosure>
          )}

          {draft == null && details != null && (
            <Disclosure
              showKey="com_ui_action_card_details_show"
              hideKey="com_ui_action_card_details_hide"
              defaultOpen={plain}
              toggleTestId="action-card-details-toggle"
              contentTestId="action-card-details"
              className="mt-2"
            >
              {details}
            </Disclosure>
          )}

          <CardActions labelledBy={titleId}>
            {card.buttons.map((button) => {
              const pressed = pressedId === button.id;
              return (
                <div key={button.id} className="flex min-w-0 flex-col items-start gap-1">
                  <CardButton
                    intent={BUTTON_INTENT[button.effect]}
                    className="h-auto min-h-10 max-w-full [overflow-wrap:anywhere] whitespace-normal"
                    disabled={working && !pressed}
                    loading={working && pressed}
                    data-effect={button.effect}
                    data-testid={`action-card-button-${button.effect}`}
                    onClick={() => onPress(button)}
                  >
                    {button.label}
                  </CardButton>
                  <span
                    className={cn('px-1 text-xs', CAPTION_CLASS[button.effect])}
                    data-testid={`action-card-effect-${button.effect}`}
                  >
                    {localize(CAPTION_KEY[button.effect])}
                  </span>
                </div>
              );
            })}
          </CardActions>

          {state === 'failed' && failure != null && <CardFailure>{failure}</CardFailure>}

          {!composing && card.model !== '' && (
            <p className="text-text-secondary mt-3 text-xs" data-testid="action-card-footer">
              {localize('com_ui_action_card_footer', { 0: card.model })}
            </p>
          )}
        </div>
      )}
    </CardFrame>
  );
}
