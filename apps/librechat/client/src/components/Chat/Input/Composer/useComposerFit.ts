import { useCallback, useLayoutEffect, useState } from 'react';

/** Matches the action row's `gap-1.5`. */
const GAP = 6;

/**
 * Marks the action row with what has to give way for its controls to be whole, by what they measure:
 * the model's name leaves its logo alone (`data-compact`); if that is not enough the controls join the row
 * of the `+` and wrap (`data-wrapped`), where a waiting request takes a line of its own, first. The name
 * then stays away only if that is what keeps the rest on one line. Answers whether the row wraps.
 */
function fit(row: HTMLElement): boolean {
  const plus = row.firstElementChild as HTMLElement | null;
  const controls = row.querySelector<HTMLElement>(':scope > [data-composer-controls]');
  if (plus == null || controls == null || row.clientWidth === 0) {
    return false;
  }
  row.removeAttribute('data-compact');
  row.removeAttribute('data-wrapped');
  /* As wide as what it holds, with nothing giving way. */
  controls.style.cssText = 'flex:none;flex-wrap:nowrap;max-width:none;width:max-content';
  /* One pixel short of the row: widths are read rounded. */
  const room = row.clientWidth - plus.offsetWidth - GAP * 2 - 1;
  const full = controls.offsetWidth;
  let compact = false;
  let wrapped = false;
  if (full > room) {
    row.setAttribute('data-compact', '');
    compact = true;
    const short = controls.offsetWidth;
    if (short > room) {
      wrapped = true;
      const request =
        controls.querySelector<HTMLElement>('[data-composer-request]')?.offsetWidth ?? 0;
      const aside = request > 0 ? request + GAP : 0;
      compact = aside > 0 && full - aside > room && short - aside <= room;
    }
  }
  controls.style.cssText = '';
  row.toggleAttribute('data-compact', compact);
  row.toggleAttribute('data-wrapped', wrapped);
  return wrapped;
}

/** Keeps the composer's action row fitted as it, or what it holds, changes size. Give `ref` to the row. */
export default function useComposerFit(): {
  ref: (node: HTMLDivElement | null) => void;
  wrapped: boolean;
} {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const [wrapped, setWrapped] = useState(false);
  const ref = useCallback((node: HTMLDivElement | null) => setRow(node), []);

  useLayoutEffect(() => {
    if (row == null) {
      return;
    }
    const apply = () => setWrapped(fit(row));
    apply();
    /* A control arriving or changing its words is fitted before it is painted. */
    const mutation = new MutationObserver(apply);
    mutation.observe(row, { childList: true, characterData: true, subtree: true });
    if (typeof ResizeObserver === 'undefined') {
      return () => mutation.disconnect();
    }
    /* Fitting changes the sizes observed, so it waits for the next frame. */
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(apply);
    });
    resize.observe(row);
    /* A web font arriving widens the words without resizing the row. */
    const controls = row.querySelector(':scope > [data-composer-controls]');
    if (controls != null) {
      resize.observe(controls);
    }
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [row]);

  return { ref, wrapped };
}
