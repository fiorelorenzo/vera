/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Teams as the head answers them (`/api/tenant/teams`). Where the installation has none the whole base answers 404, which is
 * read as an answer (`null`), so it is asked once and nothing about teams is drawn. None of these reads holds the app's first
 * screen (`components/Boot/useFirstBatch`).
 */
import { useCallback } from 'react';
import { apiBaseUrl, request, ResourceType } from 'librechat-data-provider';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

export type TeamRole = { key: string; name: string | null; builtIn: boolean; can: string[] };

export type Team = {
  id: string;
  /** `home` is the installation's own team: read only here. */
  kind: 'home' | 'made';
  name: string;
  /** The signed-in person's permissions in it, and their role keys. */
  can: string[];
  roles: string[];
  people: number;
};

export type TeamPerson = {
  userId: string;
  name: string;
  email: string;
  roles: string[];
  joinedAt: string | null;
  you: boolean;
  /** What the team is given opens nothing to this account (access ended, a person account). */
  shut?: boolean;
};

export type TeamInvite = {
  id: string;
  email: string;
  roles: string[];
  invitedBy: { name: string; email: string } | null;
  sentAt: string;
  endsAt: string;
};

export type MayInvite = 'nobody' | 'accounts' | 'anybody';
/** What a team owns, by kind: `project`, `artifact`, `agent`, `connection`, `memory`. */
export type TeamOwned = { kind: string; count: number };
/** A role as an invitation names it, to somebody who cannot read the team's roles yet. */
export type InvitedRole = { key: string; name: string | null };

export type TeamDetail = {
  team: Team;
  roles: TeamRole[];
  people: TeamPerson[];
  /** Somebody listed can open nothing and the person is not told who, so nothing is counted from the list. */
  uncounted?: boolean;
  invitations: TeamInvite[];
  mayInvite: MayInvite;
  owns: TeamOwned[];
};

export type TeamList = { teams: Team[]; mayMake: boolean };

/** An invitation waiting for the signed-in person's answer. */
export type WaitingInvitation = {
  id: string;
  team: { id: string; name: string };
  /** How many people are in the team. */
  people: number;
  from: { name: string; email: string } | null;
  roles: InvitedRole[];
  endsAt: string;
};

export const TEAMS_KEY = ['tenant-teams'] as const;
export const teamKey = (teamId: string) => [...TEAMS_KEY, 'team', teamId] as const;
export const TEAM_INVITATIONS_KEY = [...TEAMS_KEY, 'invitations'] as const;

/** How long what was read stands: a team changes rarely, and one's own changes here refresh it at once. */
const STALE_MS = 5 * 60_000;

type Refused = {
  response?: { status?: number; data?: { code?: string }; headers?: Record<string, string> };
};

export const teamErrorStatus = (error: unknown): number | undefined =>
  (error as Refused | null)?.response?.status;

/** The code a refused call answers, or `failed`. */
export function teamErrorCode(error: unknown): string {
  const code = (error as Refused | null)?.response?.data?.code;
  return typeof code === 'string' ? code : 'failed';
}

/** Seconds a `429` asks to wait, or null where it does not say. */
export function retryAfterSeconds(error: unknown): number | null {
  const header = (error as Refused | null)?.response?.headers?.['retry-after'];
  const seconds = header == null ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : null;
}

const url = (path = '') => `${apiBaseUrl()}/api/tenant/teams${path}`;

