import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { disabledWithinFillClasses } from '@librechat/client';
import { cn } from '~/utils';

/**
 * The ways to pick one of a few in the Settings area, none of them a drop-down: a value from a known set is always
 * visible, one click, and named in the person's words. Each is a native radio group underneath, so arrow keys move the choice, a
 * screen reader hears "n of m", and a disabled group stays readable. Flat, one hairline, 8px radius, 44px tall controls.
 */

/**
 * Whether the options, each on one line, fit the room the group has (the width of what holds it). A pure
 * measurement of the labels' own text, so it holds on a phone and at any language: Italian "Tutte / Voci / Agenti" fits at 390px,
 * a long label does not and the group stacks instead of clipping or wrapping a word inside a segment.
 */
function useFitsOnOneRow() {
  const group = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const el = group.current;
    const room = el?.parentElement;
    if (!el || !room) {
      return;
    }
    const measure = () => {
      const texts = Array.from(el.querySelectorAll<HTMLElement>('[data-segment-text]'));
      const available = room.clientWidth;
      if (texts.length === 0 || available === 0) {
        return;
      }
      const style = getComputedStyle(texts[0].parentElement as HTMLElement);
      const pad = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      // Each segment is as wide as its own text plus its padding (the spare room is shared out), a hairline between each pair
      // and one around the group.
      const needed =
        texts.reduce((sum, t) => sum + t.scrollWidth + pad, 0) + (texts.length - 1) + 2;
      setFits(needed <= available);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(room);
    return () => observer.disconnect();
  });
  return { group, fits };
}

const FOCUS =
  'peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:-outline-offset-2 peer-focus-visible:outline-text-primary';

export type SegmentOption = { value: string; label: string; disabled?: boolean };

/** Two to four short choices as one joined control. The chosen segment is the tertiary surface and semibold; the rest are quiet. */
export function Segmented({
  label,
  labelledBy,
  options,
  value,
  onChange,
  disabled,
  className,
  compact,
}: {
  /** What the group chooses, for the screen reader (a visible label sits beside it in the form). */
  label: string;
  /** The id of a visible label elsewhere on the page, used instead of `label` when there is one. */
  labelledBy?: string;
  options: SegmentOption[];
  value: string | undefined;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  /** Tighter padding for a narrow column (a sidebar), where four short labels still have to share the row. */
  compact?: boolean;
}) {
  const name = useId();
  const { group, fits } = useFitsOnOneRow();
  return (
    <div
      ref={group}
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className={cn(
        'border-border-medium flex w-fit max-w-full overflow-hidden rounded-lg border',
        fits ? 'flex-row sm:inline-flex' : 'flex-col',
        className,
      )}
    >
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'border-border-medium relative flex flex-auto cursor-pointer',
            fits ? 'border-l first:border-l-0' : 'border-t first:border-t-0',
            (disabled || option.disabled) && 'cursor-not-allowed opacity-60',
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled || option.disabled}
            className="peer sr-only"
            onChange={() => onChange(option.value)}
          />
          <span
            className={cn(
              'text-text-secondary flex min-h-11 flex-1 items-center justify-center py-2 text-center text-sm font-medium',
              compact ? 'px-2' : 'px-3 sm:px-4',
              'hover:bg-surface-hover peer-checked:bg-surface-tertiary peer-checked:text-text-primary peer-checked:hover:bg-surface-tertiary peer-checked:font-semibold',
              'motion-safe:transition-colors motion-safe:duration-150',
              FOCUS,
            )}
          >
            <span data-segment-text className="inline-block max-w-full truncate">
              {option.label}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}

export type ChoiceOption = {
  value: string;
  label: string;
  /** A line under the label, from the tablet width up. */
  hint?: string;
  /** What the choice looks like: a picture, a swatch. Plain words when there is none. */
  preview?: ReactNode;
  /** The preview says it (a colour swatch): the name stays for the screen reader and as a tooltip. */
  hideLabel?: boolean;
};

/**
 * How a list is laid out: a few `cards`, short `chips`, a `strip` of chips that is one line scrolling sideways on a phone, or a
 * scrolling grid of `tiles` for many pictures.
 */
const LAYOUTS = {
  cards: 'grid grid-cols-3 gap-2',
  chips: 'flex flex-wrap gap-2',
  strip: 'flex gap-2 overflow-x-auto p-px sm:flex-wrap [&>*]:shrink-0',
  swatches: 'grid grid-cols-5 gap-1 @md:grid-cols-9',
  tiles: 'grid max-h-96 grid-cols-3 gap-2 overflow-y-auto p-px @md:grid-cols-4 @xl:grid-cols-6',
} as const;

const PILL = {
  box: 'border-border-light flex w-full rounded-lg border bg-transparent text-sm hover:bg-surface-hover peer-checked:border-text-primary peer-checked:bg-surface-tertiary motion-safe:transition-colors motion-safe:duration-150',
  chips: 'min-h-11 items-center gap-2 px-3 py-1.5',
  strip: 'min-h-11 items-center gap-2 px-3 py-1.5',
  swatches: 'min-h-11 items-center justify-center text-center',
  cards: 'min-h-11 flex-col items-center gap-2 px-2 py-3 text-center',
  tiles: 'min-h-11 flex-col items-center gap-2 px-2 py-3 text-center',
} as const;

/**
 * A few choices that are better seen than named, each with a preview of what it gives. `cards` stack the preview over the words;
 * `chips` put a small preview beside them, for a longer list; `swatches` are nine colours on one row where the container is wide
 * enough; `tiles` are cards in a scrolling grid (the faces).
 */
export function ChoiceList({
  label,
  labelledBy,
  options,
  value,
  onChange,
  disabled,
  variant = 'cards',
}: {
  label: string;
  /** The id of a visible label elsewhere on the page, used instead of `label` when there is one. */
  labelledBy?: string;
  options: ChoiceOption[];
  value: string | undefined;
  onChange: (value: string) => void;
  disabled?: boolean;
  variant?: keyof typeof LAYOUTS;
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className={LAYOUTS[variant]}
    >
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'relative flex rounded-lg',
            disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
            disabledWithinFillClasses,
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            disabled={disabled}
            className="peer sr-only"
            onChange={() => onChange(option.value)}
          />
          <span
            title={option.hideLabel ? option.label : undefined}
            className={cn(PILL.box, FOCUS, PILL[variant])}
          >
            {option.preview}
            <span className={cn('min-w-0', option.hideLabel && 'sr-only')}>
              <span className="block font-medium break-words">{option.label}</span>
              {option.hint ? (
                <span className="text-text-secondary hidden text-xs sm:block">{option.hint}</span>
              ) : null}
            </span>
          </span>
        </label>
      ))}
    </div>
  );
}

/** One switch that reads as a chip, beside a group of them: a native checkbox. */
export function ToggleChip({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label
      className={cn(
        'relative flex rounded-lg',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        disabledWithinFillClasses,
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        className="peer sr-only"
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className={cn(PILL.box, PILL.chips, FOCUS, 'border-border-medium font-medium')}>
        {label}
      </span>
    </label>
  );
}
