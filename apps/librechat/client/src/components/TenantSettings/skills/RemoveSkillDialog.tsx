import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useRemoveTeamSkill } from '../useTeamSkills';
import type { TeamSkillChange } from '../useTeamSkills';

/** Asks once before a skill leaves the team, and says what it means: every voice loses it within seconds. */
export function RemoveSkillDialog({
  name,
  onClose,
  onRemoved,
}: {
  name: string;
  onClose: () => void;
  onRemoved: (result: TeamSkillChange) => void;
}) {
  const localize = useLocalize();
  const remove = useRemoveTeamSkill();
  return (
    <StepDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={localize('com_tenant_settings_skills_remove_title', { name })}
      stepTitle={localize('com_tenant_settings_skills_remove_step')}
      step={0}
      steps={1}
      footer={
        <>
          <Button type="button" variant="outline" className="mr-auto min-h-11" onClick={onClose}>
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={DANGER}
            loading={remove.isLoading}
            onClick={() => remove.mutate(name, { onSuccess: onRemoved })}
          >
            {localize('com_tenant_settings_skills_remove')}
          </Button>
        </>
      }
    >
      {remove.isError ? (
        <Callout tone="error">
          {problemText(remove.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      <p className="text-sm">{localize('com_tenant_settings_skills_remove_ask', { name })}</p>
      <p className="text-text-secondary text-sm">
        {localize('com_tenant_settings_skills_remove_reach')}
      </p>
    </StepDialog>
  );
}
