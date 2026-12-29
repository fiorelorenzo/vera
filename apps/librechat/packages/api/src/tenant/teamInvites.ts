/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Invitations into a team, by mail alone. One is a row the team's page lists and a single-use token in that mail, for 7 days
 * and for its address only. A new address makes a person account; somebody with an account accepts signed in as it and is never
 * asked for a password. What the inviter may do is asked when the mail leaves and again when the invitation is used, so taking
 * the permission away stops the pending ones too. A cancelled, declined or replaced one stays, marked, until the token store
 * sweeps it at its end date: its link says it is over rather than that it never was.
 *
 * Nothing here tells the inviter whether an address has an account: the row is the same, and the mail is never waited for.
 */
import { createHash, randomBytes } from 'node:crypto';
import { SystemRoles } from 'librechat-data-provider';
import { logger, installationWork } from '@librechat/data-schemas';
import type { IUser, TeamMethods, TeamRecord } from '@librechat/data-schemas';
import { covers, teamPermissions, teamRolesOf } from '@librechat/data-schemas';

/** The `Token` type of a team invitation. */
export const TEAM_INVITE_TYPE = 'tenant_team';
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** A pending invitation as the token collection keeps it. */
export interface InviteRecord {
  _id: unknown;
  email: string;
  createdAt: Date;
  expiresAt: Date;
  metadata?: { teamId?: string; roles?: string; by?: string; ended?: boolean };
}

export interface TeamInvite {
  id: string;
  email: string;
  roles: string[];
  invitedBy: { name: string; email: string } | null;
  sentAt: Date;
  endsAt: Date;
}

export type InviteRefusal = { ok: false; status: number; code: string };
const refusal = (status: number, code: string): InviteRefusal => ({ ok: false, status, code });
const ENDED = refusal(410, 'ended');

export interface InviteMail {
  email: string;
  teamName: string;
  fromName: string;
  token: string;
  expiresAt: Date;
}

export interface TeamInvitesDeps
  extends Pick<
    TeamMethods,
    'findTeam' | 'findMembership' | 'addMembership' | 'removeMembership' | 'listTeamMembers'
  > {
  listTokens: (filter: object) => Promise<InviteRecord[]>;
  createToken: (record: object) => Promise<unknown>;
  claimToken: (filter: object) => Promise<InviteRecord | null>;
  deleteTokens: (filter: object) => Promise<unknown>;
  /** Marks every token of `filter` as over, leaving it to run out. */
  endTokens: (filter: object) => Promise<unknown>;
  /** Whether the tenant file lists the address: the installation's own invitation is its way in. */
  isListed: (email: string) => boolean;
  /** Whether an account is in more teams than it may be, asked after one was added. */
  inTooManyTeams: (userId: string) => Promise<boolean>;
  findUser: (filter: object, fields: string) => Promise<IUser | null>;
  findUsers: (filter: object, fields: string) => Promise<IUser[]>;
  /** Whether `person` may invite `address` into `team` now (the head's one answer to it). */
  mayInvite: (person: IUser, team: TeamRecord, address: string) => Promise<boolean>;
  /** Whether an account may be in one more team. */
  mayJoin: (person: IUser) => Promise<boolean>;
  mail: (invite: InviteMail) => Promise<unknown>;
  newId: () => unknown;
  /** A new person account of this address, with this password. */
  createPerson: (args: { email: string; name: string; password: string }) => Promise<IUser>;
  /** A guest's account made a person's, with the password they chose. */
  takeGuest: (userId: string, password: string) => Promise<void>;
  isAccessEnded: (account: IUser) => boolean;
  isErasing: (email: string) => Promise<boolean>;
  passwordsOn: () => boolean;
  passwordOk: (password: unknown) => password is string;
  now?: () => number;
}

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');
const rolesIn = (record: InviteRecord): string[] =>
  (record.metadata?.roles ?? '').split(',').filter(Boolean);
const addressOf = (value: string | undefined): string => (value ?? '').trim().toLowerCase();

/** A role an invitation gives, for the invited person, who cannot read the team yet; `name` is null for a built-in one. */
export interface InvitedRole {
  key: string;
  name: string | null;
}

