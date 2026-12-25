/**
 * TENANT-ONLY. A list of rows: what is stopped first, then what waits, then what was done, each opening on its own. A row that
 * ended folds away with the movement of a card and is not drawn again.
 */
import { useEffect, useRef, useState } from 'react';
import { Reveal } from '../Reveal';
import type { InitiativeRow, InitiativeState } from './types';
import Row from './Row';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const ORDER: Record<InitiativeState, number> = { blocking: 0, waiting: 1, done: 2 };

export interface RowListProps {
  rows: InitiativeRow[];
  /** Read out for the list. */
  label: string;
  /** The row a notification asked for: opened, brought into view and focused once. */
  focusId?: string | null;
  onFocused?: () => void;
  /** Rows shown before the rest becomes one line; rows that only report are never counted. */
  limit?: number;
  /** Whether the first row that stops something starts open. */
  openBlocking?: boolean;
  className?: string;
}

export default function RowList({
  rows,
  label,
  focusId = null,
  onFocused,
  limit,
  openBlocking = false,
  className,
}: RowListProps) {
  const localize = useLocalize();
  const root = useRef<HTMLUListElement>(null);
  /** What the person opened and closed; a row they never touched follows its default. */
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [closing, setClosing] = useState<readonly string[]>([]);
  const [gone, setGone] = useState<readonly string[]>([]);
  const [all, setAll] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);

  const ordered = rows
    .filter((row) => !gone.includes(row.id))
    .sort((a, b) => ORDER[a.state] - ORDER[b.state]);
  const target = focusId != null && ordered.some((row) => row.id === focusId) ? focusId : null;
  const first = ordered[0];
  const startsOpen = openBlocking && first?.state === 'blocking' ? first.id : null;

  const asked = ordered.filter((row) => row.state !== 'done');
  const hidden =
    limit == null || all
      ? []
      : asked.slice(limit).filter((row) => row.id !== target && row.id !== focused);
  const shown = ordered.filter((row) => !hidden.includes(row));

  useEffect(() => {
    if (target == null) {
      return;
    }
    setFocused(target);
    setOpened((current) => ({ ...current, [target]: true }));
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    root.current
      ?.querySelector(`[data-row-id="${target}"]`)
      ?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    onFocused?.();
    // Only a new target moves the list: `onFocused` is a new function at each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  if (ordered.length === 0) {
    return null;
  }
  return (
    <ul
      ref={root}
      aria-label={label}
      className={cn(
        'border-border-light divide-border-light bg-surface-primary w-full divide-y overflow-hidden rounded-xl border text-left',
        className,
      )}
      data-testid="row-list"
    >
      {shown.map((row) => (
        <li key={row.id}>
          <Reveal
            animate
            open={!closing.includes(row.id)}
            onClosed={() => setGone((current) => [...current, row.id])}
            testId="row-reveal"
          >
            <Row
              row={row}
              open={opened[row.id] ?? row.id === startsOpen}
              onOpenChange={(open) => setOpened((current) => ({ ...current, [row.id]: open }))}
              onSettled={() => setClosing((current) => [...current, row.id])}
              takeFocus={focused === row.id}
            />
          </Reveal>
        </li>
      ))}
      {hidden.length > 0 && (
        <li>
          <button
            type="button"
            aria-expanded={false}
            onClick={() => setAll(true)}
            className="text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary w-full px-3 py-3 text-center text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          >
            {localize('com_ui_row_more', { count: hidden.length })}
          </button>
        </li>
      )}
    </ul>
  );
}
