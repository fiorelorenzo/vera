const { execFileSync } = require('node:child_process');
const path = require('node:path');
const access = require('../tenantAccess');

const SRC = path.resolve(__dirname, '../../../../../../src');

const PEOPLE = [
  'owner@example.com',
  ' Owner@Example.COM ',
  'boss@example.com',
  'sam@example.com',
  'olga@example.com',
  'rando@example.com',
  /* In two roles, in a role and `member.members`, and in `member.members` alone. */
  'dot@example.com',
  'mia@example.com',
  'mel@example.com',
  /* No empty address: the services give it no role, since that is somebody outside the installation, whom the head knows by role and never by address. */
];
const VOICES = ['support', 'sales-bot', 'other', 'sam-private'];
/** Whose a record is: the stamps a record may carry (none is the owner's) and the people who may ask, with the owner's head id too. */
const STAMPS = [null, '', 'x', 'u0', 'someone-else'];
const OWNERS = [
  ...PEOPLE.map((email) => ({ id: 'x', email })),
  { id: 'u0', email: 'rando@example.com' },
  { id: '', email: 'owner@example.com' },
];
const SERVERS = [
  'dispatch',
  'watch',
  'skills',
  'artifacts',
  'crm',
  'wiki',
  'browser-sam',
  'browser-olga',
  'notes',
  'hindsight',
];

/** The tenant file's access shape, as `packages/core` resolves it: roles, one erased voice list, owned servers. */
const tenantFixture = () => ({
  access: {
    owner: 'Owner@Example.com',
    ownerUserId: 'u0',
    agents: 'personal',
    member: {
      grants: ['settings.read'],
      voices: ['support', 'other'],
      connectors: ['wiki', 'dispatch'],
      sections: ['skills', 'files', 'artifacts'],
      models: ['claude/haiku'],
      cannotConnect: ['google', 'whatsapp'],
      members: ['Mia@example.com', 'mel@example.com'],
    },
  },
  roles: [
    {
      name: 'root',
      admin: true,
      members: ['boss@example.com'],
      grants: [],
      voices: ['*'],
      connectors: ['*'],
      voicePicker: true,
    },
    {
      name: 'sales',
      admin: false,
      members: ['Sam@Example.com', 'Dot@example.com'],
      grants: ['browser.use'],
      cannotConnect: ['google'],
      voices: ['support'],
      connectors: ['crm', 'dispatch'],
      sections: ['agents', 'schedules', 'connections'],
      models: ['claude/haiku', 'claude/sonnet'],
      voicePicker: true,
    },
    {
      name: 'ops',
      admin: false,
      members: ['olga@example.com', 'dot@example.com', 'mia@example.com'],
      grants: ['browser.use', 'settings.read'],
      voices: [],
      connectors: ['crm', 'browser-sam', 'browser-olga'],
      sections: [],
    },
  ],
  servers: [
    { name: 'dispatch' },
    { name: 'watch' },
    { name: 'skills' },
    { name: 'artifacts' },
    { name: 'crm' },
    { name: 'wiki' },
    {
      name: 'browser-sam',
      owner: 'sam@example.com',
      transport: { kind: 'streamable-http', url: 'http://127.0.0.1:9/handoff/sam' },
    },
    {
      name: 'browser-olga',
      owner: 'Olga@example.com',
      transport: { kind: 'streamable-http', url: 'http://127.0.0.1:9/handoff/olga' },
    },
    // A connector a person added for themselves: an owner and nothing else that makes it a browser.
    {
      name: 'notes',
      owner: 'sam@example.com',
      transport: { kind: 'streamable-http', url: 'https://notes.example.com/mcp' },
    },
    { name: 'hindsight', scope: 'user', identity: 'vera' },
  ],
  // A voice of one person is that person's alone, an administrator included.
  voices: [{ id: 'support' }, { id: 'sam-private', owner: 'Sam@Example.com' }],
  inbox: { senders: [] },
});

