import type { KeyboardEvent } from 'react';
import { cn } from '~/utils';

/**
 * The underline tabs that sit at the top of a page's content, under its title (`docs/develop/decisions.md`, 2026-12-01, one frame): the page's
 * sections one at a time, each with an optional count. Left and Right (and Home and End) move between them; the tab on show is the caller's to
 * keep, in the address. On a screen too narrow for them all they wrap onto a second line rather than scroll, so no tab is ever out of sight.
 */
export const pageTabId = (prefix: string, id: string) => `${prefix}-tab-${id}`;
export const pageTabPanelId = (prefix: string, id: string) => `${prefix}-panel-${id}`;

export interface PageTab<T extends string = string> {
  id: T;
  label: string;
  /** A tab with no count (not known yet, or not counted) has none drawn. */
  count?: number | null;
  /** The count as the person reads it (grouped by their language), where a plain number would not do: 56.800, not 56800. */
  countLabel?: string;
}

export default function PageTabs<T extends string>({
  tabs,
  active,
  onChange,
  label,
  idPrefix,
  className,
}: {
  tabs: ReadonlyArray<PageTab<T>>;
  active: T;
  onChange: (id: T) => void;
  /** The tab list's accessible name. */
  label: string;
  /** Ids and test ids of the tabs and their panels are built from it, so two lists on a page never share one. */
  idPrefix: string;
  /** Where the tabs sit somewhere else than at the top of the content, such as in the page's header. */
  className?: string;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, at: number) => {
    const last = tabs.length - 1;
    const moves = {
      ArrowRight: (at + 1) % tabs.length,
      ArrowLeft: (at + last) % tabs.length,
      Home: 0,
      End: last,
    };
    if (!Object.hasOwn(moves, event.key)) return;
    const to = moves[event.key as keyof typeof moves];
    event.preventDefault();
    onChange(tabs[to].id);
    document.getElementById(pageTabId(idPrefix, tabs[to].id))?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn('border-border-light mb-5 flex flex-wrap gap-x-1 border-b', className)}
    >
      {tabs.map((tab, at) => {
        const on = tab.id === active;
        const count = tab.count ?? null;
        return (
          <button
            key={tab.id}
            id={pageTabId(idPrefix, tab.id)}
            type="button"
            role="tab"
            aria-selected={on}
            aria-controls={on ? pageTabPanelId(idPrefix, tab.id) : undefined}
            tabIndex={on ? 0 : -1}
            data-testid={`${idPrefix}-tab-${tab.id}`}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => onKeyDown(event, at)}
            className={cn(
              'duration-motion-fast -mb-px flex h-11 shrink-0 items-center gap-1.5 border-b-2 px-4 text-sm font-semibold transition-colors',
              'focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-none',
              on
                ? 'border-border-heavy text-text-primary'
                : 'text-text-secondary hover:text-text-primary border-transparent',
            )}
          >
            {tab.label}
            {count !== null ? (
              <span
                data-testid={`${idPrefix}-count-${tab.id}`}
                className="text-text-secondary text-xs font-normal tabular-nums"
              >
                {tab.countLabel ?? count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
