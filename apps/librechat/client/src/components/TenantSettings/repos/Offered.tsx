import { useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { Callout, Checklist, SAVE } from '../ui';
import { problemText } from '../useTenantSettings';
import { useSetRepoRoles } from '../useRepos';
import type { JobRef, Repo } from '../useRepos';

/** What the service takes: every role selected is `null` (the repository is offered to everyone), never the whole list. */
export const rolesBody = (selected: string[], all: string[]): string[] | null =>
  all.length > 0 && all.every((name) => selected.includes(name)) ? null : selected;

/** The roles a repository may be offered to, as checkboxes: all selected means everyone. */
export function OfferChecklist({
  roles,
  value,
  onChange,
  disabled,
}: {
  roles: string[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
}) {
  const localize = useLocalize();
  return (
    <>
      <Checklist
        legend={localize('com_tenant_settings_repos_offer_label')}
        help={localize('com_tenant_settings_repos_offer_help')}
        options={roles.map((name) => ({ value: name, label: name }))}
        value={value}
        onChange={onChange}
        disabled={disabled}
      />
      {value.length === 0 ? (
        <p role="alert" className="text-status-error text-xs">
          {localize('com_tenant_settings_repos_offer_none')}
        </p>
      ) : null}
    </>
  );
}

/** Who a repository is offered to, changed in place: one `PUT`, and the job's status line shows it. */
export function OfferEditor({
  repo,
  roles,
  onClose,
  onDone,
}: {
  repo: Repo;
  roles: string[];
  onClose: () => void;
  onDone: (job?: JobRef) => void;
}) {
  const localize = useLocalize();
  const save = useSetRepoRoles();
  const [value, setValue] = useState<string[]>(repo.roles ?? roles);
  return (
    <div className="flex flex-col gap-2">
      <OfferChecklist roles={roles} value={value} onChange={setValue} disabled={save.isLoading} />
      {save.error ? (
        <Callout tone="error">
          {problemText(save.error) || localize('com_tenant_settings_error')}
        </Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className={SAVE}
          loading={save.isLoading}
          disabled={value.length === 0}
          onClick={() =>
            save.mutate(
              { name: repo.name, roles: rolesBody(value, roles) },
              {
                onSuccess: (result) => {
                  onClose();
                  onDone(result.job);
                },
              },
            )
          }
        >
          {localize('com_tenant_settings_repos_offer_save')}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
          {localize('com_ui_cancel')}
        </Button>
      </div>
    </div>
  );
}
