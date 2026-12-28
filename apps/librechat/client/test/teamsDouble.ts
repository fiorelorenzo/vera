/**
 * TENANT-ONLY. A double of the team routes (`/api/tenant/teams` and the team kind of `/api/tenant/invites`): in memory, with
 * the head's rules on who may do what, its error codes and its limit on inviting. Jest specs put it behind `request`
 * (`doubleRequest`); the browser spec answers `page.route` from `handle`. No imports but types, so both can load it.
 */
import type {
  Team,
  MayInvite,
  TeamOwned,
  InvitedRole,
  TeamRole,
  TeamPerson,
  TeamInvite,
  WaitingInvitation,
} from '../src/data-provider/Teams';

export type DoubleTeam = {
  id: string;
  kind: 'home' | 'made';
  name: string;
  roles: TeamRole[];
  people: Array<Omit<TeamPerson, 'you'>>;
  invitations: TeamInvite[];
  owns: TeamOwned[];
};

export type DoubleLink = {
  email: string;
  teamName: string;
  fromName: string | null;
  people: number;
  roles: InvitedRole[];
  hasAccount: boolean;
  guest?: boolean;
  passwords: boolean;
  ended?: boolean;
  /** The tenant file lists the address: no person account is made for it. */
  listed?: boolean;
};

/** Somebody signed in, with the installation's side of what they may do where it differs from the seed's. */
export type DoubleWho = {
  userId: string;
  name: string;
  email: string;
  mayMake?: boolean;
  mayInvite?: MayInvite;
  /** A person account: in no role of the installation. */
  person?: boolean;
};

export type DoubleSeed = {
  me: { userId: string; name: string; email: string };
  /** An installation with no teams: the whole base answers 404. */
  off?: boolean;
  /** Somebody from outside the installation: the whole base answers 403. */
  guest?: boolean;
  mayMake?: boolean;
  /** An installation where a person is in one team only. */
  oneTeam?: boolean;
  /** The installation's side of inviting. */
  mayInvite?: MayInvite;
  mail?: boolean;
  teams?: DoubleTeam[];
  waiting?: WaitingInvitation[];
  links?: Record<string, DoubleLink>;
  /** Addresses that have an account already, and those the tenant file lists: what a mailed link finds. */
  accounts?: string[];
  listed?: string[];
  now?: () => number;
};

export type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

export interface TeamsDouble {
  /** Every call made, in order. */
  calls: Array<{ method: string; path: string; body?: unknown }>;
  teams: DoubleTeam[];
  waiting: WaitingInvitation[];
  /** The next `times` calls of `method` on a path that matches answer as said, whatever the state. */
  fail: (
    method: string,
    path: RegExp,
    status: number,
    code: string,
    options?: { times?: number; retryAfter?: number },
  ) => void;
  /** `who` defaults to the seed's `me`; a public call of the mail's link reads no session. */
  handle: (method: string, path: string, body?: unknown, who?: DoubleWho) => Answer;
  /** The token last mailed to an address by an invitation made here. */
  token: (email: string) => string | undefined;
}

const ALL = ['content.add', 'content.take', 'members', 'roles', 'settings', 'close'];
const BURST = 10;
/** One invitation comes back every 12 seconds: five a minute. */
const REFILL_MS = 12_000;
const HOUR_MS = 3_600_000;
const PER_HOUR = 20;
/** A team's own roles, the built-in ones apart. */
const MAX_OWN_ROLES = 20;
const ROLE_NAME_MAX = 40;
/** What the head takes for a password. */
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const WEEK_MS = 7 * 24 * HOUR_MS;

export const builtInRoles = (): TeamRole[] => [
  { key: 'owner', name: null, builtIn: true, can: [...ALL] },
  {
    key: 'administrator',
    name: null,
    builtIn: true,
    can: ALL.filter((permission) => permission !== 'close'),
  },
  { key: 'member', name: null, builtIn: true, can: ['content.add', 'content.take'] },
];

