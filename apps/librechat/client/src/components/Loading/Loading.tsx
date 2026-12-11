/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The one loading language of every surface the product owns and of the stock ones (LOR-829, superseding the skeleton half
 * of LOR-693): a page, a panel or a card that waits shows the brand's own mark, the open check, drawn along its path,
 * large and centred in the room that is loading, and nothing else (no skeleton, no spinner, no pulse). Once the wait has
 * lasted `LOADING_LATE_MS` one line of words under the mark says what it waits for. An action that is pending inside a
 * button shows the same mark, small, and no words (the button's label says it).
 *
 * Under `prefers-reduced-motion: reduce` the mark stands still, fully drawn, and the words are the same.
 */
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { MarkGlyph, InlineMark } from '../../../../packages/client/src/components/MarkGlyph';
import { cn } from '~/utils';

/**
 * The glyph lives in `packages/client` (the pending `Button` draws it too) and is imported by path, not through
 * `@librechat/client`, so a spec that replaces that package with a small stub still renders the loader.
 */
export { MarkGlyph, InlineMark };

/**
 * For a page whose content sits in a reading column (`max-w-2xl`): while the column holds nothing but the loader, the
 * column gives up its width and takes the height that is left, so the mark is centred in the page's room and not in the
 * left-hand column it will later fill.
 */
export const LOADING_FILLS_ROOM =
  'has-[>[role=status][aria-busy=true]]:flex has-[>[role=status][aria-busy=true]]:max-w-none has-[>[role=status][aria-busy=true]]:flex-1 has-[>[role=status][aria-busy=true]]:flex-col';

/** How long a wait is silent before the status line appears: a fast answer never flashes a sentence. */
export const LOADING_LATE_MS = 1000;

/**
 * One wait, however many loaders hand it on. Inside a `LoadingWaitProvider` (a page whose shell and areas each wait in
 * turn: Settings), a loader that mounts while another is still on screen, or within `LOADING_HANDOFF_MS` of the last one
 * leaving, continues that wait: the mark keeps its drawing phase and the late line is already there when the wait has
 * lasted `LOADING_LATE_MS`. Anything else, and every loader outside a provider, starts its own wait.
 */
const LOADING_HANDOFF_MS = 250;

type Wait = { start: number; mounted: number; endedAt: number };
const LoadingWaitContext = createContext<Wait | null>(null);

export function LoadingWaitProvider({ children }: { children: ReactNode }) {
  const wait = useRef<Wait>({ start: 0, mounted: 0, endedAt: -Infinity });
  return <LoadingWaitContext.Provider value={wait.current}>{children}</LoadingWaitContext.Provider>;
}

function continuesWait(wait: Wait, now: number): boolean {
  const gap = now - wait.endedAt;
  return wait.mounted > 0 || (gap >= 0 && gap < LOADING_HANDOFF_MS);
}

/**
 * What a part of the app shell (the account button, the chat lists) shows while it waits next to a page that already
 * shows the wait's one mark: a still block, no mark, no animation, no live region. It holds the part's room so nothing
 * jumps when the content arrives; the page's loader is what is announced.
 */
export function StillPlaceholder({
  className,
  testId = 'still-placeholder',
}: {
  className?: string;
  testId?: string;
}) {
  return (
    <div
      aria-hidden="true"
      data-testid={testId}
      className={cn('bg-surface-tertiary rounded-md', className)}
    />
  );
}

/**
 * A surface that waits. `label` is what it waits for ("Loading the approvals"). The mark is large and centred with room
 * around it; the line under it appears late. The block fills the room its parent gives it.
 */
export function Loading({
  label,
  className,
  testId = 'loading',
}: {
  label: string;
  className?: string;
  testId?: string;
}) {
  const wait = useContext(LoadingWaitContext);
  // Fixed for the life of the loader: an animation delay that changes under a running animation makes the mark jump.
  const [{ since, phase }] = useState(() => {
    const now = Date.now();
    const start = wait && continuesWait(wait, now) ? wait.start : now;
    return {
      since: start,
      phase: { '--mark-phase': `-${Math.max(0, now - start)}ms` } as CSSProperties,
    };
  });
  const [late, setLate] = useState(() => Date.now() - since >= LOADING_LATE_MS);
  useEffect(() => {
    if (!wait) return undefined;
    if (!continuesWait(wait, Date.now())) wait.start = since;
    wait.mounted += 1;
    return () => {
      wait.mounted -= 1;
      wait.endedAt = Date.now();
    };
  }, [wait, since]);
  useEffect(() => {
    const left = LOADING_LATE_MS - (Date.now() - since);
    if (left <= 0) {
      setLate(true);
      return undefined;
    }
    const timer = window.setTimeout(() => setLate(true), left);
    return () => window.clearTimeout(timer);
  }, [since]);
  return (
    <div
      role="status"
      aria-busy="true"
      data-testid={testId}
      style={phase}
      className={cn(
        'flex h-full min-h-[max(16rem,40vh)] w-full flex-1 flex-col items-center justify-center gap-5 self-stretch p-12',
        className,
      )}
    >
      <MarkGlyph className="text-text-primary size-14 [&_path]:[animation-delay:var(--mark-phase)]" />
      <p
        data-testid="loading-line"
        data-late={late ? 'true' : 'false'}
        className={cn(
          'text-text-secondary motion-safe:duration-motion-fast m-0 text-center text-sm motion-safe:transition-opacity motion-safe:ease-in-out',
          late ? 'opacity-100' : 'opacity-0',
        )}
      >
        {label}
      </p>
    </div>
  );
}
