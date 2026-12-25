/**
 * TENANT-ONLY. A list of rows: what is stopped first, then what waits, each opening on its own, and under them, as quiet lines,
 * what was done. Once on screen nothing moves under the person by itself: a row keeps the place it first had, what arrives later
 * comes after it, closed, and the only row open from the start is chosen once. A row that ended, here or elsewhere, folds away with
 * the movement of a card once it has said so: one row at a time, none while anything is pressed, and not from under the keyboard,
 * which it follows to the row the keyboard moved to. One never drawn leaves at once. A folded row its source dropped is forgotten,
 * so the same id coming back is a new row.
 *
 * `grouped` draws what waits in two groups, what a person's answer unblocks and what was found for them, the limit counting in
 * each. `sheet` draws each as a short line that opens in a sheet (`RowSheet`), which goes from one to the next.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Reveal } from '../Reveal';
import type { InitiativeRow, InitiativeState } from './types';
import RowSheet from './RowSheet';
import { setSend } from './sends';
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
  /** Two groups, each with its name and count, in place of one list. */
  grouped?: boolean;
  /** A row opens in a sheet instead of in place. */
  sheet?: boolean;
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
  grouped = false,
  sheet = false,
  pinsComposer = false,
  className,
}: RowListProps) {
  const localize = useLocalize();
  const groupsId = useId();
  const root = useRef<HTMLDivElement>(null);
  /** Every row the list has had, in the order it first had them. */
  const held = useRef(new Map<string, InitiativeRow>());
  /** The rows that have been on screen: the limit hides none of them again. */
  const drawn = useRef(new Set<string>());
  /** The row open from the start, chosen the first time something waits. */
  const startsOpen = useRef<string | null | undefined>(undefined);
  /** What the person opened and closed; a row they never touched follows its default. */
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  /** The rows that have said what became of them and wait to fold, those told to, and those folded away. */
  const [due, setDue] = useState<readonly string[]>([]);
  const [closing, setClosing] = useState<readonly string[]>([]);
  const [gone, setGone] = useState<readonly string[]>([]);
  const [all, setAll] = useState(false);
  /** The row the sheet shows, and what was answered in it, said on the line behind. */
  const [shownInSheet, setShownInSheet] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  /** The sheet moved to its row by itself, after an answer. */
  const [arrived, setArrived] = useState(false);
  /** The line the keyboard goes back to when the sheet closes. */
  const lastInSheet = useRef<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  /** A finger or button is down, and whether the keyboard was the last thing used. */
  const input = useRef({ pressing: false, keyboard: false });
  /** Bumped when either changes while a row waits to fold. */
  const [moved, setMoved] = useState(0);
  const waiting = useRef(due);
  waiting.current = due;

  const live = new Set(rows.map((row) => row.id));
  const forgotten = gone.filter((id) => !live.has(id));
  if (forgotten.length > 0) {
    for (const id of forgotten) {
      held.current.delete(id);
      drawn.current.delete(id);
      setSend(id, null);
      if (startsOpen.current === id) {
        startsOpen.current = null;
      }
    }
    const kept = (ids: readonly string[]) => ids.filter((id) => !forgotten.includes(id));
    setDue(kept);
    setClosing(kept);
    setGone(kept);
    setAnswered((current) =>
      Object.fromEntries(Object.entries(current).filter(([id]) => !forgotten.includes(id))),
    );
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
    /* Nobody saw it: there is nothing to say, and nothing to count. One asked for by its notification, or in the sheet, says what
     * became of it. */
    const ended = closed ?? answered[id];
    if (ended != null && !drawn.current.has(id) && id !== focusId && id !== shownInSheet) {
      held.current.delete(id);
    }
  }

  const ordered = [...held.current.values()]
    .filter((row) => !gone.includes(row.id))
    .map((row) => (answered[row.id] != null ? { ...row, closed: answered[row.id] } : row));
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

  const found = (row: InitiativeRow) => grouped && row.kind === 'matter';
  const groups = (grouped ? [false, true] : [false]).map((isFound) => {
    const rows = asked.filter((row) => found(row) === isFound);
    const room =
      limit != null && !all
        ? limit - rows.filter((row) => drawn.current.has(row.id)).length
        : Number.POSITIVE_INFINITY;
    return { found: isFound, rows, room, shown: [] as InitiativeRow[] };
  });
  let hidden = 0;
  let stopped = false;
  /** The line for the rest speaks of questions only while every row under it is one. */
  let questions = true;
  for (const group of groups) {
    for (const row of group.rows) {
      const seen = drawn.current.has(row.id);
      if (!seen && row.id !== target && row.id !== focused && group.room <= 0) {
        hidden += 1;
        questions &&= row.kind === 'question';
        stopped ||= row.state === 'blocking';
        continue;
      }
      if (!seen) {
        group.room -= 1;
        drawn.current.add(row.id);
      }
      group.shown.push(row);
    }
  }

  /** What the sheet goes through: everything that still waits and opens here, behind the line for the rest too. */
  const through = sheet
    ? asked.filter((row) => row.opens === 'here' && (row.closed == null || row.id === shownInSheet))
    : [];
  const inSheet =
    sheet && shownInSheet != null ? ordered.find((row) => row.id === shownInSheet) : undefined;

  const openSheet = (id: string) => {
    if (window.history.state?.rowSheet !== true) {
      window.history.pushState({ ...window.history.state, rowSheet: true }, '');
    }
    lastInSheet.current = id;
    setArrived(false);
    setShownInSheet(id);
  };
  const closeSheet = () => {
    setShownInSheet(null);
    if (window.history.state?.rowSheet === true) {
      window.history.back();
    }
  };
  /** The one after `id` among those the sheet goes through, around to the first. */
  const after = (id: string) => {
    const at = through.findIndex((row) => row.id === id);
    const others = through.filter((row) => row.id !== id);
    return others[at % others.length]?.id;
  };
  /** The sheet said what became of its row: it leaves the list, and the next one takes the sheet. */
  const settledInSheet = (id: string) => {
    /* Only the person's own answer moves it on: one that ended elsewhere stays, to be read. */
    if (answered[id] == null) {
      return;
    }
    const next = after(id);
    setClosing((current) => [...current, id]);
    setGone((current) => [...current, id]);
    if (next == null) {
      closeSheet();
      return;
    }
    lastInSheet.current = next;
    setArrived(true);
    setShownInSheet(next);
  };
  const returnFocus = () => {
    /* A press that left the sheet for another place takes the focus with it. */
    if (lastInSheet.current == null) {
      return;
    }
    const lines = [...(root.current?.querySelectorAll<HTMLElement>('[data-testid="row"]') ?? [])];
    const line = lines.find((node) => node.dataset.rowId === lastInSheet.current) ?? lines[0];
    line?.querySelector<HTMLElement>('button, a')?.focus({ preventScroll: true });
  };

  /* A window grown wide has no sheet, and neither does a row that is gone: nothing stays open unseen. */
  const unseen = shownInSheet != null && inSheet == null;
  useEffect(() => {
    if (unseen) {
      closeSheet();
    }
  }, [unseen]);

  /* The back button closes the sheet: its entry is gone from the history. */
  useEffect(() => {
    if (shownInSheet == null) {
      return undefined;
    }
    const onBack = () => {
      if (window.history.state?.rowSheet !== true) {
        setShownInSheet(null);
      }
    };
    window.addEventListener('popstate', onBack);
    return () => window.removeEventListener('popstate', onBack);
  }, [shownInSheet]);

  useEffect(() => {
    if (target == null) {
      return;
    }
    setFocused(target);
    if (sheet) {
      openSheet(target);
    } else {
      setOpened((current) => ({ ...current, [target]: true }));
    }
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    root.current
      ?.querySelector(`[data-row-id="${target}"]`)
      ?.scrollIntoView?.({ block: 'nearest', behavior: calm ? 'auto' : 'smooth' });
    onFocused?.();
    // Only a new target moves the list: `onFocused` is a new function at each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  useEffect(() => {
    const wake = () => {
      if (waiting.current.length > 0) {
        setMoved((count) => count + 1);
      }
    };
    const release = () => {
      input.current.pressing = false;
      wake();
    };
    const listeners: Record<string, () => void> = {
      pointerdown: () => {
        input.current = { pressing: true, keyboard: false };
      },
      pointerup: release,
      pointercancel: release,
      keydown: () => {
        input.current.keyboard = true;
      },
      focusin: wake,
      focusout: wake,
    };
    const all = Object.entries(listeners);
    all.forEach(([type, listener]) => document.addEventListener(type, listener, true));
    return () =>
      all.forEach(([type, listener]) => document.removeEventListener(type, listener, true));
  }, []);

  /* The next row that may fold does; none behind a sheet, which takes its own away. */
  useEffect(() => {
    if (
      shownInSheet != null ||
      input.current.pressing ||
      closing.some((id) => !gone.includes(id))
    ) {
      return;
    }
    const nodes = [...(root.current?.querySelectorAll<HTMLElement>('[data-testid="row"]') ?? [])];
    for (const id of due) {
      if (closing.includes(id)) {
        continue;
      }
      const at = nodes.findIndex((node) => node.dataset.rowId === id);
      const holdsFocus = nodes[at]?.contains(document.activeElement) === true;
      if (holdsFocus && input.current.keyboard) {
        continue;
      }
      if (holdsFocus) {
        /* The focus would leave with it: the next row takes it. */
        (nodes[at + 1] ?? nodes[at - 1])
          ?.querySelector<HTMLElement>('button, a')
          ?.focus({ preventScroll: true });
      }
      setClosing((current) => [...current, id]);
      return;
    }
  }, [due, closing, gone, moved, shownInSheet]);

  const item = (row: InitiativeRow) => {
    const line = sheet && row.state !== 'done' && row.opens === 'here';
    return (
      <li key={row.id}>
        <Reveal
          animate
          open={!closing.includes(row.id)}
          onClosed={() => setGone((current) => [...current, row.id])}
          testId="row-reveal"
        >
          <Row
            /* Another drawing of the row reads what was typed on it since. */
            key={line ? 'line' : 'inline'}
            row={row}
            layout={line ? 'line' : 'inline'}
            onAnswered={(said) => setAnswered((current) => ({ ...current, [row.id]: said }))}
            open={opened[row.id] ?? (!sheet && row.id === startsOpen.current)}
            onOpenChange={(open) =>
              line ? openSheet(row.id) : setOpened((current) => ({ ...current, [row.id]: open }))
            }
            onSettled={() =>
              setDue((current) => (current.includes(row.id) ? current : [...current, row.id]))
            }
            takeFocus={!sheet && focused === row.id}
          />
        </Reveal>
      </li>
    );
  };
  const list = (
    rows: InitiativeRow[],
    named: { label?: string; labelledBy?: string },
    rest: ReactNode,
  ) => (
    <ul
      aria-label={named.label}
      aria-labelledby={named.labelledBy}
      className="border-border-light divide-border-light bg-surface-primary w-full divide-y overflow-hidden rounded-xl border"
      data-testid="row-list"
    >
      {rows.map(item)}
      {rest}
    </ul>
  );
  const more = (words: string) => (
    <button
      type="button"
      aria-expanded={false}
      onClick={() => setAll(true)}
      className="text-text-primary hover:bg-surface-hover focus-visible:ring-ring-primary w-full px-3 py-3 text-center text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
    >
      {words}
    </button>
  );
  return (
    <>
      {asked.length === 0 && idle}
      {ordered.length > 0 && (
        <div
          ref={root}
          className={cn('flex w-full flex-col gap-2 text-left', className)}
          data-initiative={pinsComposer && asked.length > 0 ? '' : undefined}
        >
          {grouped &&
            groups.map((group) => {
              if (group.shown.length === 0) {
                return null;
              }
              const heading = `${groupsId}-${group.found ? 'found' : 'waiting'}`;
              return (
                <section key={heading} className="flex flex-col gap-1.5">
                  <h2
                    id={heading}
                    className="text-text-primary flex justify-between px-1 text-sm font-semibold"
                  >
                    {localize(group.found ? 'com_ui_row_group_found' : 'com_ui_row_group_waiting')}
                    <span className="text-text-secondary font-normal">
                      {group.rows.filter((row) => row.closed == null).length}
                    </span>
                  </h2>
                  {list(group.shown, { labelledBy: heading }, null)}
                </section>
              );
            })}
          {grouped &&
            hidden > 0 &&
            more(
              localize('com_ui_row_show_all', {
                0: asked.filter((row) => row.closed == null).length,
              }),
            )}
          {!grouped &&
            asked.length > 0 &&
            list(
              groups[0].shown,
              { label },
              hidden > 0 && (
                <li>{more(localize(moreKey(questions, stopped), { count: hidden }))}</li>
              ),
            )}
          {quiet.length > 0 && <ul className="w-full">{quiet.map(item)}</ul>}
        </div>
      )}
      {inSheet != null && (
        <RowSheet
          row={inSheet}
          position={through.findIndex((row) => row.id === inSheet.id)}
          total={through.length}
          onNext={() => {
            const next = after(inSheet.id);
            if (next != null) {
              lastInSheet.current = next;
              setArrived(false);
              setShownInSheet(next);
            }
          }}
          onClose={closeSheet}
          arrived={arrived}
          onLeave={() => {
            lastInSheet.current = null;
            setShownInSheet(null);
          }}
          onSettled={() => settledInSheet(inSheet.id)}
          onAnswered={(said) => setAnswered((current) => ({ ...current, [inSheet.id]: said }))}
          onReturnFocus={returnFocus}
        />
      )}
    </>
  );
}
