/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * `/api/tenant/teams`: making teams, their roles and who is in them. Every answer is for the signed-in account: a team they are
 * not in, a closed one and an id of nothing are the same 404. The installation's own team is read only, its people and roles
 * being the tenant file's. Who may make a team at all is the installation's answer (`mayMake`), asked at the act.
 */
import { randomBytes } from 'node:crypto';
import { isOutsiderRole, SystemRoles } from 'librechat-data-provider';
import { logger, installationWork } from '@librechat/data-schemas';
import type {
  IUser,
  AuditMetadata,
  TeamRole,
  TeamRecord,
  TeamMethods,
  MembershipRecord,
} from '@librechat/data-schemas';
import type { Response } from 'express';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types/http';
import type { TeamPermission, TeamRoleView } from '@librechat/data-schemas';
import type { TeamHolding } from './teamHoldings';
import type { ListTeamThings } from './teamThings';
import type { ShareContentPreflight } from '~/shared-links/protection';
import type { TeamInvites } from './teamInvites';
import type { InviteLimit } from './teamInviteLimit';
import { createAdminAuditEmitter } from '~/admin/audit';
import { covers, teamPermissions, teamRolesOf, TEAM_PERMISSIONS } from '@librechat/data-schemas';

const NAME_MAX = 60;
const ROLE_NAME_MAX = 40;
/** The roles of its own a team may have, beside the built-in ones. */
const ROLES_MAX = 20;
/** The people of the installation's own team listed at once. */
const HOME_PEOPLE_MAX = 1000;

/** How far the installation lets the person invite, from the team they are asking about. */
export type InviteReach = 'nobody' | 'accounts' | 'anybody';

export interface TeamsDeps
  extends Pick<
    TeamMethods,
    | 'findHomeTeam'
    | 'findTeam'
    | 'findClosedTeam'
    | 'createTeam'
    | 'renameTeam'
    | 'setTeamRoles'
    | 'closeTeam'
    | 'listTeamMembers'
    | 'findMembershipsOfUser'
    | 'findMembership'
    | 'setMembershipRoles'
    | 'removeMembership'
    | 'restoreMembership'
  > {
  findUsers: (
    filter: object,
    fields: string,
    options?: { limit?: number; sort?: Record<string, 1> },
  ) => Promise<IUser[]>;
  countUsers: (filter: object) => Promise<number>;
  mayMake: (user: IUser) => Promise<boolean>;
  inviteReach: (user: IUser) => InviteReach;
  homeName: (user: IUser) => string;
  holdings: TeamHolding[];
  /** What came to the team from somebody who is no longer in it passes to whoever runs the team. Safe to run again. */
  handOnTeamThings: (teamId: string, userId: string) => Promise<unknown>;
  /** What a team was given, as the asker may see it (`teamThings.ts`). */
  things: ListTeamThings;
  /** The view's content policy on a chat's title, for the request: a title it refuses is not listed. */
  titlePreflight: (req: ServerRequest) => ShareContentPreflight | undefined;
  invites: TeamInvites;
  inviteLimit: InviteLimit;
  mailOn: () => boolean;
  recordAuditEntry?: RecordAuditEntry;
  auditFailClosed?: boolean;
}

export interface TeamView {
  id: string;
  kind: 'home' | 'made';
  name: string;
  can: TeamPermission[];
  roles: string[];
  people: number;
}

/** A refusal with the status and code the routes' shape names. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
const refuse = (status: number, code: string): never => {
  throw new Refusal(status, code);
};

/** The signed-in request, with the path's ids and whatever body came. */
type TeamRequest = ServerRequest & {
  params: Partial<Record<'teamId' | 'key' | 'userId' | 'invitationId', string>>;
  body?: { name?: unknown; can?: unknown; roles?: unknown; email?: unknown };
};
type Handler = (req: TeamRequest, res: Response) => Promise<unknown>;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
/** An id of a row, else one of nothing, so a malformed one is answered like a missing one. */
const idFrom = (value: string | undefined): string =>
  /^[0-9a-f]{24}$/i.test(value ?? '') ? String(value) : '0'.repeat(24);
