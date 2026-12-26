/**
 * TENANT-ONLY. The pieces inside the action card's frame: the heading row, the state chip, the facts band, the row of
 * buttons with the loader in the pressed one, the failure line, the status line and the one line a decided card folds to. Every
 * string arrives already said in the person's language, so the package holds no wording of its own.
 */
import { ChevronDown, TriangleAlert } from 'lucide-react';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from '@librechat/client';
import type { ComponentProps, ReactNode } from 'react';
import { CARD_CHIP_CLASS, CARD_STATE_ICON } from './state';
import type { CardState } from './state';
import { CARD_DRAWS_IN } from './Motion';

/** The heading row: a mark or a logo, the title, and what sits at its end (the chip, a close button, a countdown). */
export function CardHeader({
  titleId,
  title,
  leading,
  trailing,
  busy = false,
  titleTestId,
}: {
  titleId: string;
  title: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  busy?: boolean;
  titleTestId?: string;
}): ReactNode {
  return (
    <div className="flex items-start gap-2.5">
      {leading != null && <span className="mt-0.5 shrink-0">{leading}</span>}
      <h3
        id={titleId}
        aria-busy={busy || undefined}
        className="text-text-primary min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]"
        data-testid={titleTestId}
      >
        {title}
      </h3>
      {trailing}
    </div>
  );
}

/** What became of the card, in a word and its icon. */
export function CardChip({
  state,
  label,
  testId = 'action-card-chip',
  className,
}: {
  state: CardState;
  label: string;
  testId?: string;
  className?: string;
}): ReactNode {
  const Icon = CARD_STATE_ICON[state];
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        CARD_CHIP_CLASS[state],
        className,
      )}
      data-testid={testId}
    >
      {/* Keyed on the state, so the new icon draws in when the state changes. */}
      <Icon
        key={state}
        aria-hidden="true"
        className={cn('group-data-[changed]/card:motion-safe:zoom-in-50 size-3.5', CARD_DRAWS_IN)}
      />
      {label}
    </span>
  );
}

export interface CardFact {
  key: string;
  label: string;
  value: ReactNode;
  testId?: string;
  /** A value drawn in the mono face, spaced out: a masked one. */
  masked?: boolean;
}

/** The facts band: what the action touches, drawn by code from data and never from a model's words. */
export function CardFacts({ facts, testId }: { facts: CardFact[]; testId?: string }): ReactNode {
  if (facts.length === 0) {
    return null;
  }
  return (
    <dl
      className="border-border-light bg-surface-primary mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm"
      data-testid={testId}
    >
      {facts.map((fact) => (
        <div key={fact.key} className="contents">
          <dt className="text-text-secondary">{fact.label}</dt>
          <dd
            className={cn(
              'text-text-primary min-w-0 font-medium [overflow-wrap:anywhere]',
              fact.masked === true && 'font-mono tracking-wider',
            )}
            data-testid={fact.testId}
          >
            {fact.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The row the buttons sit in, named by the card's title. */
export function CardActions({
  labelledBy,
  className,
  children,
}: {
  labelledBy: string;
  className?: string;
  children: ReactNode;
}): ReactNode {
  return (
    <div
      className={cn('mt-3 flex flex-wrap items-start gap-x-3 gap-y-2', className)}
      role="group"
      aria-labelledby={labelledBy}
    >
      {children}
    </div>
  );
}

/** What a button is for: a yes, a no, the one the card hopes for, or any other. */
export type CardButtonRole = 'primary' | 'secondary' | 'destructive';

const BUTTON_VARIANT: Record<CardButtonRole, ComponentProps<typeof Button>['variant']> = {
  primary: 'default',
  secondary: 'outline',
  destructive: 'destructive-soft',
};

/**
 * A card's button, at least 44 px tall. The small V draws inside it while its answer is in flight (`loading`), and every other
 * button of the card is `disabled` meanwhile, so a second tap sends nothing.
 */
export function CardButton({
  intent = 'secondary',
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'variant'> & { intent?: CardButtonRole }): ReactNode {
  return (
    <Button
      type="button"
      variant={BUTTON_VARIANT[intent]}
      className={cn('min-h-11', className)}
      {...props}
    />
  );
}

/** Why the answer did not go, under the buttons. The buttons stay, so the same answer can be sent again. */
export function CardFailure({
  children,
  testId,
}: {
  children: ReactNode;
  testId?: string;
}): ReactNode {
  return (
    <p
      role="alert"
      className="text-status-error mt-2 flex items-start gap-1.5 text-sm"
      data-testid={testId ?? 'action-card-failure'}
    >
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/** What became of the question, once it did, in words. */
export function CardStatus({
  children,
  testId,
}: {
  children: ReactNode;
  testId?: string;
}): ReactNode {
  return (
    <p
      className="text-text-secondary mt-2 text-sm [overflow-wrap:anywhere]"
      role="status"
      data-testid={testId}
    >
      {children}
    </p>
  );
}

/**
 * The one line a decided card folds to: the outcome, its icon and the time. With `children` the line opens to what the card held;
 * they are drawn only once asked for.
 */
export function CardFolded({
  title,
  state,
  outcome,
  stamp,
  children,
}: {
  title: string;
  state: CardState;
  outcome?: string;
  /** The chip's words and the time, as one short string. */
  stamp: string;
  children?: ReactNode;
}): ReactNode {
  const Icon = CARD_STATE_ICON[state];
  const line = (
    <>
      <Icon
        key={state}
        aria-hidden="true"
        className={cn(
          'group-data-[changed]/card:motion-safe:zoom-in-50 size-4 shrink-0',
          CARD_DRAWS_IN,
          state === 'done' && 'text-status-success',
          state === 'failed' && 'text-status-error',
          state !== 'done' && state !== 'failed' && 'text-text-secondary',
        )}
      />
      <span
        className={cn(
          'text-text-primary min-w-0 flex-1 text-sm font-medium',
          /* A call that failed is named whole: its stamp takes the room a short line would need. */
          state === 'failed' ? '[overflow-wrap:anywhere]' : 'truncate',
        )}
      >
        {title}
        {outcome != null && outcome !== '' && (
          <span className="text-text-secondary font-normal" data-testid="action-card-outcome">
            {' · '}
            {outcome}
          </span>
        )}
      </span>
      <span className="text-text-secondary shrink-0 text-xs">{stamp}</span>
    </>
  );
  if (children == null) {
    return (
      <div
        className={cn('flex min-w-0 items-center gap-2 text-sm', CARD_DRAWS_IN)}
        data-testid="action-card-folded"
      >
        {line}
      </div>
    );
  }
  return (
    <div className={cn(CARD_DRAWS_IN)}>
      <Collapsible>
        <CollapsibleTrigger
          appearance="disclosure"
          className="group/line flex w-full min-w-0 items-center text-left"
          data-testid="action-card-folded"
        >
          {line}
          <ChevronDown
            aria-hidden="true"
            className="text-text-secondary duration-motion-enter size-4 shrink-0 -rotate-90 transition-transform group-data-[state=open]/line:rotate-0 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
        <CollapsibleContent motion="height" className="overflow-hidden">
          <div className="pt-3">{children}</div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