/** A waiting invitation as the person it is for sees it. */
export interface OwnInvite {
  id: string;
  team: { id: string; name: string };
  /** How many are in the team. */
  people: number;
  roles: InvitedRole[];
  from: { name: string; email: string } | null;
  endsAt: Date;
}

export type InviteSeen =
  | InviteRefusal
  | {
      ok: true;
      kind: 'team';
      email: string;
      teamName: string;
      fromName: string;
      people: number;
      roles: InvitedRole[];
      hasAccount: boolean;
      /** The address holds a guest account, which this link would make a person's. */
      guest: boolean;
      passwords: boolean;
      expiresAt: Date;
    };

export interface TeamInvites {
  list: (teamId: string) => Promise<TeamInvite[]>;
  put: (args: {
    team: TeamRecord;
    inviter: IUser;
    email: string;
    roles: string[];
  }) => Promise<TeamInvite>;
  cancel: (teamId: string, id: string) => Promise<void>;
  forget: (teamId: string) => Promise<void>;
  /** Ends what somebody removed from the team had sent. */
  forgetFrom: (teamId: string, by: string) => Promise<void>;
  mine: (user: IUser) => Promise<OwnInvite[]>;
  accept: (
    user: IUser,
    id: string,
  ) => Promise<InviteRefusal | { ok: true; team: TeamRecord; roles: string[] }>;
  decline: (user: IUser, id: string) => Promise<void>;
  inspect: (token: unknown) => Promise<InviteSeen>;
  redeem: (args: {
    token: unknown;
    password: unknown;
    name: unknown;
  }) => Promise<InviteRefusal | { ok: true; kind: 'team'; userId: string; email: string }>;
  admits: (address: string) => Promise<boolean>;
}

