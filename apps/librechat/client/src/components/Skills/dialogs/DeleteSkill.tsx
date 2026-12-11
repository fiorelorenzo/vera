import { Button, useToastContext } from '@librechat/client';
import { StepDialog } from '~/components/TenantSettings/ui';
import { useDeleteSkillMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

/**
 * The confirmation before a skill is deleted (2026-12-01, one frame: a destructive item of a menu is confirmed in a dialog, and the solid red is
 * for the button inside it). Opened from the three-dot menu of a row or of the detail; it deletes only when the person presses the red button.
 */
export default function DeleteSkillDialog({
  skillId,
  skillName,
  onClose,
  onDeleted,
}: {
  skillId: string;
  skillName: string;
  onClose: () => void;
  /** After the skill is gone: the page leaves it. */
  onDeleted?: () => void;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const deleteSkill = useDeleteSkillMutation({
    onSuccess: (response) => {
      const cleanupComplete = response.cleanupComplete !== false;
      showToast({
        status: cleanupComplete ? 'success' : 'error',
        message: localize(cleanupComplete ? 'com_ui_skill_deleted' : 'com_ui_skill_delete_partial'),
      });
      onClose();
      onDeleted?.();
    },
    onError: () => {
      showToast({ status: 'error', message: localize('com_ui_skill_delete_error') });
    },
  });

  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_skills_delete_title', { name: skillName })}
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
            loading={deleteSkill.isLoading}
            data-testid="skill-delete-confirm"
            onClick={() => {
              if (!deleteSkill.isLoading) {
                deleteSkill.mutate({ id: skillId });
              }
            }}
          >
            {localize('com_skills_delete_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-text-secondary text-sm">{localize('com_skills_delete_body')}</p>
    </StepDialog>
  );
}
