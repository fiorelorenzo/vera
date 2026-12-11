/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The side panel of a page on the shared frame (2026-12-01, one frame): a form or a detail that opens beside a list, up to 720 px wide
 * (`PAGE_FORM`), the whole width of a phone. It is a modal dialog, so focus stays inside it and Escape closes it, except while a menu or a
 * list inside it is open, where the first Escape closes that. Its header carries the title and a close; its body scrolls; its footer is the
 * form's own buttons, pinned. It slides in on the panel frame's easing, and not at all under reduced motion.
 */
import type { ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useLocalize } from '~/hooks';
import { escapeBelongsToPopup } from './DetailPanel';
import { cn } from '~/utils';

export default function PageSidePanel({
  open,
  onOpenChange,
  title,
  children,
  footer,
  testId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  /** The form's buttons, pinned under the body. */
  footer?: ReactNode;
  testId?: string;
}) {
  const localize = useLocalize();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="bg-surface-overlay/80 motion-safe:data-[state=closed]:duration-motion-enter motion-safe:data-[state=open]:duration-motion-enter motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 fixed inset-0 z-[130]" />
        <DialogPrimitive.Content
          data-testid={testId}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            if (escapeBelongsToPopup()) {
              event.preventDefault();
            }
          }}
          className={cn(
            'border-border-light bg-surface-dialog text-text-primary fixed inset-y-0 right-0 z-[140] flex w-full max-w-[45rem] flex-col border-l shadow-lg',
            'high-contrast:shadow-none focus-visible:outline-none',
            'motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:slide-out-to-right motion-safe:data-[state=open]:slide-in-from-right',
            'motion-safe:data-[state=closed]:duration-motion-enter motion-safe:data-[state=open]:duration-motion-panel motion-safe:data-[state=open]:ease-motion-panel',
          )}
        >
          <header className="border-border-light flex h-14 shrink-0 items-center gap-2 border-b pr-2 pl-5 md:h-16 md:pl-6">
            <DialogPrimitive.Title className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight">
              {title}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close
              className="text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary motion-safe:duration-motion-fast grid size-11 shrink-0 place-items-center rounded-lg focus-visible:ring-2 focus-visible:outline-none motion-safe:transition-colors"
              aria-label={localize('com_ui_close')}
            >
              <X className="size-5" aria-hidden="true" />
            </DialogPrimitive.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 md:px-6">{children}</div>
          {footer != null ? (
            <footer className="border-border-light flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-5 py-3 md:px-6">
              {footer}
            </footer>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