/* An account whose access ended is none of the installation's people any more. */
type PersonView = {
  userId: string;
  name: string;
  email: string;
  roles: string[];
  joinedAt: Date | null;
  you: boolean;
  shut?: boolean;
};

const PEOPLE_OF_HOME = {
  role: { $nin: [SystemRoles.GUEST, SystemRoles.PERSON] },
  accessEndedAt: null,
};
/** Whether what a team is given opens nothing to this account: access ended, a guest's days run out, or a person account. */
const opensNothing = (account: IUser): boolean =>
  account.accessEndedAt != null ||
  account.role === SystemRoles.PERSON ||
  (account.guestExpiresAt != null && account.guestExpiresAt.getTime() <= Date.now());
const userIdOf = (user: IUser): string => String(user._id ?? user.id);
const owns = (member: MembershipRecord): boolean => member.roles.includes('owner');

function nameFrom(value: unknown, max: number): string {
  const name = typeof value === 'string' ? value.trim() : '';
  return name === '' || name.length > max ? refuse(400, 'invalid') : name;
}

function permissionsFrom(value: unknown): TeamPermission[] {
  if (
    !Array.isArray(value) ||
    !value.every((each) => TEAM_PERMISSIONS.includes(each as TeamPermission))
  ) {
    return refuse(400, 'invalid');
  }
  return TEAM_PERMISSIONS.filter((permission) => value.includes(permission));
}

export type TeamsHandlers = Record<
  | 'list'
  | 'create'
  | 'read'
  | 'things'
  | 'rename'
  | 'close'
  | 'addRole'
  | 'changeRole'
  | 'dropRole'
  | 'setMember'
  | 'removeMember'
  | 'invite'
  | 'cancelInvite'
  | 'myInvites'
  | 'accept'
  | 'decline',
  Handler
>;