/**
 * What the host answers about every person, voice and server (`access-answers.mjs`, the module the committed answer sheets are made
 * from), plus what the head is told.
 */
function coreAnswers() {
  const script = `
    const sheet = await import(${JSON.stringify(path.join(SRC, 'tenant/access-answers.mjs'))});
    const cap = await import(${JSON.stringify(path.join(SRC, 'tenant/capabilities.mjs'))});
    const exp = await import(${JSON.stringify(path.join(SRC, 'tenant/access-export.mjs'))});
    const tenant = ${JSON.stringify(tenantFixture())};
    const { people, voices, servers, owners, stamps } = JSON.parse(process.argv[1]);
    const answers = Object.fromEntries(people.map((who) => [who, sheet.answersOf(tenant, who, { voices, servers })]));
    const owning = owners.map((who) => ({ who, owns: sheet.ownershipOf(tenant, who, stamps) }));
    process.stdout.write(JSON.stringify({ export: exp.accessForHead(tenant), capabilities: cap.CAPABILITIES, answers, owning }));
  `;
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      script,
      JSON.stringify({
        people: PEOPLE,
        voices: VOICES,
        servers: SERVERS,
        owners: OWNERS,
        stamps: STAMPS,
      }),
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(out);
}

const setEnv = (exported) => {
  if (exported) {
    process.env.TENANT_ACCESS = JSON.stringify(exported);
  } else {
    delete process.env.TENANT_ACCESS;
  }
};

afterEach(() => {
  delete process.env.TENANT_ACCESS;
});

