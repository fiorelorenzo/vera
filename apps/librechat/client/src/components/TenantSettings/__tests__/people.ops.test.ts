import { EMPTY_STAGED } from '../ops';
import { everybodyHolds, holding, permissionEdits } from '../people/accounts';
import { CAPABILITIES, capKey, heldBy } from '../labels';
import {
  addPersonRequest,
  addRoleRequest,
  browsersWithoutOwner,
  peopleOf,
  emailProblem,
  grantsOf,
  isEmail,
  newRole,
  normalizeEmail,
  orderGrants,
  ROLE_KEYS,
  ROLE_NAME_MAX,
  roleNameProblem,
  roleShapeProblems,
  scopeComplete,
  scopeList,
  scopeOf,
} from '../people/ops';
import type { Scope } from '../people/ops';

const config = {
  access: { owner: 'Owner@Example.com' },
  roles: [
    { name: 'Sales', members: ['sam@example.com', 'Kim@example.com'], grants: ['browser.use'] },
    { name: 'Boss', admin: true, members: [] },
    { name: 'Empty', grants: [] },
  ],
  servers: [
    { name: 'browser-sam', owner: 'sam@example.com' },
    { name: 'browser', transport: {} },
    { name: 'crm' },
  ],
};

describe('email validation', () => {
  it('takes a plain address and lowercases it', () => {
    expect(isEmail('  New.Person@Example.com ')).toBe(true);
    expect(normalizeEmail('  New.Person@Example.com ')).toBe('new.person@example.com');
    expect(emailProblem('new.person@example.com', config)).toBeNull();
  });

  it('refuses what is not an address, in a kind the form can put into words', () => {
    for (const bad of [
      'sam',
      'sam@',
      '@example.com',
      'sam@example',
      'a b@example.com',
      'a..b@example.com',
      'sam@exa mple.com',
    ]) {
      expect(emailProblem(bad, config)).toEqual({ kind: 'invalid' });
    }
  });

  it('says nothing is wrong yet while nothing is typed, so the form shows no problem', () => {
    expect(emailProblem('', config)).toEqual({ kind: 'empty' });
    expect(emailProblem('   ', config)).toEqual({ kind: 'empty' });
  });

  it('refuses the owner and anyone already in a role, whatever the case', () => {
    expect(emailProblem('OWNER@example.com', config)).toEqual({ kind: 'owner' });
    expect(emailProblem('SAM@example.com', config)).toEqual({ kind: 'taken', role: 'Sales' });
    expect(emailProblem('kim@example.com', config)).toEqual({ kind: 'taken', role: 'Sales' });
  });

  it('copes with a configuration that has no roles or no owner', () => {
    expect(emailProblem('a@example.com', {})).toBeNull();
    expect(emailProblem('a@example.com', undefined)).toBeNull();
  });
});

describe('role name validation', () => {
  it('accepts a new name', () => {
    expect(roleNameProblem('Support', config)).toBeNull();
    expect(roleNameProblem('x'.repeat(ROLE_NAME_MAX), config)).toBeNull();
  });

  it('is required, and spaces alone are nothing', () => {
    expect(roleNameProblem('', config)).toEqual({ kind: 'empty' });
    expect(roleNameProblem('   ', config)).toEqual({ kind: 'empty' });
  });

  it('is at most 40 characters', () => {
    expect(ROLE_NAME_MAX).toBe(40);
    expect(roleNameProblem('x'.repeat(ROLE_NAME_MAX + 1), config)).toEqual({ kind: 'long' });
  });

  it('is unique, whatever the case', () => {
    expect(roleNameProblem('sales', config)).toEqual({ kind: 'taken' });
    expect(roleNameProblem(' SALES ', config)).toEqual({ kind: 'taken' });
  });

  it('refuses the names the schema keeps for the system', () => {
    for (const name of ['user', 'USER', 'Admin', 'members', 'permissions']) {
      expect(roleNameProblem(name, config)).toEqual({ kind: 'reserved' });
    }
    // The schema compares `members` and `permissions` exactly.
    expect(roleNameProblem('Members', config)).toBeNull();
  });
});

