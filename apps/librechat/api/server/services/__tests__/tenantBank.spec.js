const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { bankFor, fillBank, userKeyOf, BANK_PLACEHOLDER } = require('../tenantBank');

const access = {
  owner: 'owner@example.com',
  ownerUserId: '65f0c0ffee0123456789abcd',
  memoryServer: { name: 'my-archive', identity: 'acme' },
};
const tenant = {
  access: { owner: 'owner@example.com', ownerUserId: access.ownerUserId },
  // The personal server, found by its `memory` field, never by its name (`personalServer`).
  servers: [{ name: 'my-archive', memory: 'personal', identity: 'acme', scope: 'user' }],
};
const owner = { id: access.ownerUserId, email: 'owner@example.com' };
const sam = { id: '65F0C0FFEE0123456789ABCE', email: 'sam@example.com' };
const ada = { id: '65f0c0ffee0123456789abcf', email: 'ada@example.com' };

/** The host's own answer for a caller, from src/tenant/memory-bank.mjs. */
function coreBank(caller) {
  const core = path.resolve(__dirname, '../../../../../../src/tenant/memory-bank.mjs');
  const script = `import(${JSON.stringify(core)}).then((m) => { try { process.stdout.write(JSON.stringify({ bank: m.bankFor(JSON.parse(process.argv[1]), JSON.parse(process.argv[2])) })); } catch (e) { process.stdout.write(JSON.stringify({ throws: true })); } });`;
  return JSON.parse(
    execFileSync(process.execPath, ['-e', script, JSON.stringify(tenant), JSON.stringify(caller)], {
      encoding: 'utf8',
    }),
  );
}

describe('tenantBank', () => {
  it('agrees with src/tenant/memory-bank.mjs for the owner and two other users', () => {
    expect(bankFor(access, owner)).toBe('acme');
    expect(coreBank({ userId: owner.id, isOwner: true })).toEqual({ bank: 'acme' });
    for (const user of [sam, ada]) {
      const expected = coreBank({ userId: user.id, isOwner: false }).bank;
      expect(bankFor(access, user)).toBe(expected);
    }
    expect(bankFor(access, sam)).toBe('acme-65f0c0ffee0123456789abce');
    expect(bankFor(access, sam)).not.toBe(bankFor(access, ada));
  });

  it('knows the owner by email as well as by id', () => {
    expect(bankFor(access, { id: 'anything-1', email: 'Owner@Example.com' })).toBe('acme');
  });

  it('refuses an id that is not safe in a bank name, and a tenant with no memory server', () => {
    expect(() => bankFor(access, { id: 'a/../b', email: 'x@example.com' })).toThrow();
    expect(() => bankFor(access, null)).toThrow();
    expect(coreBank({ userId: 'a/../b', isOwner: false })).toEqual({ throws: true });
    expect(() => bankFor({ owner: 'owner@example.com' }, sam)).toThrow('no memory server');
  });

  it('fills the placeholder per user and leaves a plain URL alone', () => {
    const url = `http://127.0.0.1:8888/v1/default/banks/${BANK_PLACEHOLDER}`;
    expect(fillBank(url, sam, access)).toBe(
      'http://127.0.0.1:8888/v1/default/banks/acme-65f0c0ffee0123456789abce',
    );
    expect(fillBank(url, ada, access)).toMatch(/acme-65f0c0ffee0123456789abcf$/);
    expect(fillBank('http://x/banks/acme', sam, access)).toBe('http://x/banks/acme');
  });

  it('gives somebody only in a team a bank of their own, whoever their address is listed as', () => {
    const person = { id: '65f0c0ffee0123456789abd0', email: access.owner, role: 'PERSON' };
    expect(bankFor(access, person)).toBe(`acme-${person.id}`);
  });

  it('gives a guest no bank, even one whose id would make a safe name', () => {
    const guest = { id: 'a1b2c3', email: 'guest@example.test', role: 'GUEST' };
    expect(() => bankFor(access, guest)).toThrow('a guest has none');
    expect(userKeyOf(guest)).toBeNull();
    expect(userKeyOf({ ...guest, role: 'USER' })).toBe('a1b2c3');
    expect(() => fillBank(`http://x/banks/${BANK_PLACEHOLDER}`, guest, access)).toThrow();
  });
});
