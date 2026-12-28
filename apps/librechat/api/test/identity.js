/** TENANT-ONLY: the head's signing key and tenant for a spec, and the check a service makes of what the head signed. */
const { execFileSync } = require('node:child_process');
const { generateKeyPairSync, verify } = require('node:crypto');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const keyFile = join(mkdtempSync(join(tmpdir(), 'head-identity-')), 'head.pem');
writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });

/** What the head has: what it signs with, its tenant, and the shared secret of before, which still names erased accounts. */
const IDENTITY_ENV = Object.freeze({
  VERA_IDENTITY_KEY: 'identity-secret-0123456789-0123456789',
  VERA_IDENTITY_SIGNING_KEY_FILE: keyFile,
  VERA_TENANT_ID: 'acme',
});

/** The claims of a value the head signed, or null when its signature does not hold. */
function verifiedClaims(value) {
  const [version, claims, signature] = String(value ?? '').split('.');
  const signed =
    version === 'v2' &&
    verify(
      null,
      Buffer.from(`${version}.${claims}`),
      publicKey,
      Buffer.from(signature ?? '', 'base64url'),
    );
  return signed ? JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) : null;
}

/** What a service's verifier (`src/secrets/identity.mjs`) makes of a value this head signed, run by the services' own code. */
function coreVerify(value, { aud, now = Date.now(), outsiders = false } = {}) {
  const core = join(__dirname, '../../../../src/secrets/identity.mjs');
  const script = `
    const { createPublicKey } = await import('node:crypto');
    const m = await import(${JSON.stringify(core)});
    const [value, aud, now, pem, outsiders] = process.argv.slice(1);
    const key = createPublicKey(pem);
    const keys = new Map([[m.keyIdOf(key), { signer: 'head', publicKey: key }]]);
    const verifier = { tenant: ${JSON.stringify(IDENTITY_ENV.VERA_TENANT_ID)}, keys, shared: null };
    process.stdout.write(JSON.stringify(m.verifyIdentity(value, verifier, { now: Number(now), aud: aud || undefined, outsiders: outsiders === 'true' })));`;
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const args = [value, aud ?? '', String(now), pem, String(outsiders)];
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', script, ...args], {
      encoding: 'utf8',
    }),
  );
}

module.exports = { IDENTITY_ENV, verifiedClaims, coreVerify };
