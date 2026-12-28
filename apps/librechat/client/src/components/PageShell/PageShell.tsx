/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * The one shell of every full page of the head that is the product's own: Settings, Artifacts, Memory, the
 * approval ledger, Insights and Projects. What it fixes, so that moving from one to another leaves the title and the
 * body's left edge where they were: the header's height, the title's size and weight and its inset, the optional meta
 * chip and right-hand actions, the body's side padding and top space, and one frame the header and the body share
 * (`PAGE_FRAME`). The body is `reading` (a column of text or a form, `PAGE_FORM`, 720 px) or `wide` (a list, a table or a
 * dashboard, `PAGE_LIST`, up to 1200 px); both start at the title's left edge. A title carries no icon: the sidebar's entry already does.
 *
 * On a phone the header is one pattern: a leading control (the sidebar's button unless the page passes its own, such as a
 * way back), the title, then the meta and actions. Nothing under the header repeats the title.
 */
import type { ReactNode } from 'react';
import { useMediaQuery } from '@librechat/client';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import { cn } from '~/utils';

/** The same 768px the right panels and the sidebar change at. */
export const PAGE_PHONE_QUERY = '(max-width: 767px)';

/** What the header and the body share: the same width cap (1200 px of content, `PAGE_LIST`, plus the side padding), centred, and the same side padding. */
export const PAGE_FRAME = 'mx-auto w-full max-w-[78rem] px-4 md:px-6';

/** The frame's two kinds of content (2026-12-01, one frame): a list or a table takes the room up to about 1200 px, a form stops at 720 px. */
export const PAGE_LIST = 'w-full max-w-[75rem]';
export const PAGE_FORM = 'w-full max-w-[45rem]';

/** The same side padding with no width cap, for a page that is its content (an artifact): it uses the whole screen. */
export const PAGE_FRAME_FULL = 'w-full px-4 md:px-6';

/** The leading control's box, 44px to hit; the header pulls it left so its icon, not the box, sits on the page's inset. */
export const PAGE_LEADING = 'size-11 shrink-0';

export type PageWidth = 'reading' | 'wide';

export function usePagePhone(): boolean {
  return useMediaQuery(PAGE_PHONE_QUERY);
}

export default function PageShell({
  title,
  titleTestId,
  leading,
  mark,
  meta,
  actions,
  width = 'reading',
  bleed = false,
  fullWidth = false,
  bodyClassName,
  footer,
  children,
}: {
  title: string;
  titleTestId?: string;
  /** The phone's leading control; the sidebar's button when absent. Never drawn from 768px. */
  leading?: ReactNode;
  /** What stands for the thing the page is about, before its title: a team's mark. */
  mark?: ReactNode;
  /** A short fact after the title: a count, a state. */
  meta?: ReactNode;
  /** What the page does, at the right end of the header. */
  actions?: ReactNode;
  width?: PageWidth;
  /** The body is the page's own, edge to edge under the header (a frame), with no padding and no width cap. */
  bleed?: boolean;
  /** The header (and a body that is not `bleed`) use `PAGE_FRAME_FULL`: no width cap. */
  fullWidth?: boolean;
  bodyClassName?: string;
  /** A band pinned to the bottom of the page, full width, under the body (Settings' staged changes). */
  footer?: ReactNode;
  children: ReactNode;
}) {
  const phone = usePagePhone();
  const frame = fullWidth ? PAGE_FRAME_FULL : PAGE_FRAME;
  return (
    <main
      className={cn(
        'bg-presentation text-text-primary flex h-full min-h-0 flex-col',
        bleed ? 'overflow-hidden' : '[scrollbar-gutter:stable] overflow-auto',
      )}
    >
      <header className="border-border-light bg-presentation sticky top-0 z-10 shrink-0 border-b">
        <div className={cn(frame, 'flex h-14 items-center gap-2 md:h-16 md:gap-3')}>
          {phone ? (
            <div className="-ml-3 flex shrink-0 items-center">
              {leading ?? <OpenSidebar className={PAGE_LEADING} />}
            </div>
          ) : null}
          {mark}
          <h1
            data-testid={titleTestId}
            data-page-title=""
            className="min-w-0 truncate text-lg font-semibold tracking-tight md:text-xl"
          >
            {title}
          </h1>
          {meta}
          {actions != null ? (
            <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
          ) : null}
        </div>
      </header>
      {bleed ? (
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      ) : (
        <div
          data-page-body=""
          className={cn(frame, 'flex flex-1 flex-col pt-5 pb-10 md:pt-6', bodyClassName)}
        >
          <div className={cn('flex flex-1 flex-col', width === 'reading' ? PAGE_FORM : PAGE_LIST)}>
            {children}
          </div>
        </div>
      )}
      {footer != null ? <div className="sticky bottom-0 z-20 shrink-0">{footer}</div> : null}
    </main>
  );
}
