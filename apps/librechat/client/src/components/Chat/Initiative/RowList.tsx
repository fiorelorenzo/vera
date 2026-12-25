/**
 * TENANT-ONLY. A list of rows: what is stopped first, then what waits, each opening on its own, and under them, as quiet lines,
 * what was done. Once on screen nothing moves under the person by itself: a row keeps the place it first had, what arrives later
 * comes after it, closed, and the only row open from the start is chosen once. A row that ended, here or elsewhere, folds away with
 * the movement of a card only when the person has left the list; one never drawn leaves at once. A folded row its source dropped is
 * forgotten, so the same id coming back is a new row.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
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
  /** Whether the row that stops something, when the list first has rows, starts open. */
  openBlocking?: boolean;
  /** What is drawn in its place, or above its quiet lines, while nothing waits. */
  idle?: ReactNode;
  /** The composer stays on screen under it while something waits (`ChatView`, on `data-initiative`). */
  pinsComposer?: boolean;
  className?: string;
}

function moreKey(questions: boolean, stopped: boolean) {
  if (questions) {
    return stopped ? 'com_ui_row_more_stopped' : 'com_ui_row_more';
  }
  return stopped ? 'com_ui_row_more_items_stopped' : 'com_ui_row_more_items';
}

export default function RowList({
  rows,
  label,
  focusId = null,
  onFocused,
  limit,
  openBlocking = false,
  idle = null,
  pinsComposer = false,
  className,
}: RowListProps) {
  const localize = useLocalize();
  const root = useRef<HTMLDivElement>(null);
  /** Every row the list has had, in the order it first had them. */
  const held = useRef(new Map<string, InitiativeRow>());
  /** The rows that have been on screen: the limit hides none of them again. */
  const drawn = useRef(new Set<string>());
  /** The row open from the start, chosen the first time something waits. */
  const startsOpen = useRef<string | null | undefined>(undefined);
  /** What the person opened and closed; a row they never touched follows its default. */
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [closing, setClosing] = useState<readonly string[]>([]);
  const [gone, setGone] = useState<readonly string[]>([]);
  const [all, setAll] = useState(false);
  const [focused, setFocused] = useState<string | null>(null);
  /** Whether the pointer or the keyboard is on the list: no row folds under the person meanwhile. */
  const [pointerIn, setPointerIn] = useState(false);
  const [focusIn, setFocusIn] = useState(false);

  const live = new Set(rows.map((row) => row.id));
  const forgotten = closing.filter((id) => !live.has(id));
  if (forgotten.length > 0) {
    for (const id of forgotten) {
      held.current.delete(id);
      drawn.current.delete(id);
      if (startsOpen.current === id) {
        startsOpen.current = null;
      }
    }
    const kept = (ids: readonly string[]) => ids.filter((id) => !forgotten.includes(id));
    setClosing(kept);
    setGone(kept);
    setOpened((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => !forgotten.includes(id))),
    );
    if (focused != null && forgotten.includes(focused)) {
      setFocused(null);
    }
  }

  /* A row already there keeps its place (`Map.set`); the ones that arrive together are ordered among themselves. */
  for (const row of [...rows].sort((a, b) => ORDER[a.state] - ORDER[b.state])) {
    held.current.set(row.id, row);
  }
  for (const [id, row] of held.current) {
    let closed = row.closed;
    if (!live.has(id)) {
      if (row.state === 'done') {
        held.current.delete(id);
        continue;
      }
      if (closed == null) {
        /* Its source let it go: it says so where it is, and leaves when the person has. */
        closed = localize('com_ui_row_gone');
        held.current.set(id, { ...row, closed });
      }
    }
    /* Nobody saw it: there is nothing to say, and nothing to count. One asked for by its notification says what became of it. */
    if (closed != null && !drawn.current.has(id) && id !== focusId) {
      held.current.delete(id);
    }
  }

  const ordered = [...held.current.values()].filter((row) => !gone.includes(row.id));
  const asked = ordered.filter((row) => row.state !== 'done');
  const quiet = ordered.filter((row) => row.state === 'done');
  if (startsOpen.current === undefined && asked.length > 0) {
    /** The first thing stops something, or it is the main matter: it starts open, its work in view. */
    startsOpen.current =
      openBlocking && (asked[0].state === 'blocking' || asked[0].kind === 'matter')
        ? asked[0].id
        : null;
  }
  const target = focusId != null && ordered.some((row) => row.id === focusId) ? focusId : null;

  let room = Number.POSITIVE_INFINITY;
  if (limit != null && !all) {
    room = limit - asked.filter((row) => drawn.current.has(row.id)).length;
  }
  const shown: InitiativeRow[] = [];
  let hidden = 0;
  let stopped = false;
  /** The line for the rest speaks of questions only while every row under it is one. */
  let questions = true;
  for (const row of asked) {
    if (!drawn.current.has(row.id) && row.id !== target && row.id !== focused && room <= 0) {
      hidden += 1;
      questions &&= row.kind === 'question';
      stopped ||= row.state === 'blocking';
      continue;
    }
    if (!drawn.current.has(row.id)) {
      room -= 1;
      drawn.current.add(row.id);
    }
    shown.push(row);
  }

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

  /* A touch ends where it started, so it has left only once something else is touched. */
  useEffect(() => {
    if (!pointerIn) {
      return undefined;
    }
    const elsewhere = (event: Event) => {
      if (!(event.target instanceof Node && root.current?.contains(event.target))) {
        setPointerIn(false);
      }
    };
    document.addEventListener('pointerdown', elsewhere);
    return () => document.removeEventListener('pointerdown', elsewhere);
  }, [pointerIn]);

  /* What held the keyboard may have left the page without saying so (the line for the rest, once opened). */
  useEffect(() => {
    if (focusIn && root.current?.contains(document.activeElement) !== true) {
      setFocusIn(false);
    }
  }, [focusIn, rows, all]);

  if (ordered.length === 0) {
    return <>{idle}</>;
  }
  const item = (row: InitiativeRow) => (
    <li key={row.id}>
      <Reveal
        animate
        open={!closing.includes(row.id)}
        onClosed={() => setGone((current) => [...current, row.id])}
        testId="row-reveal"
      >
        <Row
          row={row}
          open={opened[row.id] ?? row.id === startsOpen.current}
          onOpenChange={(open) => setOpened((current) => ({ ...current, [row.id]: open }))}
          onSettled={() => setClosing((current) => [...current, row.id])}
          attended={pointerIn || focusIn}
          takeFocus={focused === row.id}
        />
      </Reveal>
    </li>
  );
  return (
    <>
      {asked.length === 0 && idle}
      <div
        ref={root}
        className={cn('flex w-full flex-col gap-2 text-left', className)}
        data-initiative={pinsComposer && asked.length > 0 ? '' : undefined}
        onPointerEnter={() => setPointerIn(true)}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'touch') {
            setPointerIn(false);
          }
        }}
        onFocus={() => setFocusIn(true)}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node && event.currentTarget.contains(next))) {
            setFocusIn(false);
          }
        }}
      >
        {asked.length > 0 && (
          <ul
            aria-label={label}
            className="border-border-light divide-border-light bg-surface-primary w-full divide-y overflow-hidden rounded-xl border"
            data-testid="row-list"
          >
            {shown.map(item)}
            {hidden > 0 && (
              <li>
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={() => setAll(true)}
                  className="text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary w-full px-3 py-3 text-center text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                >
                  {localize(moreKey(questions, stopped), { count: hidden })}
                </button>
              </li>
            )}
          </ul>
        )}
        {quiet.length > 0 && <ul className="w-full">{quiet.map(item)}</ul>}
      </div>
    </>
  );
}
