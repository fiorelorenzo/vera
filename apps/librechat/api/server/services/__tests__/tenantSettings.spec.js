const { mkdtempSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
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

  it('takes the members of the roles it knows and nothing else, which the configuration it started with has to agree with', async () => {
    put(view(['ann@example.com', 'bea@example.com'], { serverOwners: {}, owner: bea.email }));
    await eventually(() => can(bea, 'skills.create'));
    expect(accessOf(bea).kind).toBe('custom');
    expect(accessOf({ email: START.owner }).kind).toBe('admin');
    const { tenantAccess } = require('../tenantAccess');
    expect(tenantAccess().serverOwners).toEqual(START.serverOwners);
  });

  it('keeps the members a role started with while the file defines the role differently', async () => {
    put(
      view(['ann@example.com', 'bea@example.com'], {
        roles: [{ name: 'crew', members: ['ann@example.com', 'bea@example.com'], grants: [] }],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(can(bea, 'skills.create')).toBe(false);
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
