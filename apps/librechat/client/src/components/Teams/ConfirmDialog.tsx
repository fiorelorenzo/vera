import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import type { ReactNode } from 'react';
import { useLocalize } from '~/hooks';

/**
 * One question before something is done, or a small form of a team's: a title, what it says, what went wrong, and at the foot
 * the way out and the one press. It stays open while it is being done.
 */
export default function ConfirmDialog({
  open,
  onClose,
  title,
  confirmLabel,
  onConfirm,
  busy = false,
  disabled = false,
  destructive = false,
  error,
  testId,
  onCloseAutoFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
  busy?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  error?: string | null;
  testId?: string;
  /** Where the focus goes once closed, for a question that removes what asked it. */
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) {
          onClose();
        }
      }}
    >
      <OGDialogContent
        aria-describedby={undefined}
        data-testid={testId}
        onCloseAutoFocus={onCloseAutoFocus}
        className="flex max-h-[85dvh] w-11/12 max-w-md flex-col gap-3 overflow-y-auto"
      >
        <OGDialogHeader>
          <OGDialogTitle className="mx-8 [overflow-wrap:anywhere]">{title}</OGDialogTitle>
        </OGDialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!disabled && !busy) {
              onConfirm();
            }
          }}
        >
          <div className="text-text-secondary flex flex-col gap-3 text-sm">{children}</div>
          {error ? (
            <p role="alert" className="text-status-error text-sm">
              {error}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              disabled={busy}
              onClick={onClose}
            >
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="submit"
              variant={destructive ? 'destructive' : 'submit'}
              className="max-md:min-h-11"
              loading={busy}
              disabled={disabled}
            >
              {confirmLabel}
            </Button>
          </div>
        </form>
      </OGDialogContent>
    </OGDialog>
  );
}