describe('tenantAccess against packages/core (the host rule)', () => {
  it('answers like capabilities.mjs and scope.mjs for every person, voice and connector', () => {
    const { export: exported, capabilities, answers } = coreAnswers();
    setEnv(exported);
    for (const who of PEOPLE) {
      const user = { id: 'x', email: who };
      const expected = answers[who];
      expect(access.accessOf(user).kind).toBe(expected.kind);
      expect([who, access.accessOf(user).models]).toEqual([who, expected.models]);
      expect([who, access.cannotConnect(user)]).toEqual([who, expected.cannotConnect]);
      for (const capability of capabilities) {
        expect([who, capability, access.can(user, capability)]).toEqual([
          who,
          capability,
          expected.grants.includes(capability),
        ]);
      }
      for (const voice of VOICES) {
        expect([who, voice, access.canUseVoice(user, voice)]).toEqual([
          who,
          voice,
          expected.voices.includes(voice),
        ]);
      }
      for (const server of SERVERS) {
        expect([who, server, access.canReachConnector(user, server)]).toEqual([
          who,
          server,
          expected.reaches.includes(server),
        ]);
      }
    }
  });

  it("answers the head's own questions as the host's roles and grants say", () => {
    const { export: exported, answers } = coreAnswers();
    setEnv(exported);
    for (const who of PEOPLE) {
      const user = { id: 'x', email: who };
      const { kind, roles } = answers[who];
      const email = who.trim().toLowerCase();
      // A key granted to a role is spent by whoever holds the role, and by an administrator.
      for (const role of ['root', 'sales', 'ops', 'member']) {
        expect([who, role, access.holdsGrant(user, [`role:${role}`])]).toEqual([
          who,
          role,
          kind === 'admin' || (email !== '' && roles.includes(role)),
        ]);
      }
      // The role an invitation gives is the person's one role on the head; the owner and a person in no role have none.
      const listed =
        email === 'owner@example.com' || roles[0] === 'member'
          ? null
          : { name: roles[0], admin: kind === 'admin' };
      expect([who, access.rosterRoleOf(who)]).toEqual([who, email === '' ? null : listed]);
      // Who the roster names: whom a chat may be shared with, and who may sign in under the roster policy.
      expect([who, access.isListedAddress(who)]).toEqual([
        who,
        email === 'owner@example.com' ||
          email === 'mel@example.com' ||
          (email !== '' && roles[0] !== 'member'),
      ]);
    }
    expect(access.rosteredEmails()).toContain('mel@example.com');
    // The roles a chat or a project is shared with: the two built-in ones and every declared role but the administrators'.
    expect([...access.sharableRoleNames()]).toEqual(['USER', 'ADMIN', 'sales', 'ops']);
    // Who may make a link for whom: an administrator for anyone but the owner, anyone else only with `users.manage`, for a person who
    // is no administrator and holds nothing they do not.
    const manager = { name: 'leads', members: ['lead@example.com'], grants: ['users.manage'] };
    setEnv({ ...exported, roles: [...exported.roles, manager] });
    const actors = ['owner@example.com', 'boss@example.com', 'lead@example.com', 'sam@example.com'];
    for (const actor of actors) {
      const mine = access.accessOf({ email: actor });
      for (const target of [...actors, 'rando@example.com']) {
        const theirs = access.accessOf({ email: target });
        const may =
          access.can({ email: actor }, 'users.manage') &&
          target !== 'owner@example.com' &&
          (mine.kind === 'admin' ||
            (theirs.kind !== 'admin' && [...theirs.grants].every((each) => mine.grants.has(each))));
        expect([actor, target, access.mayManagePerson({ email: actor }, target).ok]).toEqual([
          actor,
          target,
          may,
        ]);
      }
    }
  });

  it('takes a person listed as an administrator and in another role for an administrator, whatever the order of the file', () => {
    setEnv({
      owner: 'owner@example.com',
      roles: [
        { name: 'sales', members: ['ana@example.com'], grants: [] },
        { name: 'root', admin: true, members: ['ana@example.com'] },
      ],
      member: { grants: [] },
    });
    expect(access.accessOf({ email: 'ana@example.com' }).kind).toBe('admin');
    expect(access.rosterRoleOf('ana@example.com')).toEqual({ name: 'root', admin: true });
    expect(access.holdsGrant({ email: 'ana@example.com' }, ['role:sales'])).toBe(true);
  });

  it('keeps a voice with an owner to that person: the installation owner and another administrator do not hold it', () => {
    const { export: exported } = coreAnswers();
    expect(exported.voiceOwners).toEqual({ 'sam-private': 'sam@example.com' });
    setEnv(exported);
    expect(access.canUseVoice({ id: 'x', email: 'Sam@Example.com' }, 'sam-private')).toBe(true);
    for (const who of [
      'owner@example.com',
      'boss@example.com',
      'olga@example.com',
      'rando@example.com',
      '',
    ]) {
      expect([who, access.canUseVoice({ id: 'x', email: who }, 'sam-private')]).toEqual([
        who,
        false,
      ]);
    }
    expect(access.canUseVoice({ id: 'x', email: 'boss@example.com' }, 'support')).toBe(true);
  });

  it('holds the additions a grant already allowed, and nothing else of them', () => {
    const { export: exported } = coreAnswers();
    setEnv({
      ...exported,
      roles: [
        ...exported.roles,
        { name: 'editors', members: ['ed@example.com'], grants: ['settings.write'] },
        { name: 'adders', members: ['ad@example.com'], grants: ['connectors.add_supported'] },
      ],
    });
    const held = (email) => access.grantsOf({ id: 'x', email }).filter((c) => c.includes('.add'));
    expect(held('ed@example.com')).toEqual([
      'connectors.add_supported',
      'connectors.add_custom',
      'browsers.add',
    ]);
    expect(held('olga@example.com')).toEqual(['browsers.add']);
    expect(held('ad@example.com')).toEqual(['connectors.add_supported']);
    expect(held('rando@example.com')).toEqual([]);
  });

  it('answers like capabilities.mjs for the voice picker of every person', () => {
    const { export: exported, answers } = coreAnswers();
    setEnv(exported);
    for (const who of PEOPLE) {
      expect([who, access.canPickVoice({ id: 'x', email: who })]).toEqual([
        who,
        answers[who].voicePicker,
      ]);
    }
    const user = (email) => ({ id: 'x', email });
    // the person's role decides, an administrator role's switch included; the member role covers the rest
    expect(access.canPickVoice(user('sam@example.com'))).toBe(true);
    expect(access.canPickVoice(user('boss@example.com'))).toBe(true);
    expect(access.canPickVoice(user('olga@example.com'))).toBe(false);
    expect(access.canPickVoice(user('rando@example.com'))).toBe(false);
    expect(access.canPickVoice(user('owner@example.com'))).toBe(false);
    expect(access.canPickVoice(undefined)).toBe(false);
    // the member role's switch covers a person in no role, and an unreadable tenant layer shows nobody a picker
    setEnv({ ...exported, member: { ...exported.member, voicePicker: true } });
    expect(access.canPickVoice(user('rando@example.com'))).toBe(true);
    expect(access.canPickVoice(user('olga@example.com'))).toBe(false);
    process.env.TENANT_ACCESS = 'not json';
    expect(access.canPickVoice(user('sam@example.com'))).toBe(false);
    // plain upstream, with no tenant layer: everyone keeps the picker
    delete process.env.TENANT_ACCESS;
    expect(access.canPickVoice(user('sam@example.com'))).toBe(true);
  });

  it('answers like capabilities.mjs for the sections of every person, with and without the builder', () => {
    const { export: exported, answers } = coreAnswers();
    setEnv(exported);
    for (const who of PEOPLE) {
      expect([who, access.sectionsOf({ id: 'x', email: who })]).toEqual([
        who,
        answers[who].sections,
      ]);
    }
    const user = (email) => ({ id: 'x', email });
    expect(access.sectionsOf(user('sam@example.com'))).toEqual([
      'agents',
      'schedules',
      'connections',
    ]);
    expect(access.sectionsOf(user('olga@example.com'))).toEqual([]);
    expect(access.sectionsOf(user('rando@example.com'))).toEqual(['skills', 'files', 'artifacts']);
    expect(access.sectionsOf(user('owner@example.com'))).toEqual([...access.SECTIONS]);
    // central: nobody has the builder, the owner and the administrators included
    setEnv({ ...exported, agents: 'central' });
    for (const who of ['owner@example.com', 'boss@example.com', 'sam@example.com']) {
      expect([who, access.canSee(user(who), 'agents')]).toEqual([who, false]);
    }
    expect(access.canSee(user('owner@example.com'), 'memory')).toBe(true);
    expect(() => access.canSee(user('sam@example.com'), 'billing')).toThrow(/unknown section/);
  });

  it('fails closed with an unreadable access: no section at all', () => {
    process.env.TENANT_ACCESS = 'not json';
    expect(access.sectionsOf({ id: 'x', email: 'owner@example.com' })).toEqual([]);
  });

  it('requireSection answers 403 to a person without the section and calls next for one with it', () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    const run = (email, section) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      access.requireSection(section)({ user: { id: 'x', email } }, res, next);
      return { res, next };
    };
    const refused = run('rando@example.com', 'memory');
    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(403);
    expect(refused.res.json).toHaveBeenCalledWith({
      code: 'SECTION_NOT_GRANTED',
      section: 'memory',
    });
    expect(run('rando@example.com', 'files').next).toHaveBeenCalled();
    expect(run('owner@example.com', 'approvals').next).toHaveBeenCalled();
    expect(() => access.requireSection('billing')).toThrow(/unknown section/);
  });

  it('answers like ownsRecord in scope.mjs for every person and every stamp', () => {
    const { export: exported, owning } = coreAnswers();
    setEnv(exported);
    for (const { who, owns } of owning) {
      STAMPS.forEach((stamp, index) => {
        expect([who, stamp, access.ownsRecord(who, stamp === null ? undefined : stamp)]).toEqual([
          who,
          stamp,
          owns[index],
        ]);
      });
    }
  });

  it("pins a few ownership vectors by hand: no stamp is nobody's, a stamp is its user's alone, an unreadable access fails closed", () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    expect(access.ownsRecord({ id: 'u0', email: 'rando@example.com' }, undefined)).toBe(false);
    expect(access.ownsRecord({ id: 'x', email: 'OWNER@example.com' }, '')).toBe(false);
    expect(access.ownsRecord({ id: 'x', email: 'sam@example.com' }, undefined)).toBe(false);
    expect(access.ownsRecord({ id: 'x', email: 'sam@example.com' }, 'x')).toBe(true);
    expect(access.ownsRecord({ id: 'x', email: 'owner@example.com' }, 'someone-else')).toBe(false);
    expect(access.ownsRecord(undefined, 'x')).toBe(false);
    expect(access.isOwner({ id: 'u0' })).toBe(true);
    process.env.TENANT_ACCESS = 'not json';
    expect(access.ownsRecord({ id: 'x', email: 'owner@example.com' }, undefined)).toBe(false);
    expect(access.ownsRecord({ id: 'x', email: 'owner@example.com' }, 'x')).toBe(true);
  });

  it('pins a few vectors by hand so the cross-check cannot agree on a wrong rule', () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    const user = (email) => ({ id: 'x', email });
    // the owner and the admin role: everything, but a server owned by another person is that person's alone
    expect(access.can(user('OWNER@example.com'), 'users.manage')).toBe(true);
    expect(access.canReachConnector(user('owner@example.com'), 'crm')).toBe(true);
    expect(access.canReachConnector(user('owner@example.com'), 'browser-sam')).toBe(false);
    expect(access.canReachConnector(user('boss@example.com'), 'browser-sam')).toBe(false);
    expect(access.canReachConnector(user('sam@example.com'), 'browser-sam')).toBe(true);
    // A connector a person added for themselves is theirs alone, whatever role anyone holds: not the owner of the installation, not the
    // administrators, not a role that lists the name (`ops` and `sales` list neither `notes` nor `*`, `root` lists `*`)
    expect(access.canReachConnector(user('sam@example.com'), 'notes')).toBe(true);
    expect(access.canReachConnector(user('SAM@example.com'), 'notes')).toBe(true);
    expect(access.canReachConnector(user('boss@example.com'), 'notes')).toBe(false);
    expect(access.canReachConnector(user('owner@example.com'), 'notes')).toBe(false);
    expect(access.canReachConnector(user('olga@example.com'), 'notes')).toBe(false);
    expect(access.canReachConnector(undefined, 'notes')).toBe(false);
    // the installation's own services follow their capability or section, never a role's `connectors` (sam lists neither
    // watch nor skills; olga lists dispatch nowhere but holds browser.use, which is what the dispatch server's handoffs answer to; the member lists dispatch and holds no grant)
    expect(access.canReachConnector(user('sam@example.com'), 'dispatch')).toBe(true);
    // A handoff is a tool of each browser mount, not a server of its own, so a `handoff-*` name is an ordinary
    // shared server now: only a role's `connectors` reaches it (sam's lists neither it nor `*`), and it no longer rides on browser.use
    expect(access.canReachConnector(user('sam@example.com'), 'handoff-x')).toBe(false);
    expect(access.canReachConnector(user('boss@example.com'), 'handoff-x')).toBe(true);
    expect(access.canReachConnector(user('olga@example.com'), 'dispatch')).toBe(true);
    expect(access.canReachConnector(user('rando@example.com'), 'dispatch')).toBe(false);
    expect(access.canReachConnector(user('olga@example.com'), 'watch')).toBe(true);
    expect(access.canReachConnector(user('olga@example.com'), 'skills')).toBe(false);
    expect(access.canReachConnector(user('rando@example.com'), 'skills')).toBe(true);
    expect(access.canReachConnector(user('sam@example.com'), 'artifacts')).toBe(false);
    // The fixture is a file from before: it keeps machines, plans and GitHub everybody's.
    expect(access.accessOf(user('sam@example.com')).grants).toEqual(
      new Set([
        'browser.use',
        'browsers.add',
        'accounts.machine',
        'accounts.plan',
        'accounts.github',
      ]),
    );
    expect(access.canUseVoice(user('sam@example.com'), 'other')).toBe(false);
    // a declared role with an empty voices list holds every voice
    expect(access.canUseVoice(user('olga@example.com'), 'sales-bot')).toBe(true);
    // everyone else is the member role, and an unnamed caller is a member too
    expect(access.canUseVoice(user('rando@example.com'), 'sales-bot')).toBe(false);
    expect(access.canUseVoice(user('rando@example.com'), 'support')).toBe(true);
    expect(access.can(user('rando@example.com'), 'browser.use')).toBe(false);
    expect(access.can({ id: 'x' }, 'settings.read')).toBe(true);
    expect(access.can(null, 'settings.write')).toBe(false);
  });

  it("gives the owner's learned skills to the owner and the administrators only, and the `skills` section changes nothing", () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    const user = (email, id = 'x') => ({ id, email });
    expect(access.canUseLearnedSkills(user('OWNER@example.com'))).toBe(true);
    expect(access.canUseLearnedSkills(user('anyone@example.com', 'u0'))).toBe(true);
    expect(access.canUseLearnedSkills(user('boss@example.com'))).toBe(true);
    // the member role lists `skills` among its sections and is still refused the learned ones
    expect(access.canSee(user('rando@example.com'), 'skills')).toBe(true);
    expect(access.canUseLearnedSkills(user('rando@example.com'))).toBe(false);
    expect(access.canUseLearnedSkills(user('sam@example.com'))).toBe(false);
    expect(access.canUseLearnedSkills(user(''))).toBe(false);
    expect(access.canUseLearnedSkills(undefined)).toBe(false);
    process.env.TENANT_ACCESS = 'not json';
    expect(access.canUseLearnedSkills(user('owner@example.com'))).toBe(false);
  });

  it('lets a person create a personal skill only with the skills.create capability, an administrator always', () => {
    const { export: exported } = coreAnswers();
    setEnv({
      ...exported,
      roles: [
        ...exported.roles,
        { name: 'writers', admin: false, members: ['wren@example.com'], grants: ['skills.create'] },
      ],
    });
    const user = (email, id = 'x') => ({ id, email });
    expect(access.canCreateSkills(user('owner@example.com'))).toBe(true);
    expect(access.canCreateSkills(user('boss@example.com'))).toBe(true);
    expect(access.canCreateSkills(user('wren@example.com'))).toBe(true);
    expect(access.canCreateSkills(user('rando@example.com'))).toBe(false);
    expect(access.canCreateSkills(undefined)).toBe(false);
    process.env.TENANT_ACCESS = 'not json';
    expect(access.canCreateSkills(user('owner@example.com'))).toBe(false);
  });

  it('owns a personal skill only as its author, whatever the role', () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    const skill = { author: 'u-author' };
    expect(access.ownsPersonalSkill({ id: 'u-author', email: 'a@example.com' }, skill)).toBe(true);
    expect(access.ownsPersonalSkill({ _id: 'u-author' }, skill)).toBe(true);
    expect(access.ownsPersonalSkill({ id: 'u-other', email: 'owner@example.com' }, skill)).toBe(
      false,
    );
    expect(access.ownsPersonalSkill({ id: 'boss', email: 'boss@example.com' }, skill)).toBe(false);
    expect(access.ownsPersonalSkill({ id: '' }, { author: '' })).toBe(false);
    expect(access.ownsPersonalSkill({ id: 'u-author' }, undefined)).toBe(false);
  });

  it('fails closed when TENANT_ACCESS is set but unreadable', () => {
    for (const raw of ['not json', '[]', '"x"']) {
      process.env.TENANT_ACCESS = raw;
      expect(access.tenantActive()).toBe(true);
      const user = { id: 'x', email: 'owner@example.com' };
      expect(access.can(user, 'settings.read')).toBe(false);
      expect(access.canUseVoice(user, 'support')).toBe(false);
      expect(access.canReachConnector(user, 'crm')).toBe(false);
    }
  });

  it('is plain upstream, checking no one, while TENANT_ACCESS is unset or empty', () => {
    for (const raw of [undefined, '', '  ']) {
      if (raw === undefined) {
        delete process.env.TENANT_ACCESS;
      } else {
        process.env.TENANT_ACCESS = raw;
      }
      expect(access.tenantActive()).toBe(false);
      const user = { id: 'x', email: 'anyone@example.com' };
      expect(access.canUseVoice(user, 'support')).toBe(true);
      expect(access.canReachConnector(user, 'crm')).toBe(true);
      expect(access.reachableServers(user, { crm: 1, dispatch: 2 })).toEqual({
        crm: 1,
        dispatch: 2,
      });
      expect(access.canUseLearnedSkills(user)).toBe(true);
      expect(access.canCreateSkills(user)).toBe(true);
      expect(access.ownsPersonalSkill(user, { author: 'someone-else' })).toBe(true);
      expect(access.ownsRecord(user, 'someone-else')).toBe(true);
      expect(access.can(user, 'skills.create')).toBe(true);
      expect(access.can(user, 'settings.read')).toBe(false);
      expect(access.canSee(user, 'approvals')).toBe(true);
      expect(access.bankOf(user)).toBeNull();
    }
  });

  it('parses TENANT_ACCESS once per value, and refuses a capability it does not know', () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    process.env.TENANT_ACCESS = `${process.env.TENANT_ACCESS} `; // a new value: the cache is keyed on it
    const spy = jest.spyOn(JSON, 'parse');
    try {
      access.accessOf({ email: 'sam@example.com' });
      access.accessOf({ email: 'olga@example.com' });
      access.canReachConnector({ email: 'sam@example.com' }, 'crm');
      expect(
        spy.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('"roles"'))
          .length,
      ).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(() => access.can({ email: 'sam@example.com' }, 'settings.nothing')).toThrow(
      /unknown capability/,
    );
  });

  it('exposes settingsAccess booleans only from can()', () => {
    const { export: exported } = coreAnswers();
    setEnv(exported);
    expect(access.settingsAccess({ email: 'owner@example.com' })).toEqual({
      read: true,
      write: true,
      credentials: true,
      users: true,
      owner: true,
    });
    expect(access.settingsAccess({ email: 'olga@example.com' })).toEqual({
      read: true,
      write: false,
      credentials: false,
      users: false,
      owner: false,
    });
    expect(access.settingsAccess({ email: 'sam@example.com' })).toEqual({
      read: false,
      write: false,
      credentials: false,
      users: false,
      owner: false,
    });
    expect(access.settingsAccess(undefined)).toEqual({
      read: true,
      write: false,
      credentials: false,
      users: false,
      owner: false,
    });
  });

  it('lets somebody only in a team reach their own memory and no other server', () => {
    const { export: exported } = coreAnswers();
    setEnv({ ...exported, memoryServer: { name: 'my-archive', identity: 'acme' } });
    const person = { id: '65f0c0ffee0123456789abd0', email: 'owner@example.com', role: 'PERSON' };
    expect(access.bankOf(person)).toBe(`acme-${person.id}`);
    expect(access.canReachConnector(person, 'my-archive')).toBe(true);
    for (const server of SERVERS) {
      expect([server, access.canReachConnector(person, server)]).toEqual([server, false]);
    }
  });

  it('gives a guest nothing, whatever the file says and whoever the address belongs to', () => {
    const { export: exported } = coreAnswers();
    const guestOf = (email) => ({ id: 'g1', email, role: 'GUEST' });
    // the owner's and an administrator's address do not make a guest an administrator
    for (const email of [
      'owner@example.com',
      'boss@example.com',
      'sam@example.com',
      'rando@example.com',
    ]) {
      for (const env of [exported, 'not json']) {
        if (env === 'not json') {
          process.env.TENANT_ACCESS = env;
        } else {
          setEnv(env);
        }
        const guest = guestOf(email);
        expect([email, access.accessOf(guest).kind]).toEqual([email, 'guest']);
        expect(access.grantsOf(guest)).toEqual([]);
        expect(access.settingsAccess(guest)).toEqual({
          read: false,
          write: false,
          credentials: false,
          users: false,
          owner: false,
        });
        expect(access.isOwner(guest)).toBe(false);
        expect(access.bankOf(guest)).toBeNull();
        expect(access.canPickVoice(guest)).toBe(false);
        expect(access.canShareChats(guest)).toBe(false);
        for (const voice of VOICES) {
          expect(access.canUseVoice(guest, voice)).toBe(false);
        }
        for (const server of SERVERS) {
          expect([server, access.canReachConnector(guest, server)]).toEqual([server, false]);
        }
        expect(access.sectionsOf(guest)).toEqual(['artifacts']);
        expect(access.ownsRecord(guest, null)).toBe(false);
        expect(access.ownsRecord(guest, 'g1')).toBe(true);
        expect(access.ownsRecord(guest, 'u0')).toBe(false);
      }
    }
    // without a tenant layer a guest still holds nothing and is nobody's owner
    delete process.env.TENANT_ACCESS;
    const plain = guestOf('owner@example.com');
    expect(access.accessOf(plain).kind).toBe('guest');
    expect(access.isOwner(plain)).toBe(false);
    expect(access.bankOf(plain)).toBeNull();
  });
});

