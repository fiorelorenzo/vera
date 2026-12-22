import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button, useMediaQuery } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The width from which the detail sits beside the list; under it the detail takes the screen like a sheet. */
export const DETAIL_DOCKED_QUERY = '(min-width: 1024px)';

/** The first Escape belongs to an open menu or list inside the panel, not to the panel. */
export const escapeBelongsToPopup = (): boolean => {
  const active = document.activeElement;
  if (active?.getAttribute('aria-expanded') === 'true') {
    return true;
  }
  return Array.from(document.querySelectorAll('[role="menu"], [role="listbox"]')).some((popup) =>
    popup.contains(active),
  );
};

/**
 * The side panel of a list page (2026-12-01, one frame: "the detail in a side panel"). From 1024px it is docked at the right of the list and
 * stays in view while the list scrolls; under it, it is a sheet over the page with its own close button, since a phone has no room for both.
 * Escape closes it either way. The list stays where it was, so closing returns to the row that was open.
 */
export function DetailPanel({
  label,
  onClose,
  children,
  testId = 'detail-panel',
  className,
}: {
  /** What the panel shows, for the screen reader: the name of the row that is open. */
  label: string;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
  /** Where the panel sits asks for more than the dock gives, such as a height of its own. */
  className?: string;
}) {
  const localize = useLocalize();
  const docked = useMediaQuery(DETAIL_DOCKED_QUERY);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !escapeBelongsToPopup()) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!docked) {
      closeRef.current?.focus();
    }
  }, [docked]);

  const close = (
    <Button
      ref={closeRef}
      type="button"
      variant="subtle"
      size="icon"
      className="size-11 shrink-0"
      aria-label={localize('com_ui_close')}
      data-testid={`${testId}-close`}
      onClick={onClose}
    >
      <X className="h-5 w-5" aria-hidden="true" />
    </Button>
  );

  return (
    <aside
      aria-label={label}
      data-testid={testId}
      data-docked={docked ? 'true' : 'false'}
      role={docked ? 'complementary' : 'dialog'}
      aria-modal={docked ? undefined : true}
      className={cn(
        'bg-surface-primary text-text-primary flex min-h-0 flex-col',
        docked
          ? 'border-border-medium sticky top-24 max-h-[calc(100dvh-8rem)] w-[26rem] shrink-0 self-start rounded-xl border'
          : 'fixed inset-0 z-40',
        className,
      )}
    >
      <div className="border-border-light flex shrink-0 items-center justify-end border-b px-2">
        {close}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </aside>
  );
}
