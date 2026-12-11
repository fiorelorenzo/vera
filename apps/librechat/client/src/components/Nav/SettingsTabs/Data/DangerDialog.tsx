import React, { useState } from 'react';
import { Button, Label, OGDialog, OGDialogTemplate, OGDialogTrigger } from '@librechat/client';
import ActionRow from '../ActionRow';

export type Settle = { done: () => void; fail: () => void };

/**
 * A revoke or a clear on its row: a red outline that only asks, and a confirmation whose solid red button runs it once. While it runs the
 * button is busy and cannot be pressed again; when it succeeds the dialog closes, and when it fails the dialog stays open and says so, so
 * the person can try again or cancel instead of waiting on a button that never settles.
 */
export default function DangerDialog({
  id,
  title,
  help,
  trigger,
  dialogTitle,
  message,
  confirm,
  failed,
  disabled = false,
  run,
}: {
  id: string;
  title: string;
  help: string;
  /** The name of the action on the row's button and on the confirmation's. */
  trigger: string;
  dialogTitle: string;
  message: string;
  confirm: string;
  failed: string;
  disabled?: boolean;
  /** Starts the action; calls `done` or `fail` once it settles. */
  run: (settle: Settle) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const start = () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(false);
    run({
      done: () => {
        setBusy(false);
        setOpen(false);
      },
      fail: () => {
        setBusy(false);
        setError(true);
      },
    });
  };

  return (
    <ActionRow id={id} title={title} help={help}>
      <OGDialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) {
            setOpen(next);
            setError(false);
          }
        }}
      >
        <OGDialogTrigger asChild>
          <Button
            variant="reject"
            className="min-h-11"
            onClick={() => setOpen(true)}
            disabled={disabled}
          >
            {trigger}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={dialogTitle}
          className="max-w-[450px]"
          main={
            <div className="flex flex-col gap-2">
              <Label className="text-left text-sm font-medium break-words">{message}</Label>
              {error ? (
                <p role="alert" className="text-status-error text-sm">
                  {failed}
                </p>
              ) : null}
            </div>
          }
          selection={
            <Button
              type="button"
              className="bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover min-h-11 transition-all duration-200"
              loading={busy}
              onClick={start}
            >
              {confirm}
            </Button>
          }
        />
      </OGDialog>
    </ActionRow>
  );
}
