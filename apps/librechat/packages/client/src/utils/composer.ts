import type { ClassValue } from 'clsx';
import { disabledFillClasses } from './theme';
import { cn } from './utils';

/**
 * Shared composer-surface appearance: every input surface that should read as
 * "the composer" (main chat form, subagent control footer) draws its border,
 * background, and text colors from this one semantic decision. Layout, radius,
 * padding, and feature-specific overrides stay with each owner.
 */
export const composerSurfaceClasses = (): string =>
  cn(
    'border border-border-light bg-surface-composer text-text-primary transition-all duration-200',
  );

/**
 * The composer's travel between placements: `margin-bottom` eases with `max-width`, carrying the
 * composer between the landing clearance and the conversation one on the same form node, so the
 * band slides instead of jumping. Reduced motion takes the new position outright.
 */
export const composerPlacementTransition = (): string =>
  cn('transition-[max-width,margin-bottom] duration-300 motion-reduce:transition-none');

/** Elevation states for the composer surface. `within` is the CSS-only
 *  equivalent of the managed focused/blurred pair for surfaces that do not
 *  track focus in state. */
export const composerSurfaceShadow = {
  focused: 'shadow-lg',
  blurred: 'shadow-md',
  within: 'shadow-md focus-within:shadow-lg',
} as const;

/**
 * The composer's submit slot: send, stop, and the during-run send button that
 * takes their place while a run generates. One recipe because all three swap
 * into the same position and must be indistinguishable in everything but the
 * icon they carry.
 *
 * Wherever touch is reachable it is the row's one 44px target. `size-theme-control` is
 * 36px, which a thumb aimed at the bottom corner of a phone clips or misses
 * outright, and below `sm` the composer surface runs to the viewport floor by
 * design, so the target has to grow upward instead of gaining a band of padding
 * beneath it. Centering is `flex` rather than the icon's fit inside
 * `p-theme-compact`, which only held while the box was exactly icon-sized.
 */
export const composerSubmitClasses = (): string =>
  cn(
    'flex items-center justify-center',
    'size-theme-control touch:size-theme-control-touch',
    'rounded-theme-composer-action bg-surface-inverted p-theme-compact text-text-inverted',
    'outline-offset-4 transition-all duration-theme-normal',
    'disabled:cursor-not-allowed disabled:text-text-secondary disabled:opacity-10',
    disabledFillClasses,
  );

/**
 * Shared appearance for a labeled control in the composer's action row — the
 * capability checkboxes, the MCP selector, the code-approval selector. Border,
 * radius, height, spacing and elevation are one decision here so a row of them
 * reads as a single set of controls no matter which primitive each is built
 * from. Width, responsive label collapsing and selected/open fills stay with
 * each owner.
 */
export const composerControlClasses = (): string =>
  cn(
    'group relative inline-flex items-center justify-center gap-theme-control-gap',
    'h-theme-control rounded-theme-control-round border border-border-medium',
    'bg-transparent text-sm font-medium text-text-primary transition-all',
    /** No elevation: a row of raised pills inside the composer competes with the
     *  composer itself. The edge stays, because a fill alone against the composer
     *  surface is under 1.2:1 and would leave the control with no visible boundary. */
    'hover:bg-surface-hover',
  );

/**
 * The composer's chips (model, plan usage and cost, coding agent): the compact form of a labeled control. 28px high on
 * every width, flat (no shadow), `text-xs`; under 768px a pseudo-element extends the hit area past 44px (a 26px padding box plus 10px each side) without changing what
 * is drawn. The shared control classes stay the size of the capability checkboxes, the MCP selector and the approval
 * selector; the chips take this one.
 */
export const composerChipClasses = (): string =>
  cn(
    'group relative inline-flex items-center justify-center gap-theme-compact',
    'h-7 rounded-theme-control-round border border-border-medium px-2.5',
    'bg-transparent text-xs font-medium text-text-primary transition-colors',
    'hover:bg-surface-hover',
    "max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-2.5 max-md:after:content-['']",
  );

/**
 * Merges composer class names so a later utility replaces one from the same theme group
 * (`h-8` takes the place of `h-theme-control`, `gap-1.5` of `gap-theme-control-gap`).
 * Chat components call this where they extend `composerControlClasses()`.
 */
export const mergeComposerClasses = (...inputs: ClassValue[]): string => cn(...inputs);