export function createTeamInvites(deps: TeamInvitesDeps): TeamInvites {
  const now = deps.now ?? Date.now;
  const unexpired = (more: object = {}) => ({
    type: TEAM_INVITE_TYPE,
    expiresAt: { $gt: new Date(now()) },
    ...more,
  });
  const live = (more: object = {}) => unexpired({ 'metadata.ended': { $ne: true }, ...more });
  const end = async (filter: object): Promise<void> => {
    await deps.endTokens({ type: TEAM_INVITE_TYPE, ...filter });
  };

  /** Who invited, the team it is into and the roles, when all of it still holds for `address`; else null. */
  async function standing(record: InviteRecord) {
    if (record.metadata?.ended) {
      return null;
    }
    const team = await deps.findTeam(record.metadata?.teamId ?? '');
    const by = record.metadata?.by ?? '';
    const inviter =
      team &&
      (await installationWork('directory', () =>
        deps.findUser({ _id: by }, 'name email role tenantId accessEndedAt'),
      ));
    if (!team || !inviter || !(await deps.mayInvite(inviter, team, record.email))) {
      return null;
    }
    const held = (await deps.findMembership(String(team._id), by))?.roles ?? [];
    const known = rolesIn(record);
    const stillTheirs = covers(
      teamPermissions(team.roles, held),
      teamPermissions(team.roles, known),
    );
    return stillTheirs ? { team, inviter, roles: known.length > 0 ? known : ['member'] } : null;
  }

  /** The team as somebody invited into it is told of it: how many are in it and the roles they would hold. */
  async function offered(team: TeamRecord, keys: string[]) {
    const roles = teamRolesOf(team.roles)
      .filter((role) => keys.includes(role.key))
      .map(({ key, name }) => ({ key, name }));
    return { people: (await deps.listTeamMembers(String(team._id))).length, roles };
  }

  async function view(records: InviteRecord[]): Promise<TeamInvite[]> {
    const ids = records.map((record) => record.metadata?.by).filter(Boolean);
    const accounts = ids.length
      ? await installationWork('directory', () =>
          deps.findUsers({ _id: { $in: ids } }, 'name email'),
        )
      : [];
    const byId = new Map(accounts.map((account) => [String(account._id), account]));
    return records.map((record) => {
      const inviter = byId.get(record.metadata?.by ?? '');
      return {
        id: String(record._id),
        email: record.email,
        roles: rolesIn(record),
        invitedBy: inviter ? { name: inviter.name ?? '', email: inviter.email } : null,
        sentAt: record.createdAt,
        endsAt: record.expiresAt,
      };
    });
  }

  const list = async (teamId: string): Promise<TeamInvite[]> =>
    view(await deps.listTokens(live({ 'metadata.teamId': teamId })));

  /** Writes the invitation of `email`, stopping an earlier one into the same team, and mails it without being waited for. */
  async function put(args: {
    team: TeamRecord;
    inviter: IUser;
    email: string;
    roles: string[];
  }): Promise<TeamInvite> {
    const { team, inviter, email, roles } = args;
    const teamId = String(team._id);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now() + LIFETIME_MS);
    await end({ email, 'metadata.teamId': teamId });
    await deps.createToken({
      userId: deps.newId(),
      email,
      type: TEAM_INVITE_TYPE,
      token: hashOf(token),
      createdAt: new Date(now()),
      expiresAt,
      metadata: { teamId, roles: roles.join(), by: String(inviter._id) },
    });
    const deliver = async () => {
      if (await deps.mayInvite(inviter, team, email)) {
        await deps.mail({
          email,
          teamName: team.name ?? '',
          fromName: inviter.name ?? inviter.email,
          token,
          expiresAt,
        });
      }
    };
    void deliver().catch((error) =>
      logger.error(`[tenant/teams] an invitation into ${teamId} was not mailed`, error),
    );
    const [made] = await deps.listTokens({ token: hashOf(token) });
    return (await view([made]))[0];
  }

  const cancel = (teamId: string, id: string): Promise<void> =>
    end({ _id: id, 'metadata.teamId': teamId });

  const forget = (teamId: string): Promise<void> => end({ 'metadata.teamId': teamId });

  const forgetFrom = (teamId: string, by: string): Promise<void> =>
    end({ 'metadata.teamId': teamId, 'metadata.by': by });

  /** The invitations waiting for the signed-in account. */
  async function mine(user: IUser) {
    const records = await deps.listTokens(live({ email: addressOf(user.email) }));
    const shown = await view(records);
    const waiting = shown.map(async (invite, at) => {
      const team = (await standing(records[at]))?.team;
      return team
        ? {
            id: invite.id,
            team: { id: String(team._id), name: team.name ?? '' },
            ...(await offered(team, invite.roles)),
            from: invite.invitedBy,
            endsAt: invite.endsAt,
          }
        : null;
    });
    return (await Promise.all(waiting)).filter((invite): invite is OwnInvite => invite != null);
  }

  /**
   * Puts an account in the team, unless it is in it. False when that left it in more teams than it may be (two invitations
   * accepted at once): the new place is taken back.
   */
  async function join(team: TeamRecord, userId: string, roles: string[], by: string) {
    const teamId = String(team._id);
    if ((await deps.findMembership(teamId, userId)) != null) {
      return true;
    }
    await deps.addMembership(teamId, userId, roles, by);
    if (!(await deps.inTooManyTeams(userId))) {
      return true;
    }
    await deps.removeMembership(teamId, userId);
    return false;
  }

  async function accept(
    user: IUser,
    id: string,
  ): Promise<InviteRefusal | { ok: true; team: TeamRecord; roles: string[] }> {
    const [record] = await deps.listTokens(unexpired({ _id: id, email: addressOf(user.email) }));
    const found = record ? await standing(record) : null;
    if (!found) {
      return ENDED;
    }
    const userId = String(user._id ?? user.id);
    const member = await deps.findMembership(String(found.team._id), userId);
    if (member == null && !(await deps.mayJoin(user))) {
      return refusal(409, 'one_team_only');
    }
    if (!(await join(found.team, userId, found.roles, String(found.inviter._id)))) {
      return refusal(409, 'one_team_only');
    }
    await deps.deleteTokens({ _id: record._id });
    return { ok: true, team: found.team, roles: member?.roles ?? found.roles };
  }

  const decline = (user: IUser, id: string): Promise<void> =>
    end({ _id: id, email: addressOf(user.email) });

  const byToken = (token: unknown) =>
    typeof token === 'string' && token.length >= 20 && token.length <= 200
      ? unexpired({ token: hashOf(token) })
      : null;

  /** An account that signs in to accept; a guest's is taken over by the link instead, as it may have no password. */
  const accountAt = async (email: string) => {
    const account = await installationWork('sign-in', () =>
      deps.findUser({ email }, '_id role accessEndedAt guestExpiresAt'),
    );
    const guest = account?.role === SystemRoles.GUEST;
    return { account, guest, signsIn: account != null && !guest };
  };

  /** What the page behind the mail's link needs to say. */
  async function inspect(token: unknown) {
    const query = byToken(token);
    const [record] = query ? await deps.listTokens(query) : [];
    if (!record) {
      return refusal(404, 'invalid_link');
    }
    const found = await standing(record);
    if (!found) {
      return ENDED;
    }
    return {
      ok: true as const,
      kind: 'team' as const,
      email: record.email,
      teamName: found.team.name ?? '',
      fromName: found.inviter.name ?? found.inviter.email,
      ...(await offered(found.team, found.roles)),
      ...(await accountAt(record.email).then(({ signsIn, guest }) => ({
        hasAccount: signsIn,
        guest,
      }))),
      passwords: deps.passwordsOn(),
      expiresAt: record.expiresAt,
    };
  }

  /** The link used by somebody with no account: it makes one, or takes a guest's, and joins the team. */
  async function redeem(args: { token: unknown; password: unknown; name: unknown }) {
    if (!deps.passwordsOn()) {
      return refusal(400, 'passwords_off');
    }
    const query = byToken(args.token);
    const [pending] = query ? await deps.listTokens(query) : [];
    if (!query || !pending) {
      return refusal(404, 'invalid_link');
    }
    const { email } = pending;
    if (pending.metadata?.ended) {
      return ENDED;
    }
    if ((await accountAt(email)).signsIn) {
      return refusal(409, 'sign_in_to_accept');
    }
    if (deps.isListed(email)) {
      return refusal(409, 'ask_installation');
    }
    if (!deps.passwordOk(args.password)) {
      return refusal(400, 'weak_password');
    }
    if (await deps.isErasing(email)) {
      return refusal(409, 'erasing');
    }
    /* Claimed first, so the link works once. */
    const record = await deps.claimToken(query);
    if (!record) {
      return refusal(404, 'invalid_link');
    }
    const found = await standing(record);
    const { account } = await accountAt(email);
    if (!found || (account && deps.isAccessEnded(account))) {
      return ENDED;
    }
    try {
      let userId: string;
      if (account) {
        userId = String(account._id);
        await deps.takeGuest(userId, args.password);
      } else {
        const given = typeof args.name === 'string' ? args.name.trim().replace(/\s+/g, ' ') : '';
        const created = await deps.createPerson({ email, name: given, password: args.password });
        userId = String(created._id);
      }
      if (!(await join(found.team, userId, found.roles, String(found.inviter._id)))) {
        return refusal(409, 'one_team_only');
      }
      return { ok: true as const, kind: 'team' as const, userId, email };
    } catch (error) {
      logger.error('[tenant/teams] an invitation could not be used', error);
      await deps.createToken({
        ...record,
        type: TEAM_INVITE_TYPE,
        token: hashOf(String(args.token)),
      });
      return refusal(500, 'failed');
    }
  }

  /**
   * Whether an address the installation's own rules refuse may sign in for an invitation into a team, under company sign-in:
   * it has one that still stands, or a person account already.
   */
  async function admits(address: string): Promise<boolean> {
    const email = addressOf(address);
    const account = await installationWork('sign-in', () => deps.findUser({ email }, 'role'));
    if (account) {
      return account.role === SystemRoles.PERSON;
    }
    for (const record of await deps.listTokens(live({ email }))) {
      if (await standing(record)) {
        return true;
      }
    }
    return false;
  }

  return { list, put, cancel, forget, forgetFrom, mine, accept, decline, inspect, redeem, admits };
}
