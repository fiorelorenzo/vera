const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {
  IDENTITY_HEADER,
  signIdentity,
  identityHeaders,
  fillIdentity,
  personOf,
} = require('../tenantIdentity');

const KEY = 'k'.repeat(64);
const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const user = { id: '65f0c0ffee0123456789abcd', email: 'Ada@Example.com' };

describe('tenantIdentity', () => {
  it('signs what the host verifies (cross-checked against src/secrets/identity.mjs)', () => {
    const value = signIdentity(user, { aud: 'dispatch', now: NOW, key: KEY });
    const core = path.resolve(__dirname, '../../../../../../src/secrets/identity.mjs');
    const script = `import(${JSON.stringify(core)}).then((m) => { const r = m.verifyIdentity(process.argv[1], process.argv[2], { now: ${NOW}, aud: 'dispatch' }); process.stdout.write(JSON.stringify(r)); });`;
    const out = JSON.parse(
      execFileSync(process.execPath, ['-e', script, value, KEY], { encoding: 'utf8' }),
    );
    expect(out).toMatchObject({
      ok: true,
      identity: { userId: user.id, email: 'ada@example.com', aud: 'dispatch' },
    });
    const wrong = JSON.parse(
      execFileSync(process.execPath, ['-e', script, value, 'z'.repeat(64)], { encoding: 'utf8' }),
    );
    expect(wrong.ok).toBe(false);
  });

  it('signs the voice of the call for the workspace audience, as the host verifies it', () => {
    const core = path.resolve(__dirname, '../../../../../../src/secrets/identity.mjs');
    const verify = (value, aud) => {
      const script = `import(${JSON.stringify(core)}).then((m) => process.stdout.write(JSON.stringify(m.verifyIdentity(process.argv[1], process.argv[2], { now: ${NOW}, aud: process.argv[3] }))));`;
      return JSON.parse(
        execFileSync(process.execPath, ['-e', script, value, KEY, aud], { encoding: 'utf8' }),
      );
    };
    const value = signIdentity(user, { aud: 'workspace', voice: 'work', now: NOW, key: KEY });
    expect(verify(value, 'workspace')).toMatchObject({
      ok: true,
      identity: { userId: user.id, aud: 'workspace', voice: 'work' },
    });
    expect(signIdentity(user, { aud: 'workspace', voice: '../x', now: NOW, key: KEY })).toBeNull();
  });

  it('fills the voice of the agent into the workspace value only, and none for an agent that is no voice', () => {
    process.env.VERA_IDENTITY_KEY = KEY;
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat', agent_b: 'bad voice' });
    const claims = (value) => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    try {
      const ws = (agentId) =>
        fillIdentity('{{VERA_IDENTITY:workspace}}', user, { now: NOW, agentId });
      expect(claims(ws('agent_a'))).toMatchObject({ aud: 'workspace', voice: 'chat' });
      expect(claims(ws('agent_zzz'))).not.toHaveProperty('voice');
      expect(claims(ws('agent_b'))).not.toHaveProperty('voice');
      expect(claims(ws(undefined))).not.toHaveProperty('voice');
      const other = fillIdentity('{{VERA_IDENTITY:pages}}', user, { now: NOW, agentId: 'agent_a' });
      expect(claims(other)).not.toHaveProperty('voice');
    } finally {
      delete process.env.VERA_IDENTITY_KEY;
      delete process.env.TENANT_VOICE_AGENTS;
    }
  });

  it('names the voice and the project of the chat to the planning service, where a plan lives', () => {
    process.env.VERA_IDENTITY_KEY = KEY;
    process.env.TENANT_VOICE_AGENTS = JSON.stringify({ agent_a: 'chat' });
    const projectId = 'b'.repeat(24);
    try {
      const value = fillIdentity('{{VERA_IDENTITY:planning}}', user, {
        now: NOW,
        agentId: 'agent_a',
        projectId,
      });
      expect(JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString())).toMatchObject({
        aud: 'planning',
        voice: 'chat',
        project: projectId,
      });
    } finally {
      delete process.env.VERA_IDENTITY_KEY;
      delete process.env.TENANT_VOICE_AGENTS;
    }
  });

  it('names the paired machine to the projects service only', () => {
    process.env.VERA_IDENTITY_KEY = KEY;
    const claims = (aud) => {
      const value = fillIdentity(`{{VERA_IDENTITY:${aud}}}`, user, {
        now: NOW,
        machineId: 'attic',
      });
      return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString());
    };
    try {
      expect(claims('projects')).toMatchObject({ aud: 'projects', machine: 'attic' });
      expect(claims('workspace')).not.toHaveProperty('machine');
    } finally {
      delete process.env.VERA_IDENTITY_KEY;
    }
  });

  it('signs nothing without a key, an id or an email', () => {
    expect(signIdentity(user, { now: NOW, key: null })).toBeNull();
    expect(signIdentity({ id: user.id }, { now: NOW, key: KEY })).toBeNull();
    expect(signIdentity({ email: user.email }, { now: NOW, key: KEY })).toBeNull();
    expect(identityHeaders(null)).toEqual({});
  });

  it('refuses a lifetime over the ceiling and uses _id when id is absent', () => {
    expect(signIdentity(user, { now: NOW, key: KEY, ttlSec: 301 })).toBeNull();
    expect(signIdentity({ _id: user.id, email: user.email }, { now: NOW, key: KEY })).toMatch(
      /^v1\./,
    );
  });

  it('fills a placeholder per audience, from the session only', () => {
    process.env.VERA_IDENTITY_KEY = KEY;
    try {
      const out = fillIdentity('{{VERA_IDENTITY:watch}}', user, { now: NOW });
      expect(out).toMatch(/^v1\./);
      expect(identityHeaders(user, { aud: 'escalation', now: NOW })[IDENTITY_HEADER]).toMatch(
        /^v1\./,
      );
      expect(fillIdentity('{{VERA_IDENTITY:watch}}', null, { now: NOW })).toBe('');
    } finally {
      delete process.env.VERA_IDENTITY_KEY;
    }
  });

  it('signs nothing for a guest, with a key, an id and an email, for every audience and placeholder', () => {
    const guest = { ...user, role: 'GUEST' };
    expect(signIdentity(guest, { aud: 'artifacts', now: NOW, key: KEY })).toBeNull();
    expect(identityHeaders(guest, { aud: 'settings', now: NOW })).toEqual({});
    expect(personOf(guest)).toBeNull();
    process.env.VERA_IDENTITY_KEY = KEY;
    try {
      expect(fillIdentity('{{VERA_IDENTITY:escalation}}', guest, { now: NOW })).toBe('');
      expect(
        fillIdentity('{{VERA_IDENTITY:escalation}}', { ...user, role: 'USER' }, { now: NOW }),
      ).toMatch(/^v1\./);
    } finally {
      delete process.env.VERA_IDENTITY_KEY;
    }
  });
});
