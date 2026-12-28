import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import {
  Button,
  DialogLayer,
  OGDialog,
  OGDialogContent,
  OGDialogTitle,
  OGDialogTrigger,
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
} from '@librechat/client';
import type { ReactNode } from 'react';
import type { Audience } from './audience';
import { usePagePhone } from '~/components/PageShell';
import TeamOffer from '~/components/Teams/TeamOffer';
import AudienceButton from './AudienceButton';
import { useLocalize } from '~/hooks';

/**
 * The button that says who sees a thing and the panel it opens: a popover under the button on a computer, a sheet from the
 * bottom on a phone. Closing it is `onOpenChange(false)`, which is where the owner of the choices drops the unsaved ones.
 */
export default function AudiencePanel({
  audience,
  name,
  open,
  onOpenChange,
  testId,
  buttonClassName,
  compact,
  onRetryRead,
  children,
  footer,
}: {
  audience: Audience;
  /** The name of the thing the panel is about. */
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  testId: string;
  buttonClassName?: string;
  /** The button stands in a header, where a phone has room for its icon alone. */
  compact?: boolean;
  /** Set when who sees it could not be read again: the panel says so and offers to retry, over what it last read. */
  onRetryRead?: () => void;
  children: ReactNode;
  footer: ReactNode;
}) {
  const localize = useLocalize();
  const phone = usePagePhone();
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const title = localize('com_audience_title', { name });
  const retry = audience.kind === 'failed' ? audience.retry : undefined;

  /* A panel with nothing to show is closed, so that it does not open by itself once reading works again. */
  useEffect(() => {
    if (retry != null && open) {
      onOpenChange(false);
    }
  }, [retry, open, onOpenChange]);

  if (retry != null) {
    return (
      <AudienceButton
        audience={audience}
        name={name}
        compact={compact}
        className={buttonClassName}
        onClick={retry}
      />
    );
  }

  const trigger = (
    <AudienceButton audience={audience} name={name} compact={compact} className={buttonClassName} />
  );
  /* The title takes the focus: nothing is one press away by accident, and the search does not open its list by itself. */
  const focusTitle = (event: Event) => {
    event.preventDefault();
    titleRef.current?.focus();
  };
  const heading = 'text-text-primary block truncate text-sm font-semibold';
  const close = (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={localize('com_ui_close')}
      onClick={() => onOpenChange(false)}
      className="size-9 shrink-0 max-md:size-11"
    >
      <X className="size-4" aria-hidden="true" />
    </Button>
  );
  const body = (header: ReactNode) => (
    <>
      <div className="flex shrink-0 items-center gap-2 ps-4 pe-2 pt-2">
        {header}
        {close}
      </div>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-4 pt-1 pb-3">
        {onRetryRead ? (
          <div className="flex flex-col items-start gap-2">
            <p
              role="alert"
              data-testid={`${testId}-load-error`}
              className="text-status-error text-sm"
            >
              {localize('com_audience_failed', { name })}
            </p>
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetryRead}>
              {localize('com_ui_retry')}
            </Button>
          </div>
        ) : null}
        {children}
        {audience.kind === 'people' && audience.others > 0 ? <TeamOffer /> : null}
      </div>
      <div className="border-border-light shrink-0 border-t px-4 py-3">{footer}</div>
    </>
  );

  if (phone) {
    return (
      <OGDialog open={open} onOpenChange={onOpenChange}>
        <OGDialogTrigger asChild>{trigger}</OGDialogTrigger>
        <OGDialogContent
          bare
          showCloseButton={false}
          aria-describedby={undefined}
          onOpenAutoFocus={focusTitle}
          data-testid={`${testId}-dialog`}
          /* The visible part of the screen, not the layout's: a phone's keyboard covers the rest (`useKeyboardInset`). */
          className="fixed inset-x-0 bottom-[calc(100%-var(--app-top,0px)-var(--app-height,100%))] mx-auto flex max-h-[calc(var(--app-height,100dvh)*0.85)] w-full max-w-2xl flex-col"
        >
          <div className="border-border-light bg-surface-dialog animate-in slide-in-from-bottom flex min-h-0 flex-col rounded-t-2xl border-t text-start duration-200 motion-reduce:animate-none">
            {body(
              <OGDialogTitle ref={titleRef} tabIndex={-1} className="min-w-0 flex-1">
                <span className={heading}>{title}</span>
              </OGDialogTitle>,
            )}
          </div>
        </OGDialogContent>
      </OGDialog>
    );
  }

  return (
    <Popover modal open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          sideOffset={6}
          collisionPadding={8}
          aria-labelledby={titleId}
          data-testid={`${testId}-dialog`}
          onOpenAutoFocus={focusTitle}
          onEscapeKeyDown={(event) => {
            /* An open list of found people closes first; the panel stays. */
            if (document.activeElement?.getAttribute('aria-expanded') === 'true') {
              event.preventDefault();
            }
          }}
          className="flex max-h-[var(--radix-popover-content-available-height)] w-90 max-w-[calc(100vw-1rem)] flex-col text-start"
        >
          {/* Menus and lists opened from the panel layer above it, as they do above a dialog. */}
          <DialogLayer>
            {body(
              <h2 ref={titleRef} id={titleId} tabIndex={-1} className="min-w-0 flex-1 outline-none">
                <span className={heading}>{title}</span>
              </h2>,
            )}
          </DialogLayer>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}