export const hex = (n: number): string => n.toString(16).padStart(24, '0');

/** Invented people and a team for specs: Anna owns it, Marta administers it, Elio is a member with a role of the team's own. */
export const ANNA = { userId: hex(1), name: 'Anna Ferri', email: 'anna@example.com' };
export const MARTA = { userId: hex(2), name: 'Marta Riva', email: 'marta@example.com' };
export const ELIO = { userId: hex(3), name: 'Elio Sala', email: 'elio@example.com' };
export const TEAM_ID = hex(100);

export function studioNove(): DoubleTeam {
  const joinedAt = '2026-12-01T10:00:00.000Z';
  return {
    id: TEAM_ID,
    kind: 'made',
    name: 'Studio Nove',
    roles: [
      ...builtInRoles(),
      { key: 'role-dev', name: 'Sviluppo', builtIn: false, can: ['content.add'] },
    ],
    people: [
      { ...ANNA, roles: ['owner'], joinedAt },
      { ...MARTA, roles: ['administrator'], joinedAt },
      { ...ELIO, roles: ['member', 'role-dev'], joinedAt },
    ],
    invitations: [
      {
        id: hex(500),
        email: 'nora@example.com',
        roles: ['member'],
        invitedBy: { name: MARTA.name, email: MARTA.email },
        sentAt: '2026-12-27T10:00:00.000Z',
        endsAt: '2027-01-03T10:00:00.000Z',
      },
    ],
    owns: [],
  };
}

const refuse = (status: number, code: string, headers?: Record<string, string>): Answer => ({
  status,
  body: { code, message: code },
  headers,
});
const ok = (body?: unknown, status = body === undefined ? 204 : 200): Answer => ({ status, body });

