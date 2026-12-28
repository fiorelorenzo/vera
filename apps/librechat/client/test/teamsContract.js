/**
 * TENANT-ONLY. What the team routes answer, as one table: who asks, what, and the status, code and shape that come back. It runs on
 * the client's double (`teamsDouble.ts`, `components/Teams/__tests__/contract.spec.ts`) and on the head's real routers over an
 * in-memory database (`api/server/routes/__tests__/tenantTeamsContract.spec.js`), so the two cannot drift. It requires nothing.
 */

/** The installation's side of each account: may it make a team, and how far may it invite. */
const PEOPLE = {
  ada: { mayMake: true, mayInvite: 'anybody' },
  bob: { mayMake: true, mayInvite: 'nobody' },
  cyn: { mayMake: false, mayInvite: 'nobody' },
  dan: { mayMake: false, mayInvite: 'accounts' },
  fay: { mayMake: true, mayInvite: 'anybody' },
  gil: { mayMake: false, mayInvite: 'nobody' },
  hal: { mayMake: false, mayInvite: 'nobody' },
  /* A person account: in no role of the installation. */
  eve: { mayMake: false, mayInvite: 'nobody', person: true },
};
/** An address the tenant file lists that has no account yet. */
const LISTED = 'listed@example.com';
/** Every scenario but `home` and `make` starts with a new team of this name: its owner, `dan` administrator, `cyn` member. */
const TEAM_NAME = 'Red';

const ALL = ['content.add', 'content.take', 'members', 'roles', 'settings', 'close'];
const MEMBER = ['content.add', 'content.take'];
const TEAMS = '/api/tenant/teams';
const TEAM = `${TEAMS}/{team}`;
const HOME = `${TEAMS}/{home}`;
const NOBODY = '000000000000000000000000';
const PASSWORD = 'a long password';

/* The shapes: `shapeOf` of a body. */
const S = 'string';
const N = 'number';
const B = 'boolean';
const Z = 'null';
const team = { can: [S], id: S, kind: S, name: S, people: N, roles: [S] };
const person = { email: S, joinedAt: S, name: S, roles: [S], userId: S, you: B };
const role = { builtIn: B, can: [S], key: S, name: S };
const invitation = {
  email: S,
  endsAt: S,
  id: S,
  invitedBy: { email: S, name: S },
  roles: [S],
  sentAt: S,
};
const invited = { key: S, name: Z };
const detail = {
  invitations: [],
  mayInvite: S,
  owns: [],
  people: [person],
  roles: [{ builtIn: B, can: [S], key: S, name: Z }],
  team,
};
const seen = {
  email: S,
  expiresAt: S,
  fromName: S,
  guest: B,
  hasAccount: B,
  kind: S,
  passwords: B,
  people: N,
  roles: [invited],
  teamName: S,
};
const waiting = {
  endsAt: S,
  from: { email: S, name: S },
  id: S,
  people: N,
  roles: [invited],
  team: { id: S, name: S },
};

/** `ok(who, 'METHOD path', status, more)` and `no(who, 'METHOD path', status, code, more)`; `who` null has no session. */
const step = (who, call, status, code, more = {}) => ({ who, call, status, code, ...more });
const ok = (who, call, status, more) => step(who, call, status, undefined, more);
const no = (who, call, status, code, more) => step(who, call, status, code, more);
const invite = (who, email, roles, more) =>
  ok(who, `POST ${TEAM}/invitations`, 201, {
    body: { email, ...(roles ? { roles } : {}) },
    ...more,
  });
const inspect = (token) => ['POST /api/tenant/invites/inspect', { token }];
const redeem = (token, password = PASSWORD) => [
  'POST /api/tenant/invites/redeem',
  { token, password, name: 'New Person' },
];
const link = (status, code, [call, body], more = {}) =>
  step(null, call, status, code, { body, ...more });