describe('capabilities', () => {
  it('names every capability in the order a person reads them, each with a name and a help key', () => {
    expect(CAPABILITIES).toEqual([
      'settings.read',
      'settings.write',
      'credentials.write',
      'users.manage',
      'browser.use',
      'skills.create',
      'connectors.add_supported',
      'connectors.add_custom',
      'browsers.add',
      'secrets.write',
      'sharing',
      'sharing.guests',
      'sharing.public',
      'outside.connect',
      'desktop.use',
      'accounts.google',
      'accounts.services',
      'accounts.whatsapp',
      'accounts.telegram',
      'accounts.machine',
      'accounts.plan',
      'accounts.github',
      'accounts.key',
    ]);
    expect(CAPABILITIES.map((c) => capKey(c))).toEqual([
      'com_tenant_settings_cap_settings_read',
      'com_tenant_settings_cap_settings_write',
      'com_tenant_settings_cap_credentials_write',
      'com_tenant_settings_cap_users_manage',
      'com_tenant_settings_cap_browser_use',
      'com_tenant_settings_cap_skills_create',
      'com_tenant_settings_cap_connectors_add_supported',
      'com_tenant_settings_cap_connectors_add_custom',
      'com_tenant_settings_cap_browsers_add',
      'com_tenant_settings_cap_secrets_write',
      'com_tenant_settings_cap_sharing',
      'com_tenant_settings_cap_sharing_guests',
      'com_tenant_settings_cap_sharing_public',
      'com_tenant_settings_cap_outside_connect',
      'com_tenant_settings_cap_desktop_use',
      'com_tenant_settings_cap_accounts_google',
      'com_tenant_settings_cap_accounts_services',
      'com_tenant_settings_cap_accounts_whatsapp',
      'com_tenant_settings_cap_accounts_telegram',
      'com_tenant_settings_cap_accounts_machine',
      'com_tenant_settings_cap_accounts_plan',
      'com_tenant_settings_cap_accounts_github',
      'com_tenant_settings_cap_accounts_key',
    ]);
    expect(capKey('users.manage', '_help')).toBe('com_tenant_settings_cap_users_manage_help');
  });

  it('keeps ticked grants in the list order, whatever order they were ticked in, and drops unknown names', () => {
    expect(orderGrants(['browser.use', 'settings.read', 'nonsense'])).toEqual([
      'settings.read',
      'browser.use',
    ]);
    expect(grantsOf(undefined)).toEqual([]);
    expect(grantsOf(['browser.use', 'settings.write'])).toEqual(['settings.write', 'browser.use']);
  });
});

describe('what a grant already holds', () => {
  it('shows the additions as held by `settings.write`, and a browser profile by `browser.use` too', () => {
    expect(heldBy('connectors.add_custom', ['settings.read', 'settings.write'])).toBe(
      'settings.write',
    );
    expect(heldBy('browsers.add', ['browser.use'])).toBe('browser.use');
    expect(heldBy('browsers.add', ['browser.use', 'settings.write'])).toBe('settings.write');
  });

  it('leaves an addition switchable for a role that holds neither', () => {
    expect(heldBy('connectors.add_supported', ['settings.read', 'browser.use'])).toBeUndefined();
    expect(heldBy('connectors.add_custom', ['connectors.add_supported'])).toBeUndefined();
    expect(heldBy('settings.write', ['settings.write'])).toBeUndefined();
  });
});

describe('everything or only these', () => {
  it('reads an empty list, a missing list and any list holding * as everything', () => {
    for (const list of [undefined, null, [], ['*'], ['a', '*']]) {
      expect(scopeOf(list)).toEqual({ mode: 'all', ids: [] });
    }
  });

  it('reads a list of names as only these', () => {
    expect(scopeOf(['vera', 'ops'])).toEqual({ mode: 'only', ids: ['vera', 'ops'] });
  });

  it('stores everything as ["*"], never as an empty list the schema refuses', () => {
    expect(scopeList({ mode: 'all', ids: [] })).toEqual(['*']);
    expect(scopeList({ mode: 'all', ids: ['stale'] })).toEqual(['*']);
    expect(scopeList({ mode: 'only', ids: ['vera'] })).toEqual(['vera']);
  });

  it('round-trips both ways', () => {
    for (const list of [['*'], ['vera'], ['vera', 'ops']]) {
      expect(scopeList(scopeOf(list))).toEqual(list);
    }
    expect(scopeList(scopeOf([]))).toEqual(['*']);
  });

  it('cannot be saved as only these with nothing ticked', () => {
    expect(scopeComplete({ mode: 'only', ids: [] })).toBe(false);
    expect(scopeComplete({ mode: 'only', ids: ['vera'] })).toBe(true);
    expect(scopeComplete({ mode: 'all', ids: [] })).toBe(true);
  });
});

describe('add a person', () => {
  it('appends the lowercase email to the role at its index', () => {
    expect(addPersonRequest(config, 0, ' New@Example.com ', 'rev1')).toEqual({
      ops: [{ op: 'append', path: ['roles', 0, 'members'], value: 'new@example.com' }],
      expectedRevision: 'rev1',
    });
  });

  it('sets a list of one when the role has no members written yet, because append needs a list', () => {
    expect(addPersonRequest(config, 1, 'a@example.com', 'rev1').ops).toEqual([
      { op: 'set', path: ['roles', 1, 'members'], value: ['a@example.com'] },
    ]);
    expect(addPersonRequest(config, 2, 'a@example.com', 'rev1').ops).toEqual([
      { op: 'set', path: ['roles', 2, 'members'], value: ['a@example.com'] },
    ]);
  });

  it('never carries a credential or a file', () => {
    const request = addPersonRequest(config, 0, 'a@example.com', 'r');
    expect(request.credentials).toBeUndefined();
    expect(request.files).toBeUndefined();
  });
});