export const teamsApi = {
  create: (name: string) => request.post(url(), { name }) as Promise<{ team: Team }>,
  rename: (teamId: string, name: string) =>
    request.patch(url(`/${teamId}`), { name }) as Promise<{ team: Team }>,
  close: (teamId: string, name: string) =>
    request.post(url(`/${teamId}/close`), { name }) as Promise<{ moved: TeamOwned[] }>,
  addRole: (teamId: string, role: { name: string; can: string[] }) =>
    request.post(url(`/${teamId}/roles`), role) as Promise<{ role: TeamRole }>,
  changeRole: (teamId: string, key: string, change: { name?: string; can?: string[] }) =>
    request.patch(url(`/${teamId}/roles/${key}`), change) as Promise<{ role: TeamRole }>,
  removeRole: (teamId: string, key: string) =>
    request.delete(url(`/${teamId}/roles/${key}`)) as Promise<void>,
  setRoles: (teamId: string, userId: string, roles: string[]) =>
    request.put(url(`/${teamId}/members/${userId}`), { roles }) as Promise<{ person: TeamPerson }>,
  removePerson: (teamId: string, userId: string) =>
    request.delete(url(`/${teamId}/members/${userId}`)) as Promise<void>,
  invite: (teamId: string, email: string, roles: string[]) =>
    request.post(url(`/${teamId}/invitations`), { email, roles }) as Promise<{
      invitation: TeamInvite;
    }>,
  cancelInvite: (teamId: string, invitationId: string) =>
    request.delete(url(`/${teamId}/invitations/${invitationId}`)) as Promise<void>,
  accept: (invitationId: string) =>
    request.post(url(`/invitations/${invitationId}/accept`), {}) as Promise<{ team: Team }>,
  decline: (invitationId: string) =>
    request.post(url(`/invitations/${invitationId}/decline`), {}) as Promise<void>,
};

async function readTeams(): Promise<TeamList | null> {
  try {
    return await request.get<TeamList>(url());
  } catch (error) {
    const status = teamErrorStatus(error);
    /* No teams on this installation, or an account that reaches none of it (a guest). */
    if (status === 404 || status === 403) {
      return null;
    }
    throw error;
  }
}

/** An installation that answered it has no teams is not asked again for as long as the page lives. */
const unlessNone = (query: { state: { data?: unknown } }) => query.state.data !== null;

/** The one read of the list, shared by every place that draws from it; `null` where the installation has no teams. */
function useTeamsQuery() {
  return useQuery<TeamList | null>(TEAMS_KEY, readTeams, {
    staleTime: STALE_MS,
    retry: false,
    retryOnMount: false,
    refetchOnMount: unlessNone,
    refetchOnWindowFocus: unlessNone,
    refetchOnReconnect: unlessNone,
  });
}

/**
 * The person's teams, or undefined while they are not known, where the installation has none and where they could not be
 * read: in all three nothing about teams is shown.
 */
export function useTeams(): TeamList | undefined {
  const query = useTeamsQuery();
  return query.isError ? undefined : (query.data ?? undefined);
}

/** Whether the installation is known to have no teams, so a team's address is no page at all. */
export function useTeamsOff(): boolean {
  return useTeamsQuery().data === null;
}

const readTeam = (teamId: string) => request.get<TeamDetail>(url(`/${teamId}`));

export function useTeam(teamId: string) {
  return useQuery<TeamDetail>(teamKey(teamId), () => readTeam(teamId), {
    retry: false,
  });
}

/**
 * Who each of `teamIds` opens a thing to, as far as the person may read it: absent while unread, for a team they are not in, and
 * where the list read is shorter than the team, which nothing can be counted from.
 */
export function useTeamPeople(teamIds: string[]): Map<string, Set<string>> {
  const results = useQueries({
    queries: teamIds.map((teamId) => ({
      queryKey: teamKey(teamId),
      queryFn: () => readTeam(teamId),
      staleTime: STALE_MS,
      retry: false,
    })),
  });
  const people = new Map<string, Set<string>>();
  results.forEach(({ data }, index) => {
    if (data != null && data.uncounted !== true && data.people.length >= data.team.people) {
      const reached = data.people.filter((person) => person.shut !== true);
      people.set(teamIds[index], new Set(reached.map((person) => person.userId)));
    }
  });
  return people;
}

/**
 * The teams a member may take a project or a chat out of: asked only of one shared with them, once `ask` is set, and only where
 * one of their teams lets them take things out, which `mayTake` says without asking about the thing.
 */
