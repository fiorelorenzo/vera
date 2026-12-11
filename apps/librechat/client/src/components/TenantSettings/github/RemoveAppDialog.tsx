import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useRemoveApp } from '../useGithub';

/**
 * Removing the app, one confirmation, one `DELETE`. It only makes the installation forget it: the app stays on GitHub, where it can be
 * deleted, and every person has to connect again once a new one is made.
 */
export function RemoveAppDialog({ name, onClose }: { name: string; onClose: () => void }) {
  const localize = useLocalize();
  const remove = useRemoveApp();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_tenant_github_remove_heading')}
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
            onClick={() => remove.mutate(undefined, { onSuccess: onClose })}
          >
            {localize('com_tenant_github_remove_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">{localize('com_tenant_github_remove_what', { name })}</p>
      <p className="text-sm">{localize('com_tenant_github_remove_people')}</p>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