export function createTeamsHandlers(deps: TeamsDeps): TeamsHandlers {
  const emit = createAdminAuditEmitter({
    recordAuditEntry: deps.recordAuditEntry,
    failClosed: deps.auditFailClosed,
    logPrefix: '[tenant/teams]',
  });

  const audit = (
    req: ServerRequest,
    action: Parameters<typeof emit>[1]['action'],
    team: TeamRecord,
    metadata: AuditMetadata = {},
  ) =>
    emit(req, {
      action,
      severity: 'warning',
      target: { type: 'group', id: String(team._id), name: team.name ?? '' },
      metadata,
    });

  const handle =
    (run: Handler): Handler =>
    async (req, res) => {
      try {
        return await run(req, res);
      } catch (error) {
        if (error instanceof Refusal) {
          return res.status(error.status).json({ code: error.code, message: error.code });
        }
        logger.error('[tenant/teams] a request failed', error);
        return res.status(500).json({ code: 'failed', message: 'failed' });
      }
    };

  /** The team of the request as the signed-in person holds it. */
  async function held(req: TeamRequest, find = deps.findTeam) {
    const user = req.user as IUser;
    const teamId = String(req.params.teamId);
    const team = await find(teamId);
    if (team == null) {
      return refuse(404, 'not_found');
    }
    if (team.kind === 'home') {
      return isOutsiderRole(user.role)
        ? refuse(404, 'not_found')
        : { user, team, teamId, keys: [] as string[], can: [] as TeamPermission[] };
    }
    const membership = await deps.findMembership(teamId, userIdOf(user));
    if (membership == null) {
      return refuse(404, 'not_found');
    }
    return {
      user,
      team,
      teamId,
      keys: membership.roles,
      can: teamPermissions(team.roles, membership.roles),
    };
  }

  /** A made team the person holds `permission` in; the installation's own is changed elsewhere. */
  async function changing(req: TeamRequest, permission?: TeamPermission, find = deps.findTeam) {
    const found = await held(req, find);
    if (found.team.kind === 'home') {
      return refuse(409, 'home_team');
    }
    if (permission !== undefined && !found.can.includes(permission)) {
      return refuse(403, 'not_permitted');
    }
    return found;
  }

  async function viewOf(user: IUser, team: TeamRecord, keys: string[]): Promise<TeamView> {
    const home = team.kind === 'home';
    return {
      id: String(team._id),
      kind: team.kind,
      name: home ? deps.homeName(user) : (team.name ?? ''),
      can: home ? [] : teamPermissions(team.roles, keys),
      roles: keys,
      people: home
        ? await installationWork('directory', () => deps.countUsers(PEOPLE_OF_HOME))
        : (await deps.listTeamMembers(String(team._id))).length,
    };
  }

  /** `shut` marks the members what the team is given opens nothing to: said only to whoever may add to it or manage it. */
  async function peopleOf(user: IUser, team: TeamRecord): Promise<PersonView[]> {
    const you = userIdOf(user);
    if (team.kind === 'home') {
      const accounts = await installationWork('directory', () =>
        deps.findUsers(PEOPLE_OF_HOME, 'name email', {
          limit: HOME_PEOPLE_MAX,
          sort: { name: 1 },
        }),
      );
      return accounts.map((account) => ({
        userId: userIdOf(account),
        name: account.name ?? '',
        email: account.email,
        roles: [] as string[],
        joinedAt: null,
        you: userIdOf(account) === you,
      }));
    }
    const members = await deps.listTeamMembers(String(team._id));
    const accounts = await installationWork('directory', () =>
      deps.findUsers(
        { _id: { $in: members.map((member) => member.userId) } },
        'name email role accessEndedAt guestExpiresAt',
      ),
    );
    const byId = new Map(accounts.map((account) => [userIdOf(account), account]));
    return members.map((member) => {
      const account = byId.get(String(member.userId));
      return {
        userId: String(member.userId),
        name: account?.name ?? '',
        email: account?.email ?? '',
        roles: member.roles,
        joinedAt: member.joinedAt,
        you: String(member.userId) === you,
        /* Still a member, so that the team's page can remove them; never counted among who sees a thing. */
        ...(account == null || opensNothing(account) ? { shut: true } : {}),
      };
    });
  }

  const list: Handler = async (req, res) => {
    const user = req.user as IUser;
    const teams: TeamView[] = [];
    const home = isOutsiderRole(user.role) ? null : await deps.findHomeTeam();
    if (home != null) {
      teams.push(await viewOf(user, home, []));
    }
    for (const membership of await deps.findMembershipsOfUser(userIdOf(user))) {
      const team = await deps.findTeam(String(membership.teamId));
      if (team != null) {
        teams.push(await viewOf(user, team, membership.roles));
      }
    }
    return res.json({ teams, mayMake: await deps.mayMake(user) });
  };

  const create: Handler = async (req, res) => {
    const user = req.user as IUser;
    const name = nameFrom(req.body?.name, NAME_MAX);
    if (!(await deps.mayMake(user))) {
      const inOne =
        !isOutsiderRole(user.role) || (await deps.findMembershipsOfUser(userIdOf(user))).length > 0;
      return refuse(inOne ? 409 : 403, inOne ? 'one_team_only' : 'not_allowed');
    }
    const team = await deps.createTeam(name, userIdOf(user));
    await audit(req, 'team.created', team);
    return res.status(201).json({ team: await viewOf(user, team, ['owner']) });
  };

  const read: Handler = async (req, res) => {
    const { user, team, teamId, keys, can } = await held(req);
    const manages = can.includes('members');
    const owned = can.includes('close')
      ? await Promise.all(
          deps.holdings.map(async (holding) => ({
            kind: holding.kind,
            count: await holding.count(teamId),
          })),
        )
      : [];
    const people = await peopleOf(user, team);
    const tells = manages || can.includes('content.add');
    return res.json({
      team: await viewOf(user, team, keys),
      roles: team.kind === 'home' ? ([] as TeamRoleView[]) : teamRolesOf(team.roles),
      people: tells ? people : people.map(({ shut: _shut, ...person }) => person),
      ...(!tells && people.some((person) => person.shut) ? { uncounted: true } : {}),
      invitations: manages ? await deps.invites.list(teamId) : [],
      mayInvite: manages ? deps.inviteReach(user) : 'nobody',
      owns: owned.filter((each) => each.count > 0),
    });
  };

  /** What the team was given: to its members alone, as `held` judges. */
  const things: Handler = async (req, res) => {
    const { user, teamId, can } = await held(req);
    return res.json({
      things: await deps.things(
        { id: userIdOf(user), role: user.role },
        teamId,
        can.includes('content.take'),
        deps.titlePreflight(req),
      ),
    });
  };

  const rename: Handler = async (req, res) => {
    const { user, team, teamId, keys } = await changing(req, 'settings');
    const name = nameFrom(req.body?.name, NAME_MAX);
    await deps.renameTeam(teamId, name);
    await audit(req, 'team.updated', { ...team, name }, { before: team.name ?? '' });
    return res.json({ team: await viewOf(user, { ...team, name }, keys) });
  };

  const close: Handler = async (req, res) => {
    /* A close that stopped after the team was closed is asked again, by whoever may close: its memberships are still there. */
    const { user, team, teamId } = await changing(
      req,
      'close',
      async (id) => (await deps.findTeam(id)) ?? deps.findClosedTeam(id),
    );
    if (nameFrom(req.body?.name, NAME_MAX) !== team.name) {
      return refuse(400, 'name_mismatch');
    }
    const counts = new Map<string, number>();
    const move = async () => {
      for (const holding of deps.holdings) {
        const count = await holding.move(teamId, userIdOf(user));
        if (count > 0) {
          counts.set(holding.kind, (counts.get(holding.kind) ?? 0) + count);
        }
      }
    };
    try {
      await move();
      await deps.invites.forget(teamId);
      /* And again once it is closed: what was given while the first ran is nobody's otherwise. */
      await deps.closeTeam(teamId, move);
    } catch (error) {
      logger.error(`[tenant/teams] what team ${teamId} owns could not be handed over`, error);
      return refuse(500, 'close_failed');
    }
    const moved = [...counts].map(([kind, count]) => ({ kind, count }));
    await audit(req, 'team.closed', team, {
      moved: moved.map((each) => `${each.kind}:${each.count}`).join(),
    });
    return res.json({ moved });
  };

  const roleNameFree = (team: TeamRecord, name: string, but?: string): boolean => {
    const wanted = name.toLowerCase();
    return !teamRolesOf(team.roles).some(
      (role) => role.key !== but && (role.name ?? role.key).toLowerCase() === wanted,
    );
  };

  const addRole: Handler = async (req, res) => {
    const { team, teamId, can } = await changing(req, 'roles');
    const name = nameFrom(req.body?.name, ROLE_NAME_MAX);
    const asked = permissionsFrom(req.body?.can);
    if (!covers(can, asked)) {
      return refuse(403, 'beyond_own');
    }
    if (!roleNameFree(team, name)) {
      return refuse(409, 'name_taken');
    }
    const stored = team.roles ?? [];
    if (teamRolesOf(stored).filter((each) => !each.builtIn).length >= ROLES_MAX) {
      return refuse(409, 'too_many');
    }
    const role: TeamRole = { key: `r_${randomBytes(8).toString('hex')}`, name, can: asked };
    await deps.setTeamRoles(teamId, [...stored, role]);
    await audit(req, 'team.role_changed', team, { role: role.key, can: asked.join() });
    return res.status(201).json({ role: { ...role, builtIn: false } });
  };

  /** The role of the request, one the person may change. */
  const roleOf = (team: TeamRecord, key: string, can: TeamPermission[]): TeamRoleView => {
    const role = teamRolesOf(team.roles).find((each) => each.key === key);
    if (role === undefined) {
      return refuse(404, 'not_found');
    }
    if (role.key === 'owner') {
      return refuse(409, 'built_in');
    }
    return covers(can, role.can) ? role : refuse(403, 'beyond_own');
  };

  const changeRole: Handler = async (req, res) => {
    const { team, teamId, can } = await changing(req, 'roles');
    const role = roleOf(team, String(req.params.key), can);
    const renamed = req.body?.name;
    if (renamed !== undefined && role.builtIn) {
      return refuse(409, 'built_in');
    }
    const name = renamed === undefined ? role.name : nameFrom(renamed, ROLE_NAME_MAX);
    const asked = req.body?.can === undefined ? role.can : permissionsFrom(req.body.can);
    if (!covers(can, asked)) {
      return refuse(403, 'beyond_own');
    }
    if (renamed !== undefined && !roleNameFree(team, name as string, role.key)) {
      return refuse(409, 'name_taken');
    }
    const next: TeamRole = { key: role.key, name: name ?? '', can: asked };
    const stored = team.roles ?? [];
    await deps.setTeamRoles(
      teamId,
      stored.some((each) => each.key === role.key)
        ? stored.map((each) => (each.key === role.key ? next : each))
        : [...stored, next],
    );
    await audit(req, 'team.role_changed', team, { role: role.key, can: asked.join() });
    return res.json({ role: { ...role, name, can: asked } });
  };

  const dropRole: Handler = async (req, res) => {
    const { team, teamId, can } = await changing(req, 'roles');
    const role = roleOf(team, String(req.params.key), can);
    if (role.builtIn) {
      return refuse(409, 'built_in');
    }
    const carried = [
      ...(await deps.listTeamMembers(teamId)),
      /* a pending invitation gives the role to whoever accepts it */
      ...(await deps.invites.list(teamId)),
    ];
    if (carried.some((each) => each.roles.includes(role.key))) {
      return refuse(409, 'role_held');
    }
    await deps.setTeamRoles(
      teamId,
      (team.roles ?? []).filter((each) => each.key !== role.key),
    );
    await audit(req, 'team.role_changed', team, { role: role.key, removed: true });
    return res.status(204).end();
  };

  /**
   * Writes a change that may take an owner away, and undoes it when the team is left with none. Checked after the write, so two
   * owners leaving at once are both refused and neither leaves a team nobody owns.
   */
  async function keepingAnOwner(
    teamId: string,
    write: () => Promise<void>,
    undo: () => Promise<void>,
  ): Promise<void> {
    await write();
    if (!(await deps.listTeamMembers(teamId)).some(owns)) {
      await undo();
      refuse(409, 'last_owner');
    }
  }

  const setMember: Handler = async (req, res) => {
    const { user, team, teamId, can } = await changing(req, 'roles');
    const userId = String(req.params.userId);
    const asked: unknown = req.body?.roles;
    if (
      !Array.isArray(asked) ||
      asked.length === 0 ||
      !asked.every((key) => typeof key === 'string')
    ) {
      return refuse(400, 'invalid');
    }
    const keys = [...new Set(asked as string[])];
    const known = teamRolesOf(team.roles).map((role) => role.key);
    if (!keys.every((key) => known.includes(key))) {
      return refuse(409, 'unknown_role');
    }
    const target = await deps.findMembership(teamId, userId);
    if (target == null) {
      return refuse(404, 'not_found');
    }
    const touched = [
      ...teamPermissions(team.roles, target.roles),
      ...teamPermissions(team.roles, keys),
    ];
    if (!covers(can, touched)) {
      return refuse(403, 'beyond_own');
    }
    await keepingAnOwner(
      teamId,
      () => deps.setMembershipRoles(teamId, userId, keys),
      () => deps.setMembershipRoles(teamId, userId, target.roles),
    );
    await audit(req, 'team.member_changed', team, { userId, roles: keys.join() });
    const person = (await peopleOf(user, team)).find((each) => each.userId === userId);
    return res.json({ person });
  };

  const removeMember: Handler = async (req, res) => {
    const { user, team, teamId, can } = await changing(req);
    const userId = String(req.params.userId);
    const leaving = userId === userIdOf(user);
    if (!leaving && !can.includes('members')) {
      return refuse(403, 'not_permitted');
    }
    const target = await deps.findMembership(teamId, userId);
    if (target == null) {
      /* A removal asked again finishes one that stopped after the membership went. */
      await deps.handOnTeamThings(teamId, userId);
      return refuse(404, 'not_found');
    }
    if (!leaving && !covers(can, teamPermissions(team.roles, target.roles))) {
      return refuse(403, 'beyond_own');
    }
    /* Asked before anything moves: the last owner stays, and so does what came from them. */
    if (owns(target)) {
      const others = (await deps.listTeamMembers(teamId)).filter(
        (member) => String(member.userId) !== userId,
      );
      if (!others.some(owns)) {
        return refuse(409, 'last_owner');
      }
    }
    /*
     * What came from them passes on while they are still in the team, so that a removal which stops here is asked again by
     * the same person, their own leaving included.
     */
    await deps.handOnTeamThings(teamId, userId);
    await keepingAnOwner(
      teamId,
      () => deps.removeMembership(teamId, userId),
      () => deps.restoreMembership(target),
    );
    /* And once more for what was handed to them meanwhile: best effort, since a take-out never returns to a leaver. */
    await deps
      .handOnTeamThings(teamId, userId)
      .catch((error) =>
        logger.error(`[tenant/teams] not handed on after leaving ${teamId}`, error),
      );
    await deps.invites.forgetFrom(teamId, userId);
    await audit(req, 'team.member_removed', team, { userId, left: leaving });
    return res.status(204).end();
  };

  const invite: Handler = async (req, res) => {
    const { user, team, can } = await changing(req, 'members');
    if (deps.inviteReach(user) === 'nobody') {
      return refuse(403, 'invite_not_allowed');
    }
    if (!deps.mailOn()) {
      return refuse(409, 'mail_off');
    }
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const asked: unknown = req.body?.roles ?? ['member'];
    if (!EMAIL.test(email) || !Array.isArray(asked) || asked.length === 0) {
      return refuse(400, 'invalid');
    }
    const known = teamRolesOf(team.roles).map((role) => role.key);
    if (!asked.every((key) => typeof key === 'string' && known.includes(key))) {
      return refuse(409, 'unknown_role');
    }
    const roles = [...new Set(asked as string[])];
    if (!covers(can, teamPermissions(team.roles, roles))) {
      return refuse(403, 'beyond_own');
    }
    /* Asked of the members, never of the address: whether it has an account is not for the inviter to learn. */
    if ((await peopleOf(user, team)).some((person) => person.email.toLowerCase() === email)) {
      return refuse(409, 'already_member');
    }
    const wait = deps.inviteLimit(userIdOf(user));
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      return refuse(429, 'rate');
    }
    const invitation = await deps.invites.put({ team, inviter: user, email, roles });
    await audit(req, 'team.member_changed', team, { invited: email, roles: roles.join() });
    return res.status(201).json({ invitation });
  };

  const cancelInvite: Handler = async (req, res) => {
    const { teamId } = await changing(req, 'members');
    await deps.invites.cancel(teamId, idFrom(req.params.invitationId));
    return res.status(204).end();
  };

  const myInvites: Handler = async (req, res) =>
    res.json({ invitations: await deps.invites.mine(req.user as IUser) });

  const accept: Handler = async (req, res) => {
    const user = req.user as IUser;
    const result = await deps.invites.accept(user, idFrom(req.params.invitationId));
    if (!result.ok) {
      return refuse(result.status, result.code);
    }
    await audit(req, 'team.member_changed', result.team, { userId: userIdOf(user), joined: true });
    return res.json({ team: await viewOf(user, result.team, result.roles) });
  };

  const decline: Handler = async (req, res) => {
    await deps.invites.decline(req.user as IUser, idFrom(req.params.invitationId));
    return res.status(204).end();
  };

  return {
    things: handle(things),
    invite: handle(invite),
    cancelInvite: handle(cancelInvite),
    myInvites: handle(myInvites),
    accept: handle(accept),
    decline: handle(decline),
    list: handle(list),
    create: handle(create),
    read: handle(read),
    rename: handle(rename),
    close: handle(close),
    addRole: handle(addRole),
    changeRole: handle(changeRole),
    dropRole: handle(dropRole),
    setMember: handle(setMember),
    removeMember: handle(removeMember),
  };
}
