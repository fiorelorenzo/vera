import { Children, type ReactNode } from 'react';
import { cn } from '~/utils';

/**
 * The gridded table the merged Models area draws five times: accounts and keys, models, internal services, coding agents and spend share one
 * shape, so what is learned on one is true on the others. From 768px a row is a grid of columns under a header with a strong rule; under
 * it a row is a card of the same cells, each with its column's name above it, never a sideways scroll. Plain `div`s with the table roles:
 * a `table` element cannot change shape like this without losing its semantics.
 */

/**
 * The column templates, one per table: a name (two lines), what it is, who has it, and the actions. Every row is a grid of its own, so
 * the actions track has a fixed width: an `auto` track sized itself to each row's buttons (one in a model on, two in a model off), and
 * the columns beside it then started at a different x in each row.
 */
export const COLUMNS = {
  accounts: 'md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.4fr)_minmax(0,1.8fr)_12rem]',
  /** The models of one provider (an account's Manage panel): the model, its state, what it is the default of, and the actions. */
  models: 'md:grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_minmax(0,1.3fr)_11rem]',
  agents: 'md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.5fr)_minmax(0,1.3fr)_12rem]',
  /** Every job that calls a model: the job, the model it is on, who pays, and the actions. */
  jobs: 'md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_minmax(0,1.2fr)_11rem]',
  /**
   * Connectors and the linked accounts above them share it, so their columns start at the same x. In the three tables below, the floors and
   * the gaps together stay within the 632px a table has in Settings on a 1024px window: more, and the actions are drawn outside the table.
   */
  connectors:
    'md:grid-cols-[minmax(9rem,2fr)_minmax(7.5rem,1fr)_minmax(3rem,0.5fr)_minmax(4rem,0.9fr)_minmax(9.25rem,1.2fr)]',
  /** An administrator's browsers: the browser, its owner, the voices that use it, the sites it is signed in to, its state and two actions, one above the other. */
  browsers:
    'md:grid-cols-[minmax(5rem,1fr)_minmax(6rem,1.2fr)_minmax(3.5rem,0.7fr)_minmax(6.5rem,1.3fr)_minmax(5.5rem,1fr)_minmax(6rem,1fr)]',
  /** A person's own browsers: the same without the owner. */
  browsersOwn:
    'md:grid-cols-[minmax(6rem,1.2fr)_minmax(4rem,0.9fr)_minmax(7rem,1.6fr)_minmax(6rem,1fr)_minmax(9.25rem,1.2fr)]',
  /** A repository: its name, its state and last fetch, who is offered it, the app on it, what the signed-in person can do, and Remove. */
  repos:
    'md:grid-cols-[minmax(0,1.5fr)_minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_7rem]',
  /** The administrator's repositories: the same with the owner after the name. */
  reposAll:
    'md:grid-cols-[minmax(0,1.4fr)_minmax(10rem,1.1fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_minmax(0,1.2fr)_7rem]',
  /** Where the GitHub app is installed: the account, its kind, all or selected repositories, and Manage. */
  installs: 'md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.2fr)_10rem]',
  /** The connectors people added for themselves, as an administrator sees them: the name and the owner. */
  owned: 'md:grid-cols-[minmax(0,1.4fr)_minmax(11rem,2fr)]',
  /** Everyone's linked WhatsApp and Telegram accounts, as an administrator sees them: the service, its owner and its state. */
  linkedAll: 'md:grid-cols-[minmax(0,1.2fr)_minmax(10rem,1.4fr)_minmax(8rem,1.2fr)]',
  /** A machine: its name, its state, the agents found on it, what it receives, and Details. */
  machines: 'md:grid-cols-[minmax(0,1.3fr)_minmax(0,1.1fr)_minmax(0,1.3fr)_minmax(0,1fr)_12rem]',
  /** Everyone's machines, as an administrator sees them: the machine, its owner, its state and last sync, its agents, what it receives and its client. */
  machinesAll:
    'md:grid-cols-[minmax(0,1.2fr)_minmax(10rem,1fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_7rem]',
  /** The Access views: a key with what it is, who used it, its last use, its leases of the last month and whether it asks first. */
  accessKeys:
    'md:grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(8rem,1.1fr)]',
  /** The same by person: the person, the keys they used, their last use and their leases of the last month. */
  accessPeople: 'md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.6fr)_minmax(0,1fr)_minmax(8rem,0.9fr)]',
  /** The standing approvals: the key and who gave it, what it is for, when it ends, how often it was used, and Withdraw. */
  leaseApprovals:
    'md:grid-cols-[minmax(0,1.4fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,0.8fr)_8rem]',
  /** A person's own access: the key, where it was used from, when, how often, and how it ended. */
  accessMine:
    'md:grid-cols-[minmax(0,1.5fr)_minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.6fr)_minmax(8rem,1.1fr)]',
  /** Scheduled chats: the name, the voice, the cadence, the next run, the last outcome, and the switch with the row's menu. */
  schedules:
    'md:grid-cols-[minmax(0,1.5fr)_minmax(0,0.9fr)_minmax(0,1.1fr)_minmax(0,1.3fr)_minmax(0,1.2fr)_8rem]',
  /** The Skill page: the skill and what it says, where it comes from, where it arrives, when it changed, how much it is used, and its actions. */
  skills:
    'md:grid-cols-[minmax(0,1.7fr)_minmax(0,0.9fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,0.7fr)_9rem]',
  /** The same list with a skill open beside it: the name with its origin under it, where it arrives, and the actions (the rest is in the panel). */
  skillsCompact: 'md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_9rem]',
  /** The Prompt page: the prompt and its first line, its category, its command, when it changed, and its actions. */
  prompts: 'md:grid-cols-[minmax(0,2fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,0.8fr)_9rem]',
  /** The skill sources of every person: the source, its owner, its state and last refresh, and the skills it put in the library. */
  sources: 'md:grid-cols-[minmax(0,1.6fr)_minmax(8.5rem,1fr)_minmax(0,1.2fr)_6rem]',
} as const;

