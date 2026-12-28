/** TENANT-ONLY. A team's settings: its name, its roles, handing it over and closing it. */
import { useId, useState } from 'react';
import { Button, Input, Label, useToastContext } from '@librechat/client';
import type { FormEvent } from 'react';
import type { TeamDetail } from '~/data-provider/Teams';
import { teamsApi, useTeamWrite } from '~/data-provider/Teams';
import { isOwner, teamErrorKey } from './model';
import { TEAM_NAME_MAX } from './CreateTeamDialog';
import CloseTeamDialog from './CloseTeamDialog';
import HandOverDialog from './HandOverDialog';
import { useLocalize } from '~/hooks';
import Roles from './Roles';

function TeamName({ detail }: { detail: TeamDetail }) {
  const localize = useLocalize();
  const id = useId();
  const { showToast } = useToastContext();
  const { team } = detail;
  const editable = team.kind !== 'home' && team.can.includes('settings');
  /** What is typed and not yet saved; null while the field shows the team's name. */
  const [draft, setDraft] = useState<string | null>(null);
  const rename = useTeamWrite((name: string) => teamsApi.rename(team.id, name));
  const value = draft ?? team.name;
  const changed = value.trim() !== '' && value.trim() !== team.name;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!changed || rename.isLoading) {
      return;
    }
    rename.mutate(value.trim(), {
      onSuccess: () => {
        setDraft(null);
        showToast({ message: localize('com_teams_name_saved'), status: 'success' });
      },
    });
  };

  if (!editable) {
    return (
      <dl className="flex flex-col gap-1 md:flex-row md:items-center md:gap-6">
        <dt className="text-text-primary w-24 shrink-0 text-sm font-semibold">
          {localize('com_teams_name')}
        </dt>
        <dd className="text-text-primary text-sm [overflow-wrap:anywhere]">{team.name}</dd>
      </dl>
    );
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-6">
        <Label htmlFor={id} className="w-24 shrink-0 text-sm font-semibold">
          {localize('com_teams_name')}
        </Label>
        <div className="flex gap-2">
          <Input
            id={id}
            value={value}
            maxLength={TEAM_NAME_MAX}
            onChange={(event) => setDraft(event.target.value)}
            className="min-w-0 flex-1 max-md:min-h-11 md:w-72 md:flex-none"
          />
          {changed ? (
            <Button
              type="submit"
              variant="submit"
              className="max-md:min-h-11"
              loading={rename.isLoading}
            >
              {localize('com_ui_save')}
            </Button>
          ) : null}
        </div>
      </div>
      {rename.error != null ? (
        <p role="alert" className="text-status-error text-sm">
          {localize(teamErrorKey(rename.error))}
        </p>
      ) : null}
    </form>
  );
}

export default function Settings({ detail }: { detail: TeamDetail }) {
  const localize = useLocalize();
  const [doing, setDoing] = useState<'hand-over' | 'close' | null>(null);
  const { team, people } = detail;
  const me = people.find((person) => person.you);
  const home = team.kind === 'home';
  const handsOver = !home && me != null && isOwner(me) && people.length > 1;
  const closes = !home && team.can.includes('close');

  return (
    <div className="flex flex-col gap-6">
      <TeamName detail={detail} />
      {home ? null : <Roles detail={detail} />}
      {handsOver || closes ? (
        <div className="border-border-light flex flex-wrap gap-2 border-t pt-4">
          {handsOver ? (
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              onClick={() => setDoing('hand-over')}
            >
              {localize('com_teams_hand_over')}
            </Button>
          ) : null}
          {closes ? (
            <Button
              type="button"
              variant="reject"
              className="max-md:min-h-11"
              onClick={() => setDoing('close')}
            >
              {localize('com_teams_close')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {doing === 'hand-over' && me ? (
        <HandOverDialog detail={detail} me={me} onClose={() => setDoing(null)} />
      ) : null}
      {doing === 'close' ? (
        <CloseTeamDialog detail={detail} onClose={() => setDoing(null)} />
      ) : null}
    </div>
  );
}