describe('add a role', () => {
  const everything: Scope = { mode: 'all', ids: [] };

  it('builds a role that fits the schema field list: required keys present, no unknown key', () => {
    const role = newRole({
      name: '  Support ',
      grants: ['browser.use', 'settings.read'],
      voices: { mode: 'only', ids: ['vera'] },
      connectors: everything,
    });
    expect(role).toEqual({
      name: 'Support',
      capabilities: {},
      members: [],
      grants: ['settings.read', 'browser.use'],
      voices: ['vera'],
      connectors: ['*'],
    });
    expect(roleShapeProblems(role)).toEqual([]);
    for (const key of Object.keys(role)) expect(ROLE_KEYS).toContain(key);
    expect(role).toHaveProperty('capabilities');
  });

  it('is never an administrator role and has nobody in it', () => {
    const role = newRole({ name: 'x', grants: [], voices: everything, connectors: everything });
    expect(role).not.toHaveProperty('admin');
    expect(role.members).toEqual([]);
    expect(role.grants).toEqual([]);
  });

  it('is found wrong when it breaks the field list', () => {
    expect(roleShapeProblems({ name: 'x' })).toContain('missing capabilities');
    expect(roleShapeProblems({ name: 'x', capabilities: {}, extra: 1 })).toContain(
      'unknown key extra',
    );
    expect(roleShapeProblems({ name: 'x', capabilities: {}, grants: ['nope'] })).toContain(
      'grants must be known capabilities',
    );
    expect(roleShapeProblems({ name: 'x', capabilities: {}, voices: [] })).toContain(
      'voices must be a non-empty list of texts',
    );
    expect(
      roleShapeProblems({ name: 'x', capabilities: {}, admin: true, grants: ['users.manage'] }),
    ).toContain('an administrator role carries no grants');
  });

  it('is appended to the end of the roles, or set when there are none written', () => {
    const role = newRole({
      name: 'Support',
      grants: [],
      voices: everything,
      connectors: everything,
    });
    expect(addRoleRequest(config, role, 'rev2')).toEqual({
      ops: [{ op: 'append', path: ['roles'], value: role }],
      expectedRevision: 'rev2',
    });
    expect(addRoleRequest({}, role, 'rev2').ops).toEqual([
      { op: 'set', path: ['roles'], value: [role] },
    ]);
    expect(addRoleRequest({ roles: [] }, role, 'rev2').ops).toEqual([
      { op: 'set', path: ['roles'], value: [role] },
    ]);
  });
});

describe('several people', () => {
  it('finds the browser connectors that have no owner', () => {
    expect(browsersWithoutOwner(config).map((s) => s.name)).toEqual(['browser']);
    expect(browsersWithoutOwner({})).toEqual([]);
  });
});

describe('the people a browser may be given to', () => {
  it('are the owner, the members of the roles and the owners of servers, lowercase, sorted and once each', () => {
    expect(
      peopleOf({
        access: { owner: 'Luca@Example.com' },
        roles: [{ name: 'Sales', members: ['giulia@example.com', 'LUCA@example.com'] }],
        servers: [{ name: 'browser-sam', owner: 'Sam@Example.com' }, { name: 'notes' }],
      }),
    ).toEqual(['giulia@example.com', 'luca@example.com', 'sam@example.com']);
    expect(peopleOf({})).toEqual([]);
  });
});

describe('the permissions of one’s own accounts', () => {
  const file = (ownAccounts?: string) => ({
    access: { owner: 'o@example.com', ...(ownAccounts ? { ownAccounts } : {}) },
    roles: [{ name: 'sales', capabilities: {}, grants: ['sharing'] }],
  });

  it('gives a kind as a grant of each block, and takes it back', () => {
    const edits = permissionEdits(file('by-permission'), EMPTY_STAGED, { google: (i) => i === 1 });
    expect(edits).toEqual([
      [
        ['roles', 0, 'grants'],
        ['sharing', 'accounts.google'],
      ],
    ]);
  });

  it('keeps everybody else what an older file gave them, when one of the three is first taken', () => {
    // Nothing is written while nothing is taken from anybody.
    expect(permissionEdits(file(), EMPTY_STAGED, { machine: () => true })).toEqual([]);
    const edits = permissionEdits(file(), EMPTY_STAGED, { machine: (i) => i === 0 });
    expect(edits).toEqual([
      [
        ['access', 'member', 'grants'],
        ['accounts.machine', 'accounts.plan', 'accounts.github'],
      ],
      [
        ['roles', 0, 'grants'],
        ['sharing', 'accounts.plan', 'accounts.github'],
      ],
      [['access', 'ownAccounts'], 'by-permission'],
    ]);
  });

  it('counts a kind held through a wider grant, and gives a new role what every block holds', () => {
    const wider = { roles: [{ name: 'a', grants: ['settings.write'] }] };
    expect(holding(wider, EMPTY_STAGED, ['roles', 0], 'browser')).toBe('other');
    expect(holding(wider, EMPTY_STAGED, ['roles', 0], 'google')).toBe('other');
    const everybody = {
      access: { member: { grants: ['accounts.google'] } },
      roles: [{ name: 'a', grants: ['accounts.google', 'accounts.telegram'] }],
    };
    expect(everybodyHolds(everybody)).toEqual(['accounts.google']);
  });
});
