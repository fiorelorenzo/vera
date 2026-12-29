import { useState } from 'react';
import { Button } from '@librechat/client';
import { PrincipalType } from 'librechat-data-provider';
import type { AccessRoleIds, TPrincipal } from 'librechat-data-provider';
import type { Level } from './AudiencePeople';
import { useTeams, useTeamPeople } from '~/data-provider/Teams';
import { LevelSelect } from './AudiencePeople';
import TeamMark from '~/components/Teams/TeamMark';
import { useAuthContext, useLocalize } from '~/hooks';

export const isTeam = (principal: TPrincipal) => principal.type === PrincipalType.TEAM;

/** The teams a grant is held by that the next save takes it from. */
export function takenTeams(held: TPrincipal[], chosen: TPrincipal[]): TPrincipal[] {
  const kept = new Set(chosen.filter(isTeam).map((team) => team.id));
  return held.filter((share) => isTeam(share) && !kept.has(share.id));
}

/** The most lines said about who keeps seeing a thing: the rest is the same news. */
const LINES = 3;

/**
 * The person's teams as rows of the panel that says who sees a thing: each with what it may do, never found by searching. Under
 * them, what a change of them means: how many will see it, and who keeps seeing it another way. A team the thing is already
 * with is listed whatever the person may do in it, so that it can be taken back; where the installation has no teams and
 * nothing was ever given to one, nothing is drawn.
 */
