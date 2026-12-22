/**
 * TENANT-ONLY. The one frame every ask is drawn in: a flat surface with a hairline whose colour says the state and
 * nothing else, the same padding and radius, and an optional 200 ms arrival (a fade and an 8 px rise, none of it under reduced motion).
 * A card that arrives inside a `Reveal` (the thread, the ask stack) leaves the arrival to it. Presentational: what the card asks and
 * what its buttons do stay with the caller.
 */
import { forwardRef } from 'react';
import type { ForwardRefExoticComponent, HTMLAttributes, ReactNode, RefAttributes } from 'react';
import { cn } from '@librechat/client';
import { CARD_TONE } from './state';
import type { CardState, CardTone } from './state';

const TONE_CLASS: Record<CardTone, string> = {
  waiting: 'border-status-warning-border bg-status-warning-subtle',
  done: 'border-status-success-border bg-status-success-subtle',
  closed: 'border-border-medium bg-surface-secondary',
  plain: 'border-border-light bg-surface-primary',
  failed: 'border-status-error-border bg-status-error-subtle',
};

export interface CardFrameProps extends Omit<HTMLAttributes<HTMLElement>, 'children'> {
  state: CardState;
  /** The id of the heading that names the card. */
  labelledBy: string;
  testId: string;
  /** The ask this card answers: a deep link scrolls to it (`data-ask-id`). */
  askId?: string;
  /** The approval card of a pending action (`data-action-card-id`): the composer's pointer scrolls to it. */
  cardId?: string;
  /** The hairline's colour when it is not the state's own: a card that asks nothing of the person who reads it (a reader of a shared page). */
  tone?: CardTone;
  /** No wrapper, no margins: the card is placed by its own classes (a floating sheet). */
  bare?: boolean;
  /** Ringed while a deep link brought the person here. */
  highlighted?: boolean;
  /** A narrow surface (the browser band): the same card with a side inset and less air around it. */
  compact?: boolean;
  /** Arrives with a fade and a rise of its own: for a card no `Reveal` brings in. */
  enter?: boolean;
  children: ReactNode;
}

const CardFrame: ForwardRefExoticComponent<CardFrameProps & RefAttributes<HTMLElement>> =
  forwardRef<HTMLElement, CardFrameProps>(function CardFrame(
    {
      state,
      labelledBy,
      testId,
      askId,
      cardId,
      highlighted = false,
      compact = false,
      enter = false,
      bare = false,
      tone: toneOverride,
      className,
      children,
      ...rest
    },
    ref,
  ) {
    const tone = toneOverride ?? CARD_TONE[state];
    const section = (
      <section
        {...rest}
        ref={ref}
        aria-labelledby={labelledBy}
        data-testid={testId}
        data-ask-id={askId}
        data-state={bare ? state : undefined}
        data-tone={tone}
        className={cn(
          'duration-motion-fast rounded-lg border p-3.5 transition-colors motion-reduce:transition-none',
          TONE_CLASS[tone],
          highlighted && 'ring-border-heavy ring-1',
          className,
        )}
      >
        {children}
      </section>
    );
    if (bare) {
      return section;
    }
    return (
      <div
        className={cn(
          enter &&
            'motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 motion-safe:duration-motion-enter',
          compact ? 'mx-3.5 mb-3' : 'my-2',
        )}
        data-action-card-id={cardId}
        data-state={state}
      >
        {section}
      </div>
    );
  });

export default CardFrame;