export type Columns = keyof typeof COLUMNS;

export type Header = {
  id: string;
  label: string;
  /** Columns it covers, for a cell that spans several. */
  span?: 2;
};

export function Grid({
  label,
  columns,
  headers,
  children,
  testId,
}: {
  /** The table's name for a screen reader. */
  label: string;
  columns: Columns;
  /** One per column, in order; the last (actions) may be a visually hidden name. */
  headers: Header[];
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role="table"
      aria-label={label}
      data-testid={testId}
      className="border-border-light rounded-lg border"
    >
      <div
        role="row"
        className={cn(
          'border-border-xheavy hidden gap-x-4 border-b-2 px-4 py-2 md:grid',
          COLUMNS[columns],
        )}
      >
        {headers.map((header, index) => (
          <div
            key={header.id}
            role="columnheader"
            className={cn(
              'text-text-secondary text-xs font-semibold',
              /** The actions column's buttons sit at its right edge, so its name does too. */
              index === headers.length - 1 && 'text-right',
              header.span === 2 && 'col-span-2',
            )}
          >
            {header.label}
          </div>
        ))}
      </div>
      <div role="rowgroup" className="divide-border-light divide-y">
        {children}
      </div>
    </div>
  );
}

/** One row: its cells, and, when it is open, a panel under them that spans the row. */
export function GridRow({
  columns,
  testId,
  children,
  panel,
  panelId,
  className,
  state,
}: {
  columns: Columns;
  testId?: string;
  children: ReactNode;
  panel?: ReactNode;
  panelId?: string;
  className?: string;
  /** The row's state as a word for a test or a style hook (`data-state`). */
  state?: string;
}) {
  return (
    <div
      role="row"
      data-testid={testId}
      data-state={state}
      className={cn(
        'grid grid-cols-1 gap-x-4 gap-y-2 px-4 py-3 md:items-start',
        COLUMNS[columns],
        className,
      )}
    >
      {children}
      {panel ? (
        <div
          id={panelId}
          role="cell"
          className="border-border-light mt-1 border-t pt-3 md:col-span-full"
        >
          {panel}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The one rule for an actions cell, the same in every table of Settings. The cell has the row's own padding, like every other cell,
 * so a button has the row's 12px above it and below it and never touches the rule between two rows (lifting the group onto the first
 * text line put the first button against the row's top border). From 768px its buttons are one group at the track's right edge, under the
 * header that is right-aligned too, a gap of 0.5rem between them, every one at least 44px tall. Two or fewer controls sit in one row; a
 * `stack` is one column of equal-width buttons that fills the track (up to 14rem), so a button has the same width and the same right edge
 * in every row; a `note` (why a button is off) sits under the group at the same right edge. Under 768px the row is a card and the group is a
 * left-aligned row that wraps with the same gap.
 */
const ACTION_CELL = 'md:flex md:flex-col md:items-end md:gap-1.5';
const ACTION_GROUP = 'flex flex-wrap items-center gap-2 [&>*]:min-h-11 [&>*]:justify-center';
const ACTION_ROW = 'md:max-w-full md:justify-end';
const ACTION_STACK = 'md:grid md:w-full md:max-w-56 md:justify-items-stretch';

export type ActionsLayout = 'row' | 'stack';

/** One cell. On a phone its column's name is written above it; from 768px the header carries it. */
export function Cell({
  label,
  children,
  className,
  actions,
  layout,
  note,
}: {
  label?: string;
  children: ReactNode;
  className?: string;
  /** The actions cell: its buttons are the children, laid out by the rule above. */
  actions?: boolean;
  /** An actions cell's layout; default: a row for two controls or fewer, a stack for more. */
  layout?: ActionsLayout;
  /** An actions cell's explanation, under its buttons (the element that carries the id a disabled button is described by). */
  note?: ReactNode;
}) {
  const heading = label ? (
    <span className="text-text-secondary mb-0.5 block text-xs font-semibold md:hidden">
      {label}
    </span>
  ) : null;
  if (!actions) {
    return (
      <div role="cell" className={cn('min-w-0', className)}>
        {heading}
        {children}
      </div>
    );
  }
  const controls = Children.toArray(children).length;
  const stacked = (layout ?? (controls > 2 ? 'stack' : 'row')) === 'stack';
  return (
    <div role="cell" className={cn('min-w-0', ACTION_CELL, className)}>
      {heading}
      {controls > 0 ? (
        <div
          data-layout={stacked ? 'stack' : 'row'}
          className={cn(ACTION_GROUP, stacked ? ACTION_STACK : ACTION_ROW)}
        >
          {children}
        </div>
      ) : null}
      {note}
    </div>
  );
}
