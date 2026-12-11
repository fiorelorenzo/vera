import { Button, useToastContext } from '@librechat/client';
import type { TPromptGroup } from 'librechat-data-provider';
import { StepDialog } from '~/components/TenantSettings/ui';
import { useDeletePromptGroup } from '~/data-provider';
import { useLocalize } from '~/hooks';

/** The confirmation before a prompt is deleted: opened from the three-dot menu, deletes only with the red button inside it (2026-12-01, one frame). */
export default function DeletePromptGroupDialog({
  group,
  onClose,
  onDeleted,
}: {
  group: TPromptGroup;
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const remove = useDeletePromptGroup({
    onSuccess: () => {
      onClose();
      onDeleted?.();
    },
    onError: () => {
      showToast({ status: 'error', message: localize('com_ui_prompt_delete_error') });
    },
  });
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_prompts_delete_title', { name: group.name })}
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
            loading={remove.isLoading}
            data-testid="prompt-delete-confirm"
            onClick={() => {
              if (group._id && !remove.isLoading) {
                remove.mutate({ id: group._id });
              }
            }}
          >
            {localize('com_prompts_delete_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-text-secondary text-sm">{localize('com_prompts_delete_body')}</p>
    </StepDialog>
  );
}
