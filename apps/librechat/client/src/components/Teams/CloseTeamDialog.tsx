/**
 * TENANT-ONLY. Closing a team: who loses access, what it owns and becomes the owner's, what is disconnected and deleted, and
 * the team's name typed (`docs/develop/decisions.md`, "Closing a team gives its things to the owner who closes it").
 */
import { useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { Input, Label, useToastContext } from '@librechat/client';
import type { TeamDetail, TeamOwned } from '~/data-provider/Teams';
import { teamsApi, useForgetTeam, useRefreshTeams } from '~/data-provider/Teams';
import type { TranslationKeys } from '~/hooks';
import ConfirmDialog from './ConfirmDialog';
import useLang from '~/hooks/useLang';
import { useLocalize } from '~/hooks';
import { teamErrorKey } from './model';

const OWNED: Record<string, TranslationKeys> = {
  project: 'com_teams_owned_project',
  artifact: 'com_teams_owned_artifact',
  agent: 'com_teams_owned_agent',
  connection: 'com_teams_owned_connection',
  memory: 'com_teams_owned_memory',
};

/** What closing does with each kind: a connected account is disconnected, memory is deleted, anything else is handed over. */
const ENDS: Record<string, 'disconnected' | 'deleted'> = {
  connection: 'disconnected',
  memory: 'deleted',
};

/** "4 projects, 7 artifacts and 2 agents" for each thing closing does, empty where the team owns nothing of that sort. */
function useOwnedLists(owns: TeamOwned[]) {
  const localize = useLocalize();
  const lang = useLang();
  const list = (fate: 'disconnected' | 'deleted' | undefined) => {
    const parts = owns
      .filter((owned) => owned.count > 0 && ENDS[owned.kind] === fate)
      .map((owned) =>
        localize(Object.hasOwn(OWNED, owned.kind) ? OWNED[owned.kind] : 'com_teams_owned_rest', {
          count: owned.count,
        }),
      );
    return parts.length > 0 ? new Intl.ListFormat(lang, { type: 'conjunction' }).format(parts) : '';
  };
  return { kept: list(undefined), disconnected: list('disconnected'), deleted: list('deleted') };
}

export default function CloseTeamDialog({
  detail,
  onClose,
}: {
  detail: TeamDetail;
  onClose: () => void;
}) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const id = useId();
  const forget = useForgetTeam();
  const { showToast } = useToastContext();
  const { team, owns } = detail;
  const [typed, setTyped] = useState('');
  const owned = useOwnedLists(owns);
  const refresh = useRefreshTeams();
  const close = useMutation((name: string) => teamsApi.close(team.id, name), {
    /* Refused: the name or one's role may have changed under the dialog, so the team is read again. */
    onError: () => void refresh(),
    onSuccess: () => {
      forget(team.id);
      showToast({ message: localize('com_teams_closed', { team: team.name }), status: 'success' });
      navigate('/c/new', { replace: true });
    },
  });

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      destructive
      testId="team-close"
      title={localize('com_teams_close_title', { team: team.name })}
      confirmLabel={localize('com_teams_close')}
      busy={close.isLoading}
      disabled={typed.trim() !== team.name}
      error={close.error != null ? localize(teamErrorKey(close.error)) : null}
      onConfirm={() => close.mutate(typed.trim())}
    >
      <p>{localize('com_teams_close_people', { count: team.people })}</p>
      {owned.kept ? (
        <p className="border-border-light bg-surface-secondary text-text-primary rounded-lg border px-3 py-2">
          {localize('com_teams_close_owned', { list: owned.kept })}
        </p>
      ) : null}
      {owned.disconnected ? (
        <p>{localize('com_teams_close_disconnected', { list: owned.disconnected })}</p>
      ) : null}
      {owned.deleted ? <p>{localize('com_teams_close_deleted', { list: owned.deleted })}</p> : null}
      <div className="flex flex-col gap-2">
        <Label htmlFor={id} className="text-sm font-medium">
          {localize('com_teams_close_type', { team: team.name })}
        </Label>
        <Input
          id={id}
          value={typed}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setTyped(event.target.value)}
          className="w-full max-md:min-h-11"
        />
      </div>
    </ConfirmDialog>
  );
}