const SCENARIOS = [
  {
    name: 'making a team',
    steps: [
      ok('ada', `GET ${TEAMS}`, 200, { match: { mayMake: true } }),
      ok('eve', `GET ${TEAMS}`, 200, { match: { teams: [], mayMake: false } }),
      no('ada', `POST ${TEAMS}`, 400, 'invalid', { body: { name: '  ' } }),
      no('ada', `POST ${TEAMS}`, 400, 'invalid', { body: { name: 'x'.repeat(61) } }),
      no('eve', `POST ${TEAMS}`, 403, 'not_allowed', { body: { name: 'Mine' } }),
      ok('ada', `POST ${TEAMS}`, 201, {
        body: { name: ' Blue ' },
        shape: { team },
        match: { team: { name: 'Blue', kind: 'made', roles: ['owner'], people: 1, can: ALL } },
      }),
    ],
  },
  {
    name: 'reading a team',
    steps: [
      ok('ada', `GET ${TEAM}`, 200, { shape: detail, match: { mayInvite: 'anybody' } }),
      ok('cyn', `GET ${TEAM}`, 200, {
        match: { mayInvite: 'nobody', invitations: [], team: { can: MEMBER, people: 3 } },
      }),
      ok('dan', `GET ${TEAM}`, 200, { match: { mayInvite: 'accounts' } }),
      no('bob', `GET ${TEAM}`, 404, 'not_found'),
      no('ada', `GET ${TEAMS}/nonsense`, 404, 'not_found'),
      no('ada', `GET ${TEAMS}/${NOBODY}`, 404, 'not_found'),
      no('cyn', `PATCH ${TEAM}`, 403, 'not_permitted', { body: { name: 'Mine' } }),
      no('bob', `PATCH ${TEAM}`, 404, 'not_found', { body: { name: 'Mine' } }),
      no('ada', `PATCH ${TEAM}`, 400, 'invalid', { body: { name: '' } }),
      ok('ada', `PATCH ${TEAM}`, 200, { body: { name: 'Rosso' }, shape: { team } }),
    ],
  },
  {
    name: 'the installation’s own team',
    steps: [
      ok('ada', `GET ${HOME}`, 200, {
        match: {
          team: { kind: 'home', can: [], roles: [] },
          roles: [],
          invitations: [],
          mayInvite: 'nobody',
          owns: [],
        },
      }),
      no('eve', `GET ${HOME}`, 404, 'not_found'),
      no('ada', `PATCH ${HOME}`, 409, 'home_team', { body: { name: 'x' } }),
      no('ada', `POST ${HOME}/roles`, 409, 'home_team', { body: { name: 'x', can: [] } }),
      no('ada', `DELETE ${HOME}/members/{user.ada}`, 409, 'home_team'),
      no('ada', `POST ${HOME}/close`, 409, 'home_team', { body: { name: 'x' } }),
      no('ada', `POST ${HOME}/invitations`, 409, 'home_team', {
        body: { email: 'x@example.com' },
      }),
    ],
  },
  {
    name: 'roles',
    steps: [
      no('cyn', `POST ${TEAM}/roles`, 403, 'not_permitted', { body: { name: 'x', can: [] } }),
      no('dan', `POST ${TEAM}/roles`, 403, 'beyond_own', {
        body: { name: 'Closer', can: ['close'] },
      }),
      no('ada', `POST ${TEAM}/roles`, 400, 'invalid', { body: { name: 'x', can: ['nope'] } }),
      no('ada', `POST ${TEAM}/roles`, 409, 'name_taken', { body: { name: 'Member', can: [] } }),
      ok('ada', `POST ${TEAM}/roles`, 201, {
        body: { name: 'Hosts', can: ['members'] },
        shape: { role },
        save: { role: 'role.key' },
      }),
      no('ada', `POST ${TEAM}/roles`, 409, 'name_taken', { body: { name: 'hosts', can: [] } }),
      ok('ada', `PATCH ${TEAM}/roles/{role}`, 200, {
        body: { can: ['content.add'] },
        shape: { role },
      }),
      no('ada', `PATCH ${TEAM}/roles/owner`, 409, 'built_in', { body: { can: [] } }),
      no('dan', `PATCH ${TEAM}/roles/owner`, 409, 'built_in', { body: { can: [] } }),
      no('ada', `PATCH ${TEAM}/roles/member`, 409, 'built_in', { body: { name: 'Partners' } }),
      no('ada', `PATCH ${TEAM}/roles/nope`, 404, 'not_found', { body: { can: [] } }),
      ok('ada', `PUT ${TEAM}/members/{user.cyn}`, 200, {
        body: { roles: ['member', '{role}'] },
        shape: { person },
      }),
      no('ada', `DELETE ${TEAM}/roles/{role}`, 409, 'role_held'),
      ok('ada', `PUT ${TEAM}/members/{user.cyn}`, 200, { body: { roles: ['member'] } }),
      invite('ada', 'holder@example.com', ['{role}'], { save: { invitation: 'invitation.id' } }),
      no('ada', `DELETE ${TEAM}/roles/{role}`, 409, 'role_held'),
      ok('ada', `DELETE ${TEAM}/invitations/{invitation}`, 204),
      ok('ada', `DELETE ${TEAM}/roles/{role}`, 204),
      no('ada', `DELETE ${TEAM}/roles/member`, 409, 'built_in'),
      no('dan', `DELETE ${TEAM}/roles/owner`, 409, 'built_in'),
      ...Array.from({ length: 20 }, (_, at) =>
        ok('ada', `POST ${TEAM}/roles`, 201, { body: { name: `Role ${at}`, can: [] } }),
      ),
      no('ada', `POST ${TEAM}/roles`, 409, 'too_many', { body: { name: 'One more', can: [] } }),
    ],
  },
  {
    name: 'people',
    steps: [
      no('cyn', `PUT ${TEAM}/members/{user.dan}`, 403, 'not_permitted', {
        body: { roles: ['member'] },
      }),
      no('cyn', `PUT ${TEAM}/members/{user.bob}`, 403, 'not_permitted', {
        body: { roles: ['member'] },
      }),
      no('cyn', `DELETE ${TEAM}/members/{user.bob}`, 403, 'not_permitted'),
      no('ada', `PUT ${TEAM}/members/{user.cyn}`, 400, 'invalid', { body: { roles: [] } }),
      no('ada', `PUT ${TEAM}/members/{user.cyn}`, 409, 'unknown_role', {
        body: { roles: ['nope'] },
      }),
      no('ada', `PUT ${TEAM}/members/{user.bob}`, 404, 'not_found', {
        body: { roles: ['member'] },
      }),
      no('ada', `DELETE ${TEAM}/members/{user.bob}`, 404, 'not_found'),
      no('dan', `PUT ${TEAM}/members/{user.cyn}`, 403, 'beyond_own', {
        body: { roles: ['owner'] },
      }),
      no('dan', `DELETE ${TEAM}/members/{user.ada}`, 403, 'beyond_own'),
      no('ada', `PUT ${TEAM}/members/{user.ada}`, 409, 'last_owner', {
        body: { roles: ['member'] },
      }),
      no('ada', `DELETE ${TEAM}/members/{user.ada}`, 409, 'last_owner'),
      /* Handing over: the other is made owner, then one steps down. */
      ok('ada', `PUT ${TEAM}/members/{user.dan}`, 200, {
        body: { roles: ['owner', 'administrator'] },
      }),
      ok('ada', `PUT ${TEAM}/members/{user.ada}`, 200, { body: { roles: ['administrator'] } }),
      ok('cyn', `DELETE ${TEAM}/members/{user.cyn}`, 204),
      no('cyn', `GET ${TEAM}`, 404, 'not_found'),
    ],
  },
  {
    name: 'inviting, sending again and cancelling',
    steps: [
      no('cyn', `POST ${TEAM}/invitations`, 403, 'not_permitted', {
        body: { email: 'x@example.com' },
      }),
      no('ada', `POST ${TEAM}/invitations`, 400, 'invalid', { body: { email: 'nonsense' } }),
      no('ada', `POST ${TEAM}/invitations`, 409, 'unknown_role', {
        body: { email: 'x@example.com', roles: ['nope'] },
      }),
      no('dan', `POST ${TEAM}/invitations`, 403, 'beyond_own', {
        body: { email: 'x@example.com', roles: ['owner'] },
      }),
      no('ada', `POST ${TEAM}/invitations`, 409, 'already_member', {
        body: { email: 'cyn@example.com' },
      }),
      invite('ada', 'New@Example.com', undefined, {
        shape: { invitation },
        match: { invitation: { email: 'new@example.com', roles: ['member'] } },
        mailed: { first: 'new@example.com' },
      }),
      link(200, undefined, inspect('{first}'), {
        shape: seen,
        match: { kind: 'team', hasAccount: false, guest: false, people: 3, passwords: true },
      }),
      invite('ada', 'new@example.com', undefined, {
        save: { invitation: 'invitation.id' },
        mailed: { second: 'new@example.com' },
      }),
      link(410, 'ended', inspect('{first}')),
      link(410, 'ended', redeem('{first}')),
      no('cyn', `DELETE ${TEAM}/invitations/{invitation}`, 403, 'not_permitted'),
      ok('ada', `DELETE ${TEAM}/invitations/{invitation}`, 204),
      link(410, 'ended', inspect('{second}')),
      link(410, 'ended', redeem('{second}')),
      ok('ada', `DELETE ${TEAM}/invitations/${NOBODY}`, 204),
      link(404, 'invalid_link', inspect('a-token-nobody-was-ever-sent')),
    ],
  },
  {
    name: 'the link in the mail',
    steps: [
      invite('ada', 'bob@example.com', undefined, { mailed: { known: 'bob@example.com' } }),
      link(200, undefined, inspect('{known}'), { match: { hasAccount: true } }),
      link(409, 'sign_in_to_accept', redeem('{known}')),
      invite('ada', LISTED, undefined, { mailed: { listed: LISTED } }),
      link(409, 'ask_installation', redeem('{listed}')),
      invite('ada', 'fresh@example.com', undefined, { mailed: { fresh: 'fresh@example.com' } }),
      link(400, 'weak_password', redeem('{fresh}', 'short')),
      link(400, 'weak_password', redeem('{fresh}', ' '.repeat(10))),
      link(200, undefined, redeem('{fresh}'), {
        match: { kind: 'team', email: 'fresh@example.com', signedIn: true },
        shape: { email: S, kind: S, signedIn: B },
      }),
      link(404, 'invalid_link', redeem('{fresh}')),
      link(404, 'invalid_link', inspect('{fresh}')),
      ok('ada', `GET ${TEAM}`, 200, { match: { team: { people: 4 } } }),
    ],
  },
  {
    name: 'answering an invitation',
    steps: [
      invite('ada', 'gil@example.com', undefined, { save: { invitation: 'invitation.id' } }),
      ok('gil', `GET ${TEAMS}/invitations`, 200, {
        shape: { invitations: [waiting] },
        match: { invitations: [{ people: 3, roles: [{ key: 'member', name: null }] }] },
      }),
      ok('gil', `POST ${TEAMS}/invitations/{invitation}/accept`, 200, {
        body: {},
        shape: { team },
        match: { team: { roles: ['member'], can: MEMBER, people: 4 } },
      }),
      no('gil', `POST ${TEAMS}/invitations/{invitation}/accept`, 410, 'ended', { body: {} }),
      invite('ada', 'hal@example.com', undefined, { save: { invitation: 'invitation.id' } }),
      ok('hal', `POST ${TEAMS}/invitations/{invitation}/decline`, 204, { body: {} }),
      no('hal', `POST ${TEAMS}/invitations/{invitation}/accept`, 410, 'ended', { body: {} }),
      ok('hal', `POST ${TEAMS}/invitations/${NOBODY}/decline`, 204, { body: {} }),
      invite('ada', 'hal@example.com', undefined, { save: { invitation: 'invitation.id' } }),
      ok('ada', `DELETE ${TEAM}/invitations/{invitation}`, 204),
      no('hal', `POST ${TEAMS}/invitations/{invitation}/accept`, 410, 'ended', { body: {} }),
      /* Whoever is removed takes what they had sent with them. */
      invite('dan', 'hal@example.com', undefined, { save: { invitation: 'invitation.id' } }),
      ok('ada', `DELETE ${TEAM}/members/{user.dan}`, 204),
      no('hal', `POST ${TEAMS}/invitations/{invitation}/accept`, 410, 'ended', { body: {} }),
      ok('hal', `GET ${TEAMS}/invitations`, 200, { match: { invitations: [] } }),
    ],
  },
  {
    name: 'closing',
    steps: [
      no('dan', `POST ${TEAM}/close`, 403, 'not_permitted', { body: { name: TEAM_NAME } }),
      no('ada', `POST ${TEAM}/close`, 400, 'name_mismatch', { body: { name: 'Other' } }),
      invite('ada', 'late@example.com', undefined, { mailed: { late: 'late@example.com' } }),
      ok('ada', `POST ${TEAM}/close`, 200, { body: { name: TEAM_NAME }, shape: { moved: [] } }),
      no('ada', `GET ${TEAM}`, 404, 'not_found'),
      link(410, 'ended', inspect('{late}')),
    ],
  },
  {
    name: 'the limit on inviting',
    owner: 'fay',
    steps: [
      ...Array.from({ length: 10 }, (_, at) => invite('fay', `many${at}@example.com`)),
      no('fay', `POST ${TEAM}/invitations`, 429, 'rate', {
        body: { email: 'one-more@example.com' },
        retryAfter: true,
      }),
    ],
  },
];

