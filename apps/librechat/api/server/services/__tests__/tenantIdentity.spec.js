const { execFileSync } = require('node:child_process');
const path = require('node:path');
const {
  IDENTITY_HEADER,
  signIdentity,
  identityHeaders,
  fillIdentity,
} = require('../tenantIdentity');

const KEY = 'k'.repeat(64);
const NOW = Date.UTC(2026, 9, 19, 12, 0, 0);
const user = { id: '65f0c0ffee0123456789abcd', email: 'Ada@Example.com' };

describe('tenantIdentity', () => {
  it('signs what the host verifies (cross-checked against packages/core/identity.mjs)', () => {
    const value = signIdentity(user, { aud: 'dispatch', now: NOW, key: KEY });
    const core = path.resolve(__dirname, '../../../../../../packages/core/identity.mjs');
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
    process.env.ASSISTANT_IDENTITY_KEY = KEY;
    try {
      const out = fillIdentity('{{ASSISTANT_IDENTITY:watch}}', user, { now: NOW });
      expect(out).toMatch(/^v1\./);
      expect(identityHeaders(user, { aud: 'escalation', now: NOW })[IDENTITY_HEADER]).toMatch(
        /^v1\./,
      );
      expect(fillIdentity('{{ASSISTANT_IDENTITY:watch}}', null, { now: NOW })).toBe('');
    } finally {
      delete process.env.ASSISTANT_IDENTITY_KEY;
    }
  });
});
