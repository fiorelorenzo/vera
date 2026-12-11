import { useId, useState } from 'react';
import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { groupsOf } from '~/components/Chat/Input/ModelChoice/modelChoice';
import { ModelGroupList } from '~/components/Chat/Input/ModelChoice/ModelChoiceParts';
import { usePickerPreview } from '../accounts/usePreview';
import { AreaLoading, Block, Callout, FormRow, SELECT } from '../ui';

/** The built-in role of everyone who is in no declared role reads in words, not as its id. */
const MEMBER = 'member';

function PreviewResult({ person }: { person: string }) {
  const t = useLocalize();
  const query = usePickerPreview(person);
  if (query.isLoading) return <AreaLoading />;
  if (query.isError || !query.data) {
    return (
      <div className="flex flex-col gap-3">
        <Callout tone="error" role="alert">
          {t('com_tenant_settings_preview_error', { person })}
        </Callout>
        <div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => query.refetch()}
          >
            {t('com_ui_retry')}
          </Button>
        </div>
      </div>
    );
  }
  const answer = query.data;
  const role = answer.role === MEMBER ? t('com_tenant_settings_models_roles_member') : answer.role;
  const groups = groupsOf(answer.groups);
  const empty = groups.length === 0;
  return (
    <div className="flex flex-col gap-4" data-testid="picker-preview">
      <p className="text-text-secondary text-sm">
        {t('com_tenant_settings_preview_role', { role })}
      </p>
      {answer.proxy.state !== 'up' ? (
        <Callout tone="warn" icon>
          {t('com_tenant_settings_preview_proxy')}
        </Callout>
      ) : null}
      {empty ? (
        <Callout tone="info" icon>
          {t('com_tenant_settings_preview_empty')}
        </Callout>
      ) : (
        <ModelGroupList groups={groups} />
      )}
      <p className="text-text-secondary text-xs">
        {t('com_tenant_settings_preview_readonly', { person })}
      </p>
    </div>
  );
}

/**
 * "What does this person see?" (LOR-837): an administrator picks someone and reads their model picker exactly as the chat draws it, one
 * group per account, plan or key they may use. Read-only: nothing here changes who has what, that is the account's panel. The person's own
 * switch between accounts is read as on, so a model another of their accounts also holds is marked the way their chip would say it.
 */
export function Preview({ people }: { people: readonly string[] }) {
  const t = useLocalize();
  const id = useId();
  const [person, setPerson] = useState<string | null>(null);
  return (
    <Block
      title={t('com_tenant_settings_preview_title')}
      help={t('com_tenant_settings_preview_help')}
    >
      <div className="flex flex-col gap-4">
        <div className="sm:max-w-sm">
          <FormRow label={t('com_tenant_settings_preview_person')} htmlFor={id}>
            <select
              id={id}
              className={SELECT}
              value={person ?? ''}
              onChange={(event) => setPerson(event.target.value === '' ? null : event.target.value)}
            >
              <option value="">{t('com_tenant_settings_preview_choose')}</option>
              {people.map((email) => (
                <option key={email} value={email}>
                  {email}
                </option>
              ))}
            </select>
          </FormRow>
        </div>
        {person !== null ? <PreviewResult person={person} /> : null}
      </div>
    </Block>
  );
}
