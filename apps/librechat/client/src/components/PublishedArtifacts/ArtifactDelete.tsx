import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import {
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import { useDeleteArtifact } from './usePublishedArtifacts';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * The owner's way to delete an artifact (LOR-877): a button, a confirmation naming the artifact that says it cannot be undone, and
 * only then the call. `onDeleted` runs once it is gone (the viewer goes back to the list). Shown to the owner only, by the caller.
 */
export default function ArtifactDelete({
  slug,
  title,
  compact = false,
  className,
  onDeleted,
}: {
  slug: string;
  title: string;
  /** An icon alone, for a list row. */
  compact?: boolean;
  className?: string;
  onDeleted?: () => void;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const remove = useDeleteArtifact(slug);
  const label = localize('com_artifacts_delete');

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size={compact ? 'icon' : 'sm'}
        className={cn('shrink-0', compact && 'size-9', className)}
        onClick={() => setOpen(true)}
        aria-label={compact ? localize('com_artifacts_delete_named', { title }) : label}
        title={label}
        data-testid={compact ? `artifact-delete-${slug}` : 'artifact-delete'}
      >
        <Trash2 className="h-4 w-4" aria-hidden="true" />
        {compact ? null : <span className="hidden sm:inline">{label}</span>}
      </Button>
      <OGDialog
        open={open}
        onOpenChange={(next) => {
          if (!remove.isLoading) {
            setOpen(next);
          }
        }}
      >
        <OGDialogContent
          title={localize('com_artifacts_delete_title')}
          className="bg-surface-dialog text-text-primary w-11/12 max-w-md"
          data-testid="artifact-delete-dialog"
        >
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_artifacts_delete_title')}</OGDialogTitle>
            <OGDialogDescription className="[overflow-wrap:anywhere]">
              {localize('com_artifacts_delete_body', { title })}
            </OGDialogDescription>
          </OGDialogHeader>
          {remove.isError ? (
            <p role="alert" className="text-status-error text-sm">
              {localize('com_artifacts_delete_error')}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={remove.isLoading}
              onClick={() => setOpen(false)}
              data-testid="artifact-delete-cancel"
            >
              {localize('com_ui_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={remove.isLoading}
              onClick={() =>
                remove.mutate(undefined, {
                  onSuccess: () => {
                    setOpen(false);
                    onDeleted?.();
                  },
                })
              }
              data-testid="artifact-delete-confirm"
            >
              {label}
            </Button>
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}