/** A team the person may take a thing out of; `returnsTo` where that team owns it: who it goes back to. */
export type TakeableTeam = { id: string; name: string; returnsTo?: string };

export function useTakeableTeams(
  resourceType: ResourceType.PROJECT | ResourceType.SHARED_LINK,
  resourceId: string,
  ask: boolean,
) {
  const list = useTeams();
  const mayTake = list?.teams.some((team) => team.can.includes('content.take')) === true;
  const query = useQuery<{ teams: TakeableTeam[] }>(
    [...TEAMS_KEY, 'takeable', resourceType, resourceId],
    () =>
      request.get<{ teams: TakeableTeam[] }>(
        `${apiBaseUrl()}/api/permissions/${resourceType}/${resourceId}/teams`,
      ),
    { enabled: ask && mayTake, retry: false, staleTime: STALE_MS },
  );
  const teams = ask && mayTake && !query.isError ? (query.data?.teams ?? []) : [];
  return { mayTake, teams, loading: ask && mayTake && query.isLoading };
}

/** What waits for the signed-in person's answer; asked only where the installation has teams. */
export function useTeamInvitations(): WaitingInvitation[] {
  const teams = useTeams();
  const query = useQuery<{ invitations: WaitingInvitation[] }>(
    TEAM_INVITATIONS_KEY,
    () => request.get<{ invitations: WaitingInvitation[] }>(url('/invitations')),
    { enabled: teams != null, staleTime: STALE_MS, retry: false, retryOnMount: false },
  );
  return teams != null && !query.isError ? (query.data?.invitations ?? []) : [];
}

/** Reads again every team read on screen: the list, the open team and the waiting invitations. */
export function useRefreshTeams() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries(TEAMS_KEY), [client]);
}

/**
 * Reads again the list alone. For a team found gone: invalidating its own read too would put it back to loading and ask for
 * it for ever.
 */
export function useRefreshTeamList() {
  const client = useQueryClient();
  return useCallback(
    () => client.invalidateQueries({ queryKey: TEAMS_KEY, exact: true }),
    [client],
  );
}

/** One write of the teams; whatever it answers, what is on screen is read again. */
export function useTeamWrite<TResult, TVariables = void>(
  write: (variables: TVariables) => Promise<TResult>,
  /** `onSuccess` runs before the reads: what the write removes is still on screen, so what asked for it is too. */
  { onSuccess }: { onSuccess?: () => void } = {},
) {
  const refresh = useRefreshTeams();
  return useMutation<TResult, unknown, TVariables>(write, { onSuccess, onSettled: refresh });
}

/**
 * After leaving or closing a team: its page is forgotten rather than read again (the head would answer 404 to the page that is
 * about to be left), and the list is read again.
 */
export function useForgetTeam() {
  const client = useQueryClient();
  return useCallback(
    (teamId: string) => {
      client.removeQueries(teamKey(teamId));
      void client.invalidateQueries({ queryKey: TEAMS_KEY, exact: true });
    },
    [client],
  );
}

/** One thing a team was given, as its page lists it. */
export type TeamThing = {
  kind: 'project' | 'chat';
  id: string;
  name: string;
  /** Absent for an account that cannot open it. */
  path?: string;
  from: string;
  mine: boolean;
  mayTake: boolean;
  /** A project the team owns: taken out, it stops being the team's. */
  owned?: true;
  /** Of an owned project that may be taken out: who it would go back to, empty where no name is known. */
  returnsTo?: string;
};

export const teamThingsKey = (teamId: string) => [...TEAMS_KEY, 'things', teamId] as const;

export function useTeamThings(teamId: string) {
  return useQuery<TeamThing[]>(
    teamThingsKey(teamId),
    async () => (await request.get<{ things: TeamThing[] }>(url(`/${teamId}/things`))).things,
    { retry: false },
  );
}
