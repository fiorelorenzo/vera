import { useEffect } from 'react';
import { Button } from '@librechat/client';
import { StepDialog } from '~/components/TenantSettings/ui';
import { useLocalize } from '~/hooks';
import { cleanMemoryText } from './text';
import type { MemoryArchive, MemoryItem } from './types';

/** How long Annulla stays: a few seconds, as the owner asked (LOR-1077). */
export const UNDO_MS = 8000;

/**
 * The confirmation before a memory is removed. Removing never deletes: the memory leaves recall and the archive keeps it, which the text says, and
 * Annulla right after puts it back. The team archive's wording says whose memory it is, since it is not the person's own.
 */
export function RemoveMemoryDialog({
  item,
  archive,
  busy,
  failed,
  onConfirm,
  onClose,
}: {
  item: MemoryItem;
  archive: MemoryArchive;
  busy: boolean;
  failed: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const localize = useLocalize();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_memory_remove')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            loading={busy}
            data-testid="memory-remove-confirm"
            onClick={onConfirm}
          >
            {localize('com_memory_remove')}
          </Button>
        </>
      }
    >
      <p className="text-sm font-medium">
        {localize(
          archive === 'group' ? 'com_memory_remove_confirm_group' : 'com_memory_remove_confirm',
        )}
      </p>
      <blockquote
        dir="auto"
        className="border-border-medium text-text-secondary line-clamp-4 border-l-2 pl-3 text-sm"
      >
        {cleanMemoryText(item.text)}
      </blockquote>
      <p className="text-text-secondary text-sm">{localize('com_memory_remove_help')}</p>
      {failed ? (
        <p role="alert" className="text-status-error text-sm">
          {localize('com_memory_remove_failed')}
        </p>
      ) : null}
    </StepDialog>
  );
}

/** The few seconds after a removal: what happened and Annulla. It goes by itself, and a restore that fails says so rather than going quiet. */
export function UndoBar({
  restoring,
  failed,
  onUndo,
  onDone,
}: {
  restoring: boolean;
  failed: boolean;
  onUndo: () => void;
  onDone: () => void;
}) {
  const localize = useLocalize();
  useEffect(() => {
    if (restoring) {
      return undefined;
    }
    const timer = window.setTimeout(onDone, UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [restoring, onDone]);
  return (
    <div
      role="status"
      data-testid="memory-undo"
      className="border-border-medium bg-surface-primary text-text-primary fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-md items-center gap-3 rounded-xl border px-4 py-2 text-sm shadow-lg"
    >
      <span className="min-w-0 flex-1">
        {failed ? localize('com_memory_restore_failed') : localize('com_memory_removed')}
      </span>
      <Button
        type="button"
        variant="outline"
        className="min-h-11"
        loading={restoring}
        data-testid="memory-undo-button"
        onClick={onUndo}
      >
        {localize('com_ui_cancel')}
      </Button>
    </div>
  );
}
