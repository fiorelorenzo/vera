/**
 * TENANT-ONLY. The one enter and leave transition of the thread (LOR-1021, `docs/design/DECISIONS.md` 2026-12-01 on motion): a tool step, a
 * tool group, a card or an ask grows in, and folds away when it leaves, on the motion tokens (200 ms, the enter and exit easings).
 * The height animates through the grid-rows trick, so nothing is measured and the rows below slide down instead of jumping.
 *
 * Only what ARRIVES while an answer streams moves. Content that was there when the message mounted (a conversation opened,
 * a stream picked up again) and everything of a finished message is drawn at once, as is everything under
 * `prefers-reduced-motion`. A settled element stands out of the layout (`display: contents`), so its margins and its
 * neighbours behave exactly as they do for a message that never animated, and an element never remounts when it settles. An element
 * that mounts settled adds no wrapper at all.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { cn } from '@librechat/client';

type Arrival = {
  /** The message is streaming: what mounts now is new. */
  live: boolean;
  /** An ancestor is still growing in, so its children come with it rather than after it. */
  entering: boolean;
  /** False until the message's content has mounted once: what mounted with it is not an arrival. */
  settled: MutableRefObject<boolean>;
  /** The calls this message has already shown: a group that gathers calls already on screen is not new. */
  seen: MutableRefObject<Set<string>>;
};

const ArrivalContext = createContext<Arrival>({
  live: false,
  entering: false,
  settled: { current: true },
  seen: { current: new Set() },
});

/** Wraps one message's content: says whether it is streaming, and which of its parts were there before. */
export function ArrivalProvider({
  live,
  children,
}: {
  live: boolean;
  children: ReactNode;
}): ReactNode {
  const settled = useRef(false);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    settled.current = true;
  }, []);
  const value = useMemo(() => ({ live, entering: false, settled, seen }), [live]);
  return <ArrivalContext.Provider value={value}>{children}</ArrivalContext.Provider>;
}

/** Read once, when an element arrives: the preference decides whether it moves at all. */
const prefersReducedMotion = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

type Stage = 'hidden' | 'shown' | 'settled' | 'folding';

/** The settle and the fold are timed too: a browser that runs no transition never fires `transitionend`. */
/** The enter token of the product's motion (`motion.enterMs`, `packages/client/src/theme/utils/motion.js`) plus slack. */
const ENTER_MS = 200;
const SETTLE_MS = ENTER_MS + 20;

/** Two frames: the hidden state has to be painted once, or the browser has nothing to transition from. */
function afterPaint(run: () => void): () => void {
  let second = 0;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(run);
  });
  return () => {
    cancelAnimationFrame(first);
    cancelAnimationFrame(second);
  };
}

export function Reveal({
  open = true,
  animate,
  ids,
  onClosed,
  testId,
  children,
}: {
  /** False folds the content away, then says so (`onClosed`). */
  open?: boolean;
  /** Grow in on mount. By default only what arrives while the message streams does. */
  animate?: boolean;
  /** The calls this element stands for. One the message already showed makes it no arrival (a lone step that becomes a group
   *  with the next one does not blink); its ids are marked as shown once it mounts. */
  ids?: ReadonlyArray<string | undefined>;
  onClosed?: () => void;
  testId?: string;
  children: ReactNode;
}): ReactNode {
  const arrival = useContext(ArrivalContext);
  const [stage, setStage] = useState<Stage>(() => {
    if (!open) {
      return 'folding';
    }
    const arrives =
      animate ??
      (arrival.live &&
        !arrival.entering &&
        arrival.settled.current &&
        !ids?.some((id) => id != null && arrival.seen.current.has(id)));
    return arrives && !prefersReducedMotion() ? 'hidden' : 'settled';
  });
  /** What mounts settled and never leaves adds no element at all, so a message that never animated keeps its DOM exactly. */
  const [wrapped] = useState(() => stage !== 'settled' || onClosed != null);
  useEffect(() => {
    ids?.forEach((id) => id != null && arrival.seen.current.add(id));
    // Marked once, when the element mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const closed = useRef(onClosed);
  closed.current = onClosed;

  useEffect(() => (stage === 'hidden' ? afterPaint(() => setStage('shown')) : undefined), [stage]);

  useEffect(() => {
    if (stage !== 'shown' || !open) {
      return undefined;
    }
    const timer = window.setTimeout(() => setStage('settled'), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [stage, open]);

  useEffect(() => {
    if (open || stage === 'folding') {
      return undefined;
    }
    if (stage === 'settled') {
      /** Back into the grid at full height, so the fold has a box to start from. */
      setStage('shown');
      return undefined;
    }
    return afterPaint(() => setStage('folding'));
  }, [open, stage]);

  useEffect(() => {
    if (stage !== 'folding') {
      return undefined;
    }
    const timer = window.setTimeout(() => closed.current?.(), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [stage]);

  const nested = useMemo<Arrival>(
    () => ({ ...arrival, entering: stage !== 'settled' }),
    [arrival, stage],
  );
  if (!wrapped) {
    return <>{children}</>;
  }
  const settled = stage === 'settled';
  const shown = stage === 'shown';
  return (
    <ArrivalContext.Provider value={nested}>
      <div
        data-testid={testId}
        data-open={shown || settled ? 'true' : 'false'}
        className={cn(
          settled
            ? 'contents'
            : [
                'duration-motion-enter grid transition-[grid-template-rows,opacity] motion-reduce:transition-none',
                stage === 'folding' ? 'ease-motion-exit' : 'ease-motion-enter',
                shown ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0',
              ],
        )}
      >
        <div className={settled ? 'contents' : 'min-h-0 overflow-hidden'}>{children}</div>
      </div>
    </ArrivalContext.Provider>
  );
}
