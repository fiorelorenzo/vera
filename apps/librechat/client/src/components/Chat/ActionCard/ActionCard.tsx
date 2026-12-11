/**
 * TENANT-ONLY. The one card an approval is drawn in (LOR-994; docs/design/DECISIONS.md, the 2026-12-01 action card rows): a header
 * (the connector's logo, the title a model wrote, a status chip), the facts band code drew from the call's arguments, the model's
 * note (collapsible), the buttons with the effect of each written under it, and a footer naming the model. After the decision it
 * folds to one line with the outcome and the time. Presentational: the thread, the composer's pointer and the browser band all draw
 * this and nothing else.
 *
 * The card is drawn at once, before the composer model has written anything (`card.status === 'composing'`): the facts band and the
 * plain yes and no, which already work, with the small V mark where the title will be and no note or footer yet. The words arrive on
 * the same card (the title, the note, the labels) without anything moving: no skeleton, and a button keeps its place.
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
  call_tool: 'com_ui_action_card_effect_call_tool',
  open: 'com_ui_action_card_effect_open',
  dismiss: 'com_ui_action_card_effect_dismiss',
};

/** The reference sheet's colours: a yes is green, a no a red outline, the rest a neutral outline. */
const BUTTON_INTENT: Record<ActionCardEffect, CardButtonRole> = {
  approve: 'approve',
  decline: 'decline',
  reply: 'secondary',
  call_tool: 'secondary',
  open: 'secondary',
  dismiss: 'secondary',
};

const CAPTION_CLASS: Record<ActionCardEffect, string> = {
  approve: 'text-status-success',
  decline: 'text-text-destructive',
  reply: 'text-text-secondary',
  call_tool: 'text-text-secondary',
  open: 'text-text-secondary',
  dismiss: 'text-text-secondary',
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
  /** When the person answered, for the folded line. */
  decidedAt?: Date;
  /** Why the answer failed, under the buttons; the buttons stay so the same answer can be sent again. */
  failure?: string;
  /** A narrow surface (the browser band): the same card with less padding. */
  compact?: boolean;
  /** What the person chose, on a decided card: shown after the title on the folded line. */
  outcome?: string;
  /** The chip's words, when the state's own do not fit (a card a voice presented is answered, not approved); null draws no chip. */
  chipKey?: TranslationKeys | null;
  /** Fields the person may fill before pressing, drawn above the buttons. */
  fields?: ReactNode;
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
  decidedAt,
  failure,
  compact = false,
  outcome,
  chipKey,
  fields,
  onPress,
}: ActionCardProps<B>) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const titleId = useId();
  const folded = state === 'done' || state === 'declined' || state === 'expired';
  const working = state === 'working';
  const hasNote = card.note.trim() !== '';
  const composing = card.status === 'composing';
  const title = card.title !== '' ? card.title : localize('com_ui_action_card_title_fallback');
  const chipLabel = chipKey === null ? null : localize(chipKey ?? CARD_STATE_KEY[state]);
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
      enter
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
            stamp={`${chipLabel ?? ''}${time != null ? ` · ${time}` : ''}`}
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
            trailing={chipLabel != null && <CardChip state={state} label={chipLabel} />}
          />

          <CardFacts facts={facts} testId="action-card-facts" />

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

          {details != null && (
            <Disclosure
              showKey="com_ui_action_card_details_show"
              hideKey="com_ui_action_card_details_hide"
              toggleTestId="action-card-details-toggle"
              contentTestId="action-card-details"
              className="mt-2"
            >
              {details}
            </Disclosure>
          )}

          {fields}

          <CardActions labelledBy={titleId}>
            {card.buttons.map((button) => {
              const pressed = pressedId === button.id;
              return (
                <div key={button.id} className="flex min-w-0 flex-col items-start gap-1">
                  <CardButton
                    intent={BUTTON_INTENT[button.effect]}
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
                    {localize(button.captionKey ?? CAPTION_KEY[button.effect])}
                    {button.detail != null && button.detail !== '' && (
                      <span className="[overflow-wrap:anywhere]"> · {button.detail}</span>
                    )}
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
