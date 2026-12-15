const { execFileSync } = require('node:child_process');
const path = require('node:path');

const mockSetResolver = jest.fn();
/* Not `virtual`: `@librechat/api` exists, and a virtual mock of an existing module is keyed by its bare name while the
 * require from `tenantMcp.js` resolves to the real path, so on a cold cache the real setter ran and the trunk suite
 * failed this file every time (measured 2026-10-22). Every other spec mocks it the same way. */
jest.mock('@librechat/api', () => ({
  setTenantPlaceholderResolver: (...args) => mockSetResolver(...args),
}));

const { resolveTenantPlaceholders, registerTenantPlaceholders } = require('../tenantMcp');
const { bankOf } = require('../tenantAccess');

const SRC = path.resolve(__dirname, '../../../../../../src');
const KEY = 'k'.repeat(64);
const ADA = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com' };
const BOB = { id: '65f0c0ffee0123456789abce', email: 'Bob@Example.com' };
const OWNER = { id: '65f0c0ffee0123456789aaaa', email: 'owner@example.com' };

const tenant = {
  access: {
    owner: 'owner@example.com',
    ownerUserId: '65f0c0ffee0123456789aaaa',
    member: { grants: [], voices: ['*'], connectors: ['*'] },
  },
  roles: [],
  servers: [{ name: 'hindsight', memory: 'personal', scope: 'user', identity: 'vera' }],
  inbox: { senders: [] },
};

const env = (set) => {
  for (const [name, value] of Object.entries(set)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
};

const verifyWithCore = (value, aud, now = Date.now()) => {
  const script = `import(${JSON.stringify(path.join(SRC, 'secrets/identity.mjs'))}).then((m) => process.stdout.write(JSON.stringify(m.verifyIdentity(process.argv[1], process.argv[2], { now: ${now}, aud: process.argv[3] }))));`;
  return JSON.parse(
    execFileSync(process.execPath, ['-e', script, value, KEY, aud], { encoding: 'utf8' }),
  );
};

/** What `src/tenant/memory-bank.mjs` names the bank of each person (`null` for a refusal). */
const coreBanks = (people) => {
  const script = `
    const bank = await import(${JSON.stringify(path.join(SRC, 'tenant/memory-bank.mjs'))});
    const scope = await import(${JSON.stringify(path.join(SRC, 'tenant/scope.mjs'))});
    const tenant = ${JSON.stringify(tenant)};
    const out = {};
    for (const p of JSON.parse(process.argv[1])) {
      try { out[p.id] = bank.bankFor(tenant, scope.callerOf(tenant, { userId: p.id, email: p.email })); } catch { out[p.id] = null; }
    }
    process.stdout.write(JSON.stringify(out));`;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(people)], {
      encoding: 'utf8',
    }),
  );
};

const exportOf = () => {
  const script = `
    const { accessForHead } = await import(${JSON.stringify(path.join(SRC, 'tenant/access-export.mjs'))});
    process.stdout.write(JSON.stringify(accessForHead(${JSON.stringify(tenant)})));`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
};

beforeEach(() => {
  mockSetResolver.mockClear();
  env({ VERA_IDENTITY_KEY: KEY, TENANT_ACCESS: exportOf() });
});

afterEach(() =>
  env({
    VERA_IDENTITY_KEY: undefined,
    TENANT_ACCESS: undefined,
  }),
);

