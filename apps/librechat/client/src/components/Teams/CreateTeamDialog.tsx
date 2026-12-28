import { useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Input, Label, OGDialog, OGDialogTemplate } from '@librechat/client';
import type { FormEvent } from 'react';
import { teamsApi, useTeamWrite } from '~/data-provider/Teams';
import { teamErrorKey } from './model';
import { useLocalize } from '~/hooks';

export const TEAM_NAME_MAX = 60;

/** The one question a team starts with, its name; then its page opens on the people. */
export default function CreateTeamDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: () => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const id = useId();
  const [name, setName] = useState('');
  const create = useTeamWrite(teamsApi.create);

  const change = (next: boolean) => {
    if (create.isLoading) {
      return;
    }
    if (!next) {
      setName('');
      create.reset();
    }
    onOpenChange(next);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || create.isLoading) {
      return;
    }
    create.mutate(trimmed, {
      onSuccess: ({ team }) => {
        setName('');
        onOpenChange(false);
        onCreated?.();
        navigate(`/teams/${team.id}`);
      },
    });
  };

  return (
    <OGDialog open={open} onOpenChange={change}>
      <OGDialogTemplate
        title={localize('com_teams_create_title')}
        showCloseButton={false}
        className="w-11/12 max-w-md"
        main={
          <form id={id} onSubmit={submit} className="flex flex-col gap-2">
            <Label htmlFor={`${id}-name`} className="text-sm font-medium">
              {localize('com_teams_name')}
            </Label>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={TEAM_NAME_MAX}
              onChange={(event) => setName(event.target.value)}
              className="w-full max-md:min-h-11"
            />
            <p className="text-text-secondary text-xs">{localize('com_teams_create_help')}</p>
            {create.isError ? (
              <p role="alert" className="text-status-error text-sm">
                {localize(teamErrorKey(create.error))}
              </p>
            ) : null}
          </form>
        }
        buttons={
          <Button
            type="submit"
            form={id}
            variant="submit"
            className="max-md:min-h-11"
            loading={create.isLoading}
            disabled={!name.trim()}
          >
            {localize('com_teams_create_submit')}
          </Button>
        }
      />
    </OGDialog>
  );
}