export default function TeamAudience({
  held,
  chosen,
  levels,
  disabled,
  madeTeamStays = false,
  everyone = false,
  onSet,
  testId,
}: {
  /** What the server holds now, people and roles included. */
  held: TPrincipal[];
  /** What the next save would leave. */
  chosen: TPrincipal[];
  levels: Level[];
  disabled: boolean;
  /** Say that a project given to a made team stays the person's. */
  madeTeamStays?: boolean;
  /** Everyone has it, so no count of people says anything. */
  everyone?: boolean;
  /** `role` undefined takes the thing from the team. */
  onSet: (team: TPrincipal, role: AccessRoleIds | undefined) => void;
  testId: string;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const list = useTeams();
  const teams = list?.teams ?? [];
  const given = [...held, ...chosen].filter(isTeam);
  /* The installation's team takes anybody of it; a made team asks for the permission to put things in. */
  const offered = teams.filter((team) => team.kind === 'home' || team.can.includes('content.add'));
  const rows = new Map<string, { id: string; name: string; offered: boolean }>();
  for (const team of offered) {
    rows.set(team.id, { id: team.id, name: team.name, offered: true });
  }
  for (const share of given) {
    const id = String(share.id);
    if (!rows.has(id)) {
      rows.set(id, { id, name: share.name ?? '', offered: false });
    }
  }

  const selected = chosen.filter(isTeam).map((share) => String(share.id));
  const taken = takenTeams(held, chosen);
  const people = useTeamPeople(
    list == null ? [] : [...new Set([...selected, ...taken.map((share) => String(share.id))])],
  );
  if (rows.size === 0) {
    return null;
  }

  const nameOf = (id: string) => rows.get(id)?.name ?? '';
  const named = chosen.filter((share) => share.type === PrincipalType.USER);
  const chosenIds = new Set(named.map((share) => share.id));
  const removed = held.filter(
    (share) => share.type === PrincipalType.USER && !chosenIds.has(share.id),
  );
  const reachedBy = (userId: string) => selected.find((id) => people.get(id)?.has(userId));

  /* Said only where it is exact: every chosen team read, and no role, whose holders are not known here. */
  let count: number | null = null;
  if (
    !everyone &&
    selected.length > 0 &&
    selected.every((id) => people.has(id)) &&
    !chosen.some((share) => share.type === PrincipalType.ROLE)
  ) {
    const all = new Set(named.map((share) => String(share.id)));
    for (const id of selected) {
      people.get(id)?.forEach((userId) => all.add(userId));
    }
    all.delete(user?.id ?? '');
    count = all.size;
  }

  const stays: string[] = [];
  for (const person of removed) {
    const team = reachedBy(String(person.id));
    if (team != null) {
      stays.push(localize('com_audience_still_through', { name: person.name, team: nameOf(team) }));
    }
  }
  for (const team of taken) {
    for (const person of named) {
      const id = String(person.id);
      if (people.get(String(team.id))?.has(id) && reachedBy(id) == null) {
        stays.push(localize('com_audience_still_without', { name: person.name, team: team.name }));
      }
    }
  }
  const made = selected.some((id) => teams.some((team) => team.id === id && team.kind === 'made'));

  return (
    <div className="flex flex-col gap-1">
      <ul
        aria-label={localize('com_audience_teams')}
        data-testid={`${testId}-teams`}
        className="flex flex-col"
      >
        {[...rows.values()].map((row) => {
          const share = chosen.find((each) => isTeam(each) && each.id === row.id);
          const value = share?.accessRoleId;
          const size = teams.find((team) => team.id === row.id)?.people;
          return (
            <li
              key={row.id}
              data-testid={`${testId}-team-${row.id}`}
              className="border-border-light flex min-h-11 items-center gap-3 border-b py-1 last:border-b-0"
            >
              <TeamMark name={row.name} className="size-6" />
              <span className="min-w-0 flex-1">
                <span className="text-text-primary block truncate text-sm font-medium">
                  {row.name}
                </span>
                {size != null ? (
                  <span className="text-text-secondary block truncate text-xs">
                    {localize('com_teams_people_count', { count: size })}
                  </span>
                ) : null}
              </span>
              <LevelSelect
                none
                levels={row.offered ? levels : levels.filter((level) => level.id === value)}
                value={value}
                label={localize('com_audience_level', { name: row.name })}
                disabled={disabled}
                onChange={(role) =>
                  onSet(
                    { type: PrincipalType.TEAM, id: row.id, name: row.name } as TPrincipal,
                    role,
                  )
                }
                onRemove={() =>
                  onSet(
                    { type: PrincipalType.TEAM, id: row.id, name: row.name } as TPrincipal,
                    undefined,
                  )
                }
                testId={`${testId}-team-level-${row.id}`}
              />
            </li>
          );
        })}
      </ul>
      {count ? (
        <p data-testid={`${testId}-seen-by`} className="text-text-secondary text-xs">
          {localize('com_audience_seen_by', { count })}
        </p>
      ) : null}
      {stays.slice(0, LINES).map((line) => (
        <p key={line} data-testid={`${testId}-still`} className="text-text-secondary text-xs">
          {line}
        </p>
      ))}
      {madeTeamStays && made ? (
        <p data-testid={`${testId}-stays`} className="text-text-secondary text-xs">
          {localize('com_audience_team_stays')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The yes asked before a save takes a thing from a team, in the panel itself: a dialog over it would close it and drop what was
 * chosen. `ask(save)` saves at once where nothing is taken from a team.
 */
export function useTakeBackConfirm(taken: TPrincipal[], testId: string) {
  const localize = useLocalize();
  const [pending, setPending] = useState<(() => void) | null>(null);
  const team = taken.map((share) => share.name).join(', ');
  const ask = (save: () => void) => {
    if (taken.length === 0) {
      save();
      return;
    }
    setPending(() => save);
  };
  const confirm =
    pending != null && taken.length > 0 ? (
      <div role="group" data-testid={`${testId}-take`} className="flex flex-col gap-2">
        <p className="text-text-primary text-sm font-medium">
          {localize('com_audience_team_take_title', { team })}
        </p>
        <p className="text-text-secondary text-xs">
          {localize('com_audience_team_take_body', { team })}
        </p>
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => setPending(null)}
          >
            {localize('com_ui_cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            data-testid={`${testId}-take-confirm`}
            onClick={() => {
              setPending(null);
              pending();
            }}
          >
            {localize('com_audience_team_take')}
          </Button>
        </div>
      </div>
    ) : null;
  return { ask, confirm, cancel: () => setPending(null) };
}