describe('per-person MCP placeholders (the api half)', () => {
  it('fills the identity of the session user for the audience named, as the host verifies it', () => {
    const forAda = resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ADA);
    const forBob = resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', BOB);
    expect(verifyWithCore(forAda, 'dispatch')).toMatchObject({
      ok: true,
      identity: { userId: ADA.id, email: 'ada@example.com' },
    });
    expect(verifyWithCore(forBob, 'dispatch')).toMatchObject({
      ok: true,
      identity: { userId: BOB.id, email: 'bob@example.com' },
    });
    // an audience is its own: the dispatch value is no good for the watcher
    expect(verifyWithCore(forAda, 'watch').ok).toBe(false);
    expect(
      verifyWithCore(resolveTenantPlaceholders('{{VERA_IDENTITY:watch}}', ADA), 'watch').ok,
    ).toBe(true);
  });

  it('signs a fresh value every time: a value minted a minute ago is not the one sent now', async () => {
    const first = resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ADA);
    const sixtyOneSecondsLater = Date.now() + 61_000;
    expect(verifyWithCore(first, 'dispatch', sixtyOneSecondsLater).ok).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ADA);
    expect(second).not.toBe(first);
    expect(verifyWithCore(second, 'dispatch', sixtyOneSecondsLater).ok).toBe(true);
  });

  it('sends the call unidentified, never as someone else, with no key or an unusable session', () => {
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', undefined)).toBe('');
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', { id: ADA.id })).toBe('');
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', { email: ADA.email })).toBe('');
    env({ VERA_IDENTITY_KEY: undefined });
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ADA)).toBe('');
    env({ VERA_IDENTITY_KEY: 'short' });
    expect(resolveTenantPlaceholders('{{VERA_IDENTITY:dispatch}}', ADA)).toBe('');
  });

  it('names each person memory bank like packages/core does, and leaves it literal when it must refuse', () => {
    const people = [
      OWNER,
      { id: OWNER.id, email: 'someone-else@example.com' },
      { id: 'other-owner-id', email: ' OWNER@example.com ' },
      ADA,
      BOB,
      { id: '65F0C0FFEE0123456789ABCF', email: 'upper@example.com' },
      { id: 'has_underscore', email: 'u@example.com' },
      { id: 'has.dot', email: 'd@example.com' },
      { id: '', email: 'none@example.com' },
      { id: 'x'.repeat(65), email: 'long@example.com' },
    ];
    const expected = coreBanks(people);
    for (const person of people) {
      const bank = bankOf(person);
      expect([person.id, bank]).toEqual([person.id, expected[person.id]]);
      const url = resolveTenantPlaceholders(
        'http://127.0.0.1:8888/v1/default/banks/{{VERA_USER_BANK}}',
        person,
      );
      expect(url).toBe(
        bank == null
          ? 'http://127.0.0.1:8888/v1/default/banks/{{VERA_USER_BANK}}'
          : `http://127.0.0.1:8888/v1/default/banks/${bank}`,
      );
    }
    expect(bankOf(OWNER)).toBe('vera');
    expect(bankOf(ADA)).toBe(`vera-${ADA.id}`);
    expect(bankOf(undefined)).toBeNull();
  });

  it('fills {{VERA_USER_KEY}} with the lowercased session user id and leaves it literal when unsafe', () => {
    const header = 'by:{{VERA_USER_KEY}}';
    expect(resolveTenantPlaceholders(header, ADA)).toBe(`by:${ADA.id}`);
    expect(resolveTenantPlaceholders(header, { id: '65F0C0FFEE0123456789ABCF' })).toBe(
      'by:65f0c0ffee0123456789abcf',
    );
    expect(resolveTenantPlaceholders(header, OWNER)).toBe(`by:${OWNER.id}`);
    for (const bad of [{ id: 'has_underscore' }, { id: '' }, { id: 'x'.repeat(65) }, undefined]) {
      expect(resolveTenantPlaceholders(header, bad)).toBe(header);
    }
  });

  it('signs the voice of the agent that makes the call into the workspace identity only', () => {
    env({ VERA_IDENTITY_KEY: KEY, TENANT_VOICE_AGENTS: JSON.stringify({ agent_a: 'chat' }) });
    try {
      const claims = (value) =>
        JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
      const header = '{{VERA_IDENTITY:workspace}}';
      const own = resolveTenantPlaceholders(header, ADA, { agentId: 'agent_a' });
      expect(claims(own)).toMatchObject({ aud: 'workspace', voice: 'chat' });
      expect(verifyWithCore(own, 'workspace').identity).toMatchObject({ voice: 'chat' });
      expect(
        claims(resolveTenantPlaceholders(header, ADA, { agentId: 'agent_x' })),
      ).not.toHaveProperty('voice');
      expect(claims(resolveTenantPlaceholders(header, ADA))).not.toHaveProperty('voice');
      expect(
        claims(resolveTenantPlaceholders('{{VERA_IDENTITY:pages}}', ADA, { agentId: 'agent_a' })),
      ).not.toHaveProperty('voice');
    } finally {
      env({ VERA_IDENTITY_KEY: undefined, TENANT_VOICE_AGENTS: undefined });
    }
  });

  it('signs for a minute unless the call asks for longer, and never past the longest an identity may live', () => {
    env({ VERA_IDENTITY_KEY: KEY, TENANT_VOICE_AGENTS: JSON.stringify({ agent_a: 'chat' }) });
    try {
      const life = (value) => {
        const c = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
        return c.exp - c.iat;
      };
      const header = '{{VERA_IDENTITY:workspace}}';
      expect(life(resolveTenantPlaceholders(header, ADA, { agentId: 'agent_a' }))).toBe(60);
      const long = resolveTenantPlaceholders(header, ADA, {
        agentId: 'agent_a',
        identityTtlSec: 300,
      });
      expect(life(long)).toBe(300);
      expect(verifyWithCore(long, 'workspace').identity).toMatchObject({ voice: 'chat' });
      expect(
        resolveTenantPlaceholders(header, ADA, { agentId: 'agent_a', identityTtlSec: 301 }),
      ).toBe('');
    } finally {
      env({ VERA_IDENTITY_KEY: undefined, TENANT_VOICE_AGENTS: undefined });
    }
  });

  it('registers the resolver', () => {
    registerTenantPlaceholders();
    expect(mockSetResolver).toHaveBeenCalledWith(resolveTenantPlaceholders);
  });
});
