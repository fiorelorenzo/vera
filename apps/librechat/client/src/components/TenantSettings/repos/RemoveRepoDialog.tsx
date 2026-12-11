import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, DANGER, StepDialog } from '../ui';
import { problemText } from '../useTenantSettings';
import { useRemoveRepo } from '../useRepos';
import type { JobRef, Repo } from '../useRepos';

/** Removing a repository, one confirmation, one `DELETE`: its folder goes; the repository on the host and the GitHub app are not touched. */
export function RemoveRepoDialog({
  repo,
  onClose,
  onDone,
}: {
  repo: Repo;
  onClose: () => void;
  onDone: (job?: JobRef) => void;
}) {
  const localize = useLocalize();
  const remove = useRemoveRepo();
  return (
    <StepDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={localize('com_tenant_settings_repos_remove_heading', { name: repo.name })}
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
            onClick={() =>
              remove.mutate(
                { name: repo.name },
                {
                  onSuccess: (result) => {
                    onClose();
                    onDone(result.job);
                  },
                },
              )
            }
          >
            {localize('com_tenant_settings_repos_remove_confirm')}
          </Button>
        </>
      }
    >
      <p className="text-sm">
        {localize('com_tenant_settings_repos_remove_what', { name: repo.name })}
      </p>
      {remove.error ? (
        <Callout tone="error">
          {problemText(remove.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
    </StepDialog>
  );
}