/** What a body is made of: its keys, and the type of each value; a list by its first item. */
function shapeOf(value) {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return value.length ? [shapeOf(value[0])] : [];
  }
  if (typeof value !== 'object') {
    return typeof value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, shapeOf(value[key])]),
  );
}

const fill = (value, vars) => {
  if (typeof value === 'string') {
    return value.replace(/\{([\w.]+)\}/g, (_, name) => vars[name]);
  }
  if (Array.isArray(value)) {
    return value.map((each) => fill(each, vars));
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, fill(each, vars)]));
};

const at = (body, path) => path.split('.').reduce((found, key) => found[key], body);

/**
 * Runs one scenario on `adapter`: `world(owner)` makes the team and answers `{ team, home, 'user.<name>' }`,
 * `call(who, method, path, body)` answers `{ status, body, headers }`, and `token(email)` is the last one mailed to that address.
 */
async function runScenario(adapter, scenario, expect) {
  const vars = await adapter.world(scenario.owner ?? 'ada');
  for (const [index, one] of scenario.steps.entries()) {
    const [method, path] = one.call.split(' ');
    const label = `${index} ${one.who ?? 'link'} ${one.call}`;
    const answer = await adapter.call(one.who, method, fill(path, vars), fill(one.body, vars));
    expect([label, answer.status, answer.body?.code]).toEqual([label, one.status, one.code]);
    if (one.shape) {
      expect([label, shapeOf(answer.body)]).toEqual([label, one.shape]);
    }
    if (one.match) {
      expect({ label, ...answer.body }).toMatchObject({ label, ...one.match });
    }
    if (one.retryAfter) {
      expect(Number(answer.headers['retry-after'])).toBeGreaterThan(0);
    }
    for (const [name, from] of Object.entries(one.save ?? {})) {
      vars[name] = at(answer.body, from);
    }
    for (const [name, email] of Object.entries(one.mailed ?? {})) {
      vars[name] = await adapter.token(email);
    }
  }
}

module.exports = { PEOPLE, LISTED, TEAM_NAME, SCENARIOS, shapeOf, runScenario };
