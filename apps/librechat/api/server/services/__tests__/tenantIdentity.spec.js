const { createHmac, createPrivateKey } = require('node:crypto');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  IDENTITY_HEADER,
  signIdentity,
  identityHeaders,
  fillIdentity,
  personOf,
  erasureHeaders,
  exportHeaders,
  OUTSIDE_AUDIENCES,
} = require('../tenantIdentity');
const { IDENTITY_ENV, verifiedClaims, coreVerify } = require('../../../test/identity');

const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const user = { id: '65f0c0ffee0123456789abcd', email: 'Ada@Example.com' };

const originalEnv = { ...process.env };
beforeEach(() => {
  Object.assign(process.env, IDENTITY_ENV);
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const claims = (value) => verifiedClaims(value);

describe('tenantIdentity', () => {
  it('signs what the host verifies (cross-checked against src/secrets/identity.mjs), in the installation tenant', () => {
    const value = signIdentity(user, { aud: 'dispatch', now: NOW });
    expect(coreVerify(value, { aud: 'dispatch', now: NOW })).toMatchObject({
      ok: true,
      identity: { userId: user.id, email: 'ada@example.com', tenant: 'acme', aud: 'dispatch' },
    });
    expect(coreVerify(value, { aud: 'watch', now: NOW }).ok).toBe(false);
  });

  it('signs the person into the tenant of their account, which a service of another refuses', () => {
    const value = signIdentity({ ...user, tenantId: 'other' }, { aud: 'dispatch', now: NOW });
    expect(claims(value)).toMatchObject({ tid: 'other' });
    expect(coreVerify(value, { aud: 'dispatch', now: NOW }).reason).toBe(
      'identity for another tenant',
    );
  });

  it('signs the voice of the call for the workspace audience, as the host verifies it', () => {
    const value = signIdentity(user, { aud: 'workspace', voice: 'work', now: NOW });
    expect(coreVerify(value, { aud: 'workspace', now: NOW })).toMatchObject({
      ok: true,
      identity: { userId: user.id, aud: 'workspace', voice: 'work' },
    });
    expect(signIdentity(user, { aud: 'workspace', voice: '../x', now: NOW })).toBeNull();
  });

  it('fills the voice of the agent into the workspace value only, and none for an agent that is no voice', () => {
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat', agent_b: 'bad voice' });
    const ws = (agentId) =>
      fillIdentity('{{VERA_IDENTITY:workspace}}', user, { now: NOW, agentId });
    expect(claims(ws('agent_a'))).toMatchObject({ aud: 'workspace', voice: 'chat' });
    expect(claims(ws('agent_zzz'))).not.toHaveProperty('voice');
    expect(claims(ws('agent_b'))).not.toHaveProperty('voice');
    expect(claims(ws(undefined))).not.toHaveProperty('voice');
    const other = fillIdentity('{{VERA_IDENTITY:pages}}', user, { now: NOW, agentId: 'agent_a' });
    expect(claims(other)).not.toHaveProperty('voice');
  });

  it('fills no placeholder with an identity for the connect service, which the head alone asks for', () => {
    expect(fillIdentity('x={{VERA_IDENTITY:connect}}', user, { now: NOW })).toBe('x=');
    expect(claims(signIdentity(user, { aud: 'connect', now: NOW }))).toMatchObject({
      aud: 'connect',
    });
  });

  it('names the voice and the project of the chat to the planning service, where a plan lives', () => {
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat' });
    const projectId = 'b'.repeat(24);
    const value = fillIdentity('{{VERA_IDENTITY:planning}}', user, {
      now: NOW,
      agentId: 'agent_a',
      projectId,
    });
    expect(claims(value)).toMatchObject({ aud: 'planning', voice: 'chat', project: projectId });
  });

  it('names the paired machine to the projects service only', () => {
    const of = (aud) =>
      claims(fillIdentity(`{{VERA_IDENTITY:${aud}}}`, user, { now: NOW, machineId: 'attic' }));
    expect(of('projects')).toMatchObject({ aud: 'projects', machine: 'attic' });
    expect(of('workspace')).not.toHaveProperty('machine');
  });

  it("signs the code reader's identity for as long as a research may run", () => {
    const of = (aud) => {
      const value = claims(fillIdentity(`{{VERA_IDENTITY:${aud}}}`, user, { now: NOW }));
      return value.exp - value.iat;
    };
    expect(of('code-read')).toBe(600);
    expect(of('planning')).toBe(60);
  });

  it('signs nothing without a key, a tenant, an id or an email', () => {
    expect(signIdentity(user, { now: NOW, env: { VERA_TENANT_ID: 'acme' } })).toBeNull();
    const { VERA_TENANT_ID: _tenant, ...noTenant } = IDENTITY_ENV;
    expect(signIdentity(user, { now: NOW, env: noTenant })).toBeNull();
    expect(signIdentity({ id: user.id }, { now: NOW })).toBeNull();
    expect(signIdentity({ email: user.email }, { now: NOW })).toBeNull();
    expect(identityHeaders(null)).toEqual({});
  });

  it('refuses a lifetime over the ceiling and uses _id when id is absent', () => {
    expect(signIdentity(user, { now: NOW, ttlSec: 301 })).toBeNull();
    expect(claims(signIdentity({ _id: user.id, email: user.email }, { now: NOW }))).toMatchObject({
      uid: user.id,
    });
  });

  it('fills a placeholder per audience, from the session only', () => {
    expect(claims(fillIdentity('{{VERA_IDENTITY:watch}}', user, { now: NOW }))).toMatchObject({
      aud: 'watch',
    });
    const header = identityHeaders(user, { aud: 'escalation', now: NOW })[IDENTITY_HEADER];
    expect(claims(header)).toMatchObject({ aud: 'escalation' });
    expect(fillIdentity('{{VERA_IDENTITY:watch}}', null, { now: NOW })).toBe('');
  });

  it('signs nothing for a guest, with a key, an id and an email, for every audience and placeholder', () => {
    const guest = { ...user, role: 'GUEST' };
    expect(signIdentity(guest, { aud: 'artifacts', now: NOW })).toBeNull();
    expect(identityHeaders(guest, { aud: 'settings', now: NOW })).toEqual({});
    expect(personOf(guest)).toBeNull();
    expect(fillIdentity('{{VERA_IDENTITY:escalation}}', guest, { now: NOW })).toBe('');
    const member = { ...user, role: 'USER' };
    expect(fillIdentity('{{VERA_IDENTITY:escalation}}', member, { now: NOW })).not.toBe('');
  });

  it('carries the new value inside one of before while the keyring says services of before may read it', () => {
    const secret = 's'.repeat(64);
    const dir = mkdtempSync(join(tmpdir(), 'keyring-'));
    const ring = join(dir, 'keyring.json');
    writeFileSync(ring, JSON.stringify({ keys: [], shared: { until: NOW / 1000 + 3600 } }));
    const env = { ...IDENTITY_ENV, VERA_IDENTITY_KEY: secret, VERA_IDENTITY_KEYRING_FILE: ring };
    const value = signIdentity(user, { aud: 'code-read', now: NOW, env });
    /** What a service of before does: the HMAC over the first two parts, and claims it knows. */
    const [version, body, signature] = value.split('.');
    expect(version).toBe('v1');
    expect(signature).toBe(createHmac('sha256', secret).update(`v1.${body}`).digest('base64url'));
    const old = JSON.parse(Buffer.from(body, 'base64url').toString());
    expect(old).toMatchObject({ uid: user.id, email: 'ada@example.com', aud: 'code-read' });
    expect(old.exp - old.iat).toBe(300);
    /** What a service of after does: only the value inside counts. */
    expect(coreVerify(value, { aud: 'code-read', now: NOW })).toMatchObject({
      ok: true,
      identity: { tenant: 'acme', signer: 'head' },
    });
    // Long past the time the new services take the old secret, a rollback still finds services that read the value.
    const later = signIdentity(user, { aud: 'code-read', now: NOW + 40 * 86_400_000, env });
    expect(later.split('.')[0]).toBe('v1');
    // The browsers' broker of before knows the raw door as the escalation service's; the one of after reads its own.
    const raw = signIdentity(user, { aud: 'browser-broker', now: NOW, env });
    expect(JSON.parse(Buffer.from(raw.split('.')[1], 'base64url').toString()).aud).toBe(
      'escalation',
    );
    expect(coreVerify(raw, { aud: 'browser-broker', now: NOW }).ok).toBe(true);
  });

  /* The same vector as `src/secrets/identity.test.mjs`: the two copies of the signer give a member the same bytes, the ones of before. */
  it("signs a member's value byte for byte as before", () => {
    const key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        Buffer.alloc(32, 7),
      ]),
      format: 'der',
      type: 'pkcs8',
    });
    const file = join(mkdtempSync(join(tmpdir(), 'vector-')), 'head.pem');
    writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const env = { ...IDENTITY_ENV, VERA_IDENTITY_SIGNING_KEY_FILE: file };
    const value = signIdentity(user, {
      aud: 'workspace',
      voice: 'chat',
      project: 'b'.repeat(24),
      machine: 'laptop',
      now: NOW,
      env,
    });
    const signed =
      '{"kid":"324be2dea8bc4446","tid":"acme","uid":"65f0c0ffee0123456789abcd","email":"ada@example.com","iat":1792411200,"exp":1792411260,"aud":"workspace","voice":"chat","project":"bbbbbbbbbbbbbbbbbbbbbbbb","machine":"laptop"}';
    const MEMBER_SIGNATURE =
      'uze71PiLYxJjHIZsxsh-UsykZOibcJAlJMdoi23hdVBlX9bZjcFEWZj70J0t6NZlfUXCVoEgEeGoPNMPU36FDQ';
    expect(value).toBe(`v2.${Buffer.from(signed).toString('base64url')}.${MEMBER_SIGNATURE}`);
  });

  describe('a person account', () => {
    const person = { ...user, role: 'PERSON' };

    const open = [...OUTSIDE_AUDIENCES];
    afterEach(() => {
      OUTSIDE_AUDIENCES.clear();
      open.forEach((aud) => OUTSIDE_AUDIENCES.add(aud));
    });

    it('is signed only for the audiences that serve somebody outside the installation', () => {
      expect(open).toEqual(['skills', 'workspace-files', 'own-keys', 'own-key']);
      for (const aud of ['settings', 'memory', 'artifacts', undefined]) {
        expect(signIdentity(person, { aud, now: NOW })).toBeNull();
      }
      expect(signIdentity(person, { aud: 'skills', now: NOW })).toMatch(/^v3\./);
      expect(personOf(person)).toBeNull();
    });

    it('is signed for an opened audience as somebody outside, with an address and nothing of a voice', () => {
      const value = signIdentity(person, { aud: 'own-key', voice: 'chat', now: NOW });
      expect(coreVerify(value, { aud: 'own-key', now: NOW }).ok).toBe(false);
      const { identity } = coreVerify(value, { aud: 'own-key', now: NOW, outsiders: true });
      expect(identity).toMatchObject({
        userId: user.id,
        address: 'ada@example.com',
        outside: true,
      });
      expect(identity).not.toHaveProperty('email');
      expect(identity).not.toHaveProperty('voice');
      expect(signIdentity({ ...user, role: 'GUEST' }, { aud: 'own-key', now: NOW })).toBeNull();
    });

    it('is erased and exported as somebody outside, never inside a value of before', () => {
      const ring = join(mkdtempSync(join(tmpdir(), 'keyring-')), 'keyring.json');
      writeFileSync(ring, JSON.stringify({ keys: [], shared: { until: NOW / 1000 + 3600 } }));
      const env = {
        ...IDENTITY_ENV,
        VERA_IDENTITY_KEY: 's'.repeat(64),
        VERA_IDENTITY_KEYRING_FILE: ring,
      };
      const who = { userId: user.id, email: user.email, outside: true };
      for (const [aud, headers] of [
        ['erasure', erasureHeaders],
        ['export', exportHeaders],
      ]) {
        const value = headers(who, { now: NOW, env })['x-vera-identity'];
        expect(value.split('.')[0]).toBe('v3');
        expect(coreVerify(value, { aud, now: NOW, outsiders: true }).identity).toMatchObject({
          outside: true,
          address: 'ada@example.com',
          addresses: ['ada@example.com'],
        });
      }
    });
  });
});