describe('offeredInTurn', () => {
  it('offers the desktop only to a turn its person wrote, and everything else to any turn', () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      serviceServers: { desktop: { capability: 'desktop.use', attended: true }, workspace: {} },
    });
    const written = { req: {} };
    const unwritten = [
      { req: { _isScheduledFire: true } },
      { req: { _isAgentTrigger: true } },
      { req: {}, unattended: true },
      { req: {}, agentResourceType: 'remoteAgent' },
    ];
    expect(access.offeredInTurn('desktop', written)).toBe(true);
    for (const turn of unwritten) {
      expect(access.offeredInTurn('desktop', turn)).toBe(false);
      expect(access.offeredInTurn('workspace', turn)).toBe(true);
    }
  });
});

describe('cannotConnect', () => {
  it('answers what the host resolved for the role of the person, and nothing for an administrator', () => {
    const before = process.env.TENANT_ACCESS;
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      roles: [
        {
          name: 'team',
          members: ['sam@example.com'],
          grants: ['accounts.google'],
          cannotConnect: ['whatsapp'],
        },
      ],
      member: { grants: [], cannotConnect: ['google', 'whatsapp'] },
    });
    let access;
    jest.isolateModules(() => {
      access = require('../tenantAccess');
    });
    expect(access.cannotConnect({ email: 'sam@example.com' })).toEqual(['whatsapp']);
    expect(access.cannotConnect({ email: 'lee@example.com' })).toEqual(['google', 'whatsapp']);
    expect(access.cannotConnect({ email: 'owner@example.com' })).toEqual([]);
    expect(access.can({ email: 'sam@example.com' }, 'accounts.google')).toBe(true);
    expect(access.permissionFrom()).toBe('owner@example.com');
    process.env.TENANT_ACCESS = before;
  });
});