export function createTeamsDouble(seed: DoubleSeed): TeamsDouble {
  let me: DoubleWho = seed.me;
  /** Invitations mailed from here, by their token. */
  const mailed = new Map<string, { teamId: string; invitationId: string; email: string }>();
  const latest = new Map<string, string>();
  const now = seed.now ?? (() => Date.now());
  const teams: DoubleTeam[] = seed.teams ?? [];
  const waiting: WaitingInvitation[] = seed.waiting ?? [];
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const failures: Array<{ method: string; path: RegExp; times: number; answer: Answer }> = [];
  let ids = 1000;
  let tokens = BURST;
  let refilled = now();
  let sent: number[] = [];

  const mine = (team: DoubleTeam) => team.people.find((person) => person.userId === me.userId);
  const rolesCan = (team: DoubleTeam, keys: string[]) => [
    ...new Set(team.roles.filter((role) => keys.includes(role.key)).flatMap((role) => role.can)),
  ];
  const myCan = (team: DoubleTeam) =>
    team.kind === 'home' ? [] : rolesCan(team, mine(team)?.roles ?? []);
  const covers = (team: DoubleTeam, wanted: string[]) =>
    wanted.every((permission) => myCan(team).includes(permission));
  const owners = (team: DoubleTeam) =>
    team.people.filter((person) => person.roles.includes('owner')).length;

  const view = (team: DoubleTeam): Team => ({
    id: team.id,
    kind: team.kind,
    name: team.name,
    can: myCan(team),
    roles: mine(team)?.roles ?? [],
    people: team.people.length,
  });
  const person = (one: Omit<TeamPerson, 'you'>): TeamPerson => ({
    ...one,
    you: one.userId === me.userId,
  });

  /** Seconds before the next invitation may be sent, or 0 and one is taken. */
  function limit(): number {
    const at = now();
    tokens = Math.min(BURST, tokens + (at - refilled) / REFILL_MS);
    refilled = at;
    sent = sent.filter((time) => at - time < HOUR_MS);
    const burst = tokens >= 1 ? 0 : (1 - tokens) * REFILL_MS;
    const hourly = sent.length < PER_HOUR ? 0 : sent[0] + HOUR_MS - at;
    const wait = Math.max(burst, hourly);
    if (wait > 0) {
      return Math.ceil(wait / 1000);
    }
    tokens -= 1;
    sent.push(at);
    return 0;
  }

  const inATeam = () => teams.some(mine);
  const mayMake = () =>
    (me.mayMake ?? seed.mayMake === true) && !(seed.oneTeam === true && inATeam());
  const reach = (): MayInvite => me.mayInvite ?? seed.mayInvite ?? 'anybody';

  function make(body: { name?: unknown }): Answer {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (name === '' || name.length > 60) return refuse(400, 'invalid');
    if (!mayMake()) {
      const inOne = seed.oneTeam === true && inATeam();
      return refuse(inOne ? 409 : 403, inOne ? 'one_team_only' : 'not_allowed');
    }
    const team: DoubleTeam = {
      id: hex(++ids),
      kind: 'made',
      name,
      roles: builtInRoles(),
      people: [{ ...me, roles: ['owner'], joinedAt: new Date(now()).toISOString() }],
      invitations: [],
      owns: [],
    };
    teams.push(team);
    return ok({ team: view(team) }, 201);
  }

  const unknownRole = (team: DoubleTeam, keys: unknown[]) =>
    keys.some((key) => !team.roles.some((one) => one.key === key));

  function invite(team: DoubleTeam, body: { email?: unknown; roles?: unknown }): Answer {
    if (!covers(team, ['members'])) return refuse(403, 'not_permitted');
    if (reach() === 'nobody') return refuse(403, 'invite_not_allowed');
    if (seed.mail === false) return refuse(409, 'mail_off');
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const asked = body.roles ?? ['member'];
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || !Array.isArray(asked) || asked.length === 0) {
      return refuse(400, 'invalid');
    }
    if (unknownRole(team, asked)) return refuse(409, 'unknown_role');
    const roles = [...new Set(asked as string[])];
    if (!covers(team, rolesCan(team, roles))) return refuse(403, 'beyond_own');
    if (team.people.some((one) => one.email === email)) return refuse(409, 'already_member');
    const wait = limit();
    if (wait > 0) return refuse(429, 'rate', { 'retry-after': String(wait) });
    /* The same answer whether or not the address has an account: the double does not even know. */
    const invitation: TeamInvite = {
      id: hex(++ids),
      email,
      roles,
      invitedBy: { name: me.name, email: me.email },
      sentAt: new Date(now()).toISOString(),
      endsAt: new Date(now() + WEEK_MS).toISOString(),
    };
    team.invitations = [...team.invitations.filter((one) => one.email !== email), invitation];
    const token = `mailed-invitation-${invitation.id}`;
    mailed.set(token, { teamId: team.id, invitationId: invitation.id, email });
    latest.set(email, token);
    return ok({ invitation }, 201);
  }

  function role(team: DoubleTeam, method: string, key: string | undefined, body: unknown): Answer {
    const change = (body ?? {}) as { name?: unknown; can?: unknown };
    if (!covers(team, ['roles'])) return refuse(403, 'not_permitted');
    const taken = (name: string) =>
      team.roles.some(
        (one) => one.key !== key && (one.name ?? one.key).toLowerCase() === name.toLowerCase(),
      );
    const nameOf = (value: unknown) => {
      const name = typeof value === 'string' ? value.trim() : '';
      return name.length > ROLE_NAME_MAX ? '' : name;
    };
    const permissions = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((one) => ALL.includes(one));
    if (method === 'POST') {
      const name = nameOf(change.name);
      const { can } = change;
      if (!name || !permissions(can)) return refuse(400, 'invalid');
      if (!covers(team, can)) return refuse(403, 'beyond_own');
      if (taken(name)) return refuse(409, 'name_taken');
      if (team.roles.filter((one) => !one.builtIn).length >= MAX_OWN_ROLES) {
        return refuse(409, 'too_many');
      }
      const made = { key: `role-${++ids}`, name, builtIn: false, can };
      team.roles.push(made);
      return ok({ role: made }, 201);
    }
    const found = team.roles.find((one) => one.key === key);
    if (!found) return refuse(404, 'not_found');
    if (found.key === 'owner') return refuse(409, 'built_in');
    if (!covers(team, found.can)) return refuse(403, 'beyond_own');
    if (method === 'PATCH') {
      if (found.builtIn && change.name !== undefined) return refuse(409, 'built_in');
      const name = change.name === undefined ? found.name : nameOf(change.name);
      const can = change.can ?? found.can;
      if (name === '' || !permissions(can)) return refuse(400, 'invalid');
      if (!covers(team, can)) return refuse(403, 'beyond_own');
      if (change.name !== undefined && taken(name as string)) return refuse(409, 'name_taken');
      Object.assign(found, { name, can });
      return ok({ role: found });
    }
    if (found.builtIn) return refuse(409, 'built_in');
    if ([...team.people, ...team.invitations].some((one) => one.roles.includes(found.key))) {
      return refuse(409, 'role_held');
    }
    team.roles = team.roles.filter((one) => one !== found);
    return ok();
  }

  function member(team: DoubleTeam, method: string, userId: string, body: unknown): Answer {
    const target = team.people.find((one) => one.userId === userId);
    const leaving = method === 'DELETE' && userId === me.userId;
    if (method === 'PUT') {
      if (!covers(team, ['roles'])) return refuse(403, 'not_permitted');
      const { roles } = (body ?? {}) as { roles?: string[] };
      if (!Array.isArray(roles) || roles.length === 0) return refuse(400, 'invalid');
      if (unknownRole(team, roles)) return refuse(409, 'unknown_role');
      if (!target) return refuse(404, 'not_found');
      if (!covers(team, rolesCan(team, [...target.roles, ...roles]))) {
        return refuse(403, 'beyond_own');
      }
      if (target.roles.includes('owner') && !roles.includes('owner') && owners(team) === 1) {
        return refuse(409, 'last_owner');
      }
      target.roles = roles;
      return ok({ person: person(target) });
    }
    if (!leaving && !covers(team, ['members'])) return refuse(403, 'not_permitted');
    if (!target) return refuse(404, 'not_found');
    if (!leaving && !covers(team, rolesCan(team, target.roles))) return refuse(403, 'beyond_own');
    if (target.roles.includes('owner') && owners(team) === 1) return refuse(409, 'last_owner');
    team.people = team.people.filter((one) => one !== target);
    /* What somebody removed had sent is over. */
    team.invitations = team.invitations.filter((one) => one.invitedBy?.email !== target.email);
    return ok();
  }

  function teamRoute(team: DoubleTeam, method: string, rest: string[], body: unknown): Answer {
    const [part, id] = rest;
    if (method === 'GET' && !part) {
      if (team.kind === 'home') {
        /* The installation's own team: its people and roles stay in Settings. */
        return ok({
          team: { ...view(team), roles: [] },
          roles: [],
          people: team.people.map((one) => person({ ...one, roles: [], joinedAt: null })),
          invitations: [],
          mayInvite: 'nobody',
          owns: [],
        });
      }
      const can = myCan(team);
      return ok({
        team: view(team),
        roles: team.roles,
        people: team.people.map(person),
        invitations: can.includes('members') ? team.invitations : [],
        mayInvite: can.includes('members') ? reach() : 'nobody',
        owns: can.includes('close') ? team.owns : [],
      });
    }
    if (team.kind === 'home') return refuse(409, 'home_team');
    if (part === 'members' && id) return member(team, method, id, body);
    if (part === 'roles') return role(team, method, id, body);
    if (part === 'invitations' && method === 'POST') return invite(team, body as object);
    if (part === 'invitations' && method === 'DELETE') {
      if (!covers(team, ['members'])) return refuse(403, 'not_permitted');
      team.invitations = team.invitations.filter((one) => one.id !== id);
      return ok();
    }
    const { name } = (body ?? {}) as { name?: string };
    if (part === 'close') {
      if (!covers(team, ['close'])) return refuse(403, 'not_permitted');
      if (name !== team.name) return refuse(400, 'name_mismatch');
      teams.splice(teams.indexOf(team), 1);
      return ok({ moved: team.owns });
    }
    if (method === 'PATCH') {
      if (!covers(team, ['settings'])) return refuse(403, 'not_permitted');
      if (!name?.trim() || name.length > 60) return refuse(400, 'invalid');
      team.name = name.trim();
      return ok({ team: view(team) });
    }
    return refuse(404, 'not_found');
  }

  const invitedRoles = (team: DoubleTeam, keys: string[]): InvitedRole[] =>
    team.roles.filter((one) => keys.includes(one.key)).map(({ key, name }) => ({ key, name }));

  /** The invitations for the signed-in address: the seeded ones and those made here. */
  const invitationsForMe = (): WaitingInvitation[] => [
    ...waiting,
    ...teams.flatMap((team) =>
      team.invitations
        .filter((one) => one.email === me.email)
        .map((one) => ({
          id: one.id,
          team: { id: team.id, name: team.name },
          people: team.people.length,
          roles: invitedRoles(team, one.roles),
          from: one.invitedBy,
          endsAt: one.endsAt,
        })),
    ),
  ];

  function answerInvitation(id: string, what: string): Answer {
    const invitation = invitationsForMe().find((one) => one.id === id);
    const forget = () => {
      const at = waiting.findIndex((one) => one.id === id);
      if (at >= 0) waiting.splice(at, 1);
      for (const team of teams) {
        team.invitations = team.invitations.filter((one) => one.id !== id);
      }
    };
    if (what === 'decline') {
      forget();
      return ok();
    }
    if (!invitation) return refuse(410, 'ended');
    if (seed.oneTeam && teams.some(mine)) return refuse(409, 'one_team_only');
    forget();
    let team = teams.find((one) => one.id === invitation.team.id);
    if (!team) {
      team = {
        id: invitation.team.id,
        kind: 'made',
        name: invitation.team.name,
        roles: builtInRoles(),
        people: [],
        invitations: [],
        owns: [],
      };
      teams.push(team);
    }
    if (!mine(team)) {
      team.people.push({
        userId: me.userId,
        name: me.name,
        email: me.email,
        roles: invitation.roles.map((role) => role.key),
        joinedAt: new Date(now()).toISOString(),
      });
    }
    return ok({ team: view(team) });
  }

  /** Tokens already used: a link works once. */
  const used = new Set<string>();

  /** What the token stands for: a seeded link, or an invitation made here, over once it is no longer pending. */
  function linkOf(token: string): DoubleLink | undefined {
    const sent = mailed.get(token);
    if (!sent) return seed.links?.[token];
    const team = teams.find((one) => one.id === sent.teamId);
    const invitation = team?.invitations.find((one) => one.id === sent.invitationId);
    return {
      email: sent.email,
      teamName: team?.name ?? '',
      fromName: invitation?.invitedBy?.name ?? null,
      people: team?.people.length ?? 0,
      roles: team && invitation ? invitedRoles(team, invitation.roles) : [],
      hasAccount: seed.accounts?.includes(sent.email) === true,
      passwords: true,
      listed: seed.listed?.includes(sent.email) === true,
      ended: !invitation,
    };
  }

  /** The link used by somebody with no account: a new person joins the team it is into. */
  function join(token: string, name: unknown): void {
    const sent = mailed.get(token);
    const team = sent && teams.find((one) => one.id === sent.teamId);
    const invitation = team?.invitations.find((one) => one.id === sent?.invitationId);
    if (!team || !invitation) return;
    team.invitations = team.invitations.filter((one) => one !== invitation);
    team.people.push({
      userId: hex(++ids),
      name: typeof name === 'string' && name.trim() ? name.trim() : invitation.email,
      email: invitation.email,
      roles: invitation.roles,
      joinedAt: new Date(now()).toISOString(),
    });
  }

  function publicInvite(
    what: string,
    body: { token?: string; password?: unknown; name?: unknown },
  ): Answer {
    const token = body.token ?? '';
    const link = used.has(token) ? undefined : linkOf(token);
    if (what === 'redeem' && link && !link.passwords) return refuse(400, 'passwords_off');
    if (!link) return refuse(404, 'invalid_link');
    if (link.ended) return refuse(410, 'ended');
    const { ended: _ended, listed, ...seen } = link;
    if (what === 'inspect') {
      return ok({
        kind: 'team',
        guest: false,
        ...seen,
        expiresAt: new Date(now() + WEEK_MS).toISOString(),
      });
    }
    if (link.hasAccount) return refuse(409, 'sign_in_to_accept');
    if (listed) return refuse(409, 'ask_installation');
    const { password } = body;
    if (
      typeof password !== 'string' ||
      password.length < PASSWORD_MIN ||
      password.length > PASSWORD_MAX ||
      password.trim() === ''
    ) {
      return refuse(400, 'weak_password');
    }
    used.add(token);
    join(token, body.name);
    return ok({ kind: 'team', email: link.email, signedIn: true });
  }

  function route(method: string, path: string, body: unknown): Answer {
    const invites = /\/api\/tenant\/invites\/(inspect|redeem)$/.exec(path);
    if (invites) return publicInvite(invites[1], (body ?? {}) as { token?: string });
    const at = /\/api\/tenant\/teams(\/.*)?$/.exec(path);
    if (!at || seed.off) return refuse(404, 'not_found');
    if (seed.guest) return refuse(403, 'GUEST_FORBIDDEN');
    const parts = (at[1] ?? '').split('/').filter(Boolean);
    if (parts.length === 0) {
      if (method === 'POST') return make((body ?? {}) as { name?: unknown });
      return ok({ teams: teams.filter(mine).map(view), mayMake: mayMake() });
    }
    if (parts[0] === 'invitations') {
      return parts.length === 1
        ? ok({ invitations: invitationsForMe() })
        : answerInvitation(parts[1], parts[2]);
    }
    const team = teams.find((one) => one.id === parts[0]);
    if (!team || !mine(team)) return refuse(404, 'not_found');
    return teamRoute(team, method, parts.slice(1), body);
  }

  return {
    calls,
    teams,
    waiting,
    fail(method, path, status, code, { times = 1, retryAfter } = {}) {
      failures.push({
        method,
        path,
        times,
        answer: refuse(
          status,
          code,
          retryAfter == null ? undefined : { 'retry-after': String(retryAfter) },
        ),
      });
    },
    token: (email) => latest.get(email),
    handle(method, path, body, who) {
      me = who ?? seed.me;
      calls.push({ method, path, body });
      const failure = failures.find(
        (one) => one.times > 0 && one.method === method && one.path.test(path),
      );
      if (failure) {
        failure.times -= 1;
        return failure.answer;
      }
      /* A copy, as a reader over the network gets one: the screen never shares the double's state. */
      return JSON.parse(JSON.stringify(route(method, path, body))) as Answer;
    },
  };
}

/** The double as `request` of `librechat-data-provider`: the body on success, an axios-shaped error otherwise. */
export function doubleRequest(current: () => TeamsDouble) {
  const call = async (method: string, url: string, body?: unknown) => {
    const answer = current().handle(method, url.split('?')[0], body);
    if (answer.status >= 400) {
      throw Object.assign(new Error(`${answer.status}`), {
        response: { status: answer.status, data: answer.body, headers: answer.headers ?? {} },
      });
    }
    return answer.body;
  };
  return {
    get: (url: string) => call('GET', url),
    post: (url: string, body?: unknown) => call('POST', url, body),
    put: (url: string, body?: unknown) => call('PUT', url, body),
    patch: (url: string, body?: unknown) => call('PATCH', url, body),
    delete: (url: string) => call('DELETE', url),
  };
}
