import * as React from 'react';
import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-react';
import { JSX } from 'react/jsx-runtime';
import * as RadixToast from '@radix-ui/react-toast';
import { NotificationSeverity } from '~/common';
import { useToast, useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * Shared by the app shell and undocked artifacts window so toast viewport
 * positioning stays in sync between both hosts.
 */
const ToastViewport: React.ForwardRefExoticComponent<
  RadixToast.ToastViewportProps & React.RefAttributes<HTMLOListElement>
> = React.forwardRef<
  React.ElementRef<typeof RadixToast.Viewport>,
  React.ComponentPropsWithoutRef<typeof RadixToast.Viewport>
>(({ className, ...props }, ref) => (
  <RadixToast.Viewport
    ref={ref}
    className={cn(
      'pointer-events-none fixed inset-x-0 top-0 z-[1000] mx-auto my-2 flex max-w-[560px] flex-col items-stretch justify-start',
      className,
    )}
    {...props}
  />
));
ToastViewport.displayName = RadixToast.Viewport.displayName;

/** One tint per severity, the same recipe as the product's badges: subtle surface, hairline
 * border and text in the status colour. The icon inherits the text colour. */
const severityStyle = {
  [NotificationSeverity.INFO]: {
    Icon: Info,
    className: 'border-status-info-border bg-status-info-subtle text-status-info',
  },
  [NotificationSeverity.SUCCESS]: {
    Icon: CircleCheck,
    className: 'border-status-success-border bg-status-success-subtle text-status-success',
  },
  [NotificationSeverity.WARNING]: {
    Icon: TriangleAlert,
    className: 'border-status-warning-border bg-status-warning-subtle text-status-warning',
  },
  [NotificationSeverity.ERROR]: {
    Icon: CircleX,
    className: 'border-status-error-border bg-status-error-subtle text-status-error',
  },
};

export function Toast(): JSX.Element {
  const { toast, onOpenChange } = useToast();
  const localize = useLocalize();
  const { Icon, className } =
    severityStyle[toast.severity] ?? severityStyle[NotificationSeverity.INFO];

  return (
    <RadixToast.Root
      key={toast.id}
      open={toast.open}
      onOpenChange={(open) => onOpenChange(open, toast.id)}
      duration={toast.duration}
      className="toast-root mb-0"
      style={{ minHeight: '74px' }}
    >
      <div className="w-full p-1 text-center md:w-auto">
        <div
          className={`alert-root pointer-events-auto inline-flex flex-row gap-2 rounded-lg border px-3 py-2 text-sm font-normal ${className}`}
        >
          {toast.showIcon && (
            <Icon aria-hidden="true" className="mt-0.5 h-4 w-4 flex-shrink-0 flex-grow-0" />
          )}
          <RadixToast.Description className="flex-1 justify-center gap-2">
            <div className="text-start whitespace-pre-wrap">{toast.message}</div>
          </RadixToast.Description>
          <RadixToast.Close
            aria-label={localize('com_ui_close')}
            className="text-text-tertiary duration-motion-fast hover:text-text-primary focus-visible:ring-text-primary ms-2 inline-flex h-5 w-5 shrink-0 grow-0 items-center justify-center self-start rounded-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
          >
            <X className="h-4 w-4" />
          </RadixToast.Close>
        </div>
      </div>
    </RadixToast.Root>
  );
}
export { ToastViewport };
