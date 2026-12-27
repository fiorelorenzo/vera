const { mkdtempSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const settings = require('../tenantSettings');
const { accessOf, can, rosterRoleOf } = require('../tenantAccess');

const START = {
  owner: 'owner@example.com',
  serverOwners: { calendar: 'ann@example.com' },
  member: { grants: [] },
  roles: [{ name: 'crew', members: ['ann@example.com'], grants: ['skills.create'] }],
};
const view = (members, extra = {}, tenantId = 'home') => ({
  tenantId,
  revision: members.join(','),
  access: { ...START, roles: [{ ...START.roles[0], members }], ...extra },
});

/** Waits until `check` holds, within seconds: a running reader has to see the change by itself. */
async function eventually(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) {
      throw new Error('the reader never saw it');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const ENV = ['TENANT_ACCESS', 'VERA_TENANT_ID', 'VERA_ACCESS_FILE', 'VERA_SETTINGS_SOURCE'];
let saved;
let dir;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  dir = mkdtempSync(join(tmpdir(), 'tenant-settings-'));
  process.env.TENANT_ACCESS = JSON.stringify(START);
  process.env.VERA_TENANT_ID = 'home';
});

afterEach(() => {
  settings.stop();
  rmSync(dir, { recursive: true, force: true });
  for (const name of ENV) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
});

const bea = { email: 'bea@example.com' };

describe('the file source', () => {
  const put = (value) => {
    const file = process.env.VERA_ACCESS_FILE;
    writeFileSync(`${file}.tmp`, typeof value === 'string' ? value : JSON.stringify(value));
    renameSync(`${file}.tmp`, file);
  };
  beforeEach(() => {
    process.env.VERA_ACCESS_FILE = join(dir, 'access.json');
    delete process.env.VERA_SETTINGS_SOURCE;
  });

  it('takes a person added to a role while running, and keeps the last good list while the file cannot be read', async () => {
    expect(rosterRoleOf(bea.email)).toBeNull();
    expect(can(bea, 'skills.create')).toBe(false);

    put(view(['ann@example.com', 'bea@example.com']));
    await eventually(() => can(bea, 'skills.create'));
    expect(rosterRoleOf(bea.email)).toEqual({ name: 'crew', admin: false });

    put('{"half":');
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(can(bea, 'skills.create')).toBe(true);
  });

  it('takes nothing from a file that says something else differently, which the configuration it started with has to agree with', async () => {
    put(view(['ann@example.com', 'bea@example.com'], { serverOwners: {}, owner: bea.email }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(accessOf(bea).kind).toBe('member');
    expect(accessOf({ email: START.owner }).kind).toBe('admin');
    const { tenantAccess } = require('../tenantAccess');
    expect(tenantAccess().serverOwners).toEqual(START.serverOwners);
  });

  it('keeps the members it last could while anything but the members differs, so nobody moved to a new role falls to member', async () => {
    const start = {
      ...START,
      member: { grants: [], voices: ['*'] },
      roles: [{ name: 'guarded', members: ['ann@example.com'], voices: ['help'], grants: [] }],
    };
    process.env.TENANT_ACCESS = JSON.stringify(start);
    const [guarded] = start.roles;
    const added = { ...start, roles: [{ ...guarded, members: ['ann@example.com', bea.email] }] };
    put({ tenantId: 'home', revision: '1', access: added });
    await eventually(() => accessOf(bea).kind === 'custom');

    // bea moves to a role this head does not have: the render writes the file before the head is recreated.
    const moved = {
      ...start,
      roles: [guarded, { name: 'new', members: [bea.email], voices: ['help'], grants: [] }],
    };
    const { roles: _roles, ...rest } = start;
    const definition = createHash('sha256')
      .update(
        JSON.stringify({ ...rest, roles: start.roles.map(({ members: _m, ...role }) => role) }),
      )
      .digest('hex');
    put({
      tenantId: 'home',
      revision: '2',
      access: moved,
      earlier: [{ definition, roles: added.roles.map(({ name, members }) => ({ name, members })) }],
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(accessOf(bea).voices).toEqual(['help']);
    expect(accessOf({ email: 'ann@example.com' }).voices).toEqual(['help']);

    // With nothing it can take, the head keeps what it started with.
    put({ tenantId: 'home', revision: '3', access: moved });
    await eventually(() => accessOf(bea).kind === 'member');
    expect(accessOf({ email: 'ann@example.com' }).voices).toEqual(['help']);
  });

  it("ignores another tenant's file", async () => {
    put(view(['bea@example.com'], {}, 'other'));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(can(bea, 'skills.create')).toBe(false);
  });
});

describe('the database source', () => {
  it('holds two tenants with different members in one head, sees a change within seconds and keeps the last one while the database is away', async () => {
    process.env.VERA_SETTINGS_SOURCE = 'database';
    const docs = new Map();
    let away = false;
    const publish = (tenantId, members, stamp) =>
      docs.set(tenantId, {
        tenantId,
        stamp,
        revision: stamp,
        view: { access: view(members).access },
      });
    const db = () => ({
      collection: () => ({
        find: () => ({
          toArray: async () => {
            if (away) {
              throw new Error('connect ECONNREFUSED');
            }
            return [...docs.values()].map(({ tenantId, stamp }) => ({ tenantId, stamp }));
          },
        }),
        findOne: async ({ tenantId }) => docs.get(tenantId),
      }),
    });
    publish('bravo', ['ann@example.com'], '1');
    publish('acme', ['bea@example.com'], '1');
    // The installation's own tenant never comes from the database: its head started from a file at least as new.
    publish('home', ['bea@example.com'], '1');
    await settings.start({ db, everyMs: 20 });

    expect(can({ ...bea, tenantId: 'home' }, 'skills.create')).toBe(false);
    const inBravo = { ...bea, tenantId: 'bravo' };
    const inAcme = { ...bea, tenantId: 'acme' };
    expect(can(inAcme, 'skills.create')).toBe(true);
    expect(can(inBravo, 'skills.create')).toBe(false);
    expect(can({ email: 'ann@example.com', tenantId: 'acme' }, 'skills.create')).toBe(false);

    publish('bravo', ['ann@example.com', 'bea@example.com'], '2');
    await eventually(() => can(inBravo, 'skills.create'));

    away = true;
    publish('bravo', ['ann@example.com'], '3');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(can(inBravo, 'skills.create')).toBe(true);
    expect(can(inAcme, 'skills.create')).toBe(true);

    expect(can({ ...bea, tenantId: 'unknown' }, 'skills.create')).toBe(false);

    away = false;
    docs.delete('acme');
    await eventually(() => !can(inAcme, 'skills.create'));
  });
});
