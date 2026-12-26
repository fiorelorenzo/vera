// The keys of a test's installation: made under the test's own config home (or `home`), as a render makes them, and handed back as what signs.
import { createHmac } from "node:crypto";
import { configHome } from "../tenant/install.mjs";
import { SIGNERS } from "./identity.mjs";
import { IDENTITY_KEY_FILE_ENV, KEYRING_FILE_ENV, ensureIdentityKey, ensureIdentityKeys, identityKeyFile, keyringFile, readSigningKey, signingKeyFile } from "./identity-key.mjs";

/**
 * `head`: what the head signs with; `signer(name)`: any of `SIGNERS`; `shared`: the secret of before; `env`: what points a service (a spawned one too) at these
 * keys.
 * @param {string} tenantId
 * @param {{ home?: string, upgraded?: boolean, release?: string | null, now?: number }} [opts] as `ensureIdentityKeys`
 */
export function testIdentity(tenantId, { home = configHome(), ...opts } = {}) {
  const sharedFile = identityKeyFile(tenantId, home);
  const shared = ensureIdentityKey(tenantId, { file: sharedFile });
  ensureIdentityKeys(tenantId, { home, ...opts });
  const signer = (name) => {
    if (!(name in SIGNERS)) throw new Error(`no signer ${name}`);
    return { ...readSigningKey(signingKeyFile(tenantId, name, home)), tenant: tenantId };
  };
  return { head: signer("head"), signer, shared, env: { [IDENTITY_KEY_FILE_ENV]: sharedFile, [KEYRING_FILE_ENV]: keyringFile(tenantId, home) } };
}

/** A value as the head of before signed it, with the shared secret and no tenant. */
export function sharedIdentity(claims, secret, { now = Date.now(), ttlSec = 60 } = {}) {
  const iat = Math.floor(now / 1000);
  const body = `v1.${Buffer.from(JSON.stringify({ iat, exp: iat + ttlSec, ...claims })).toString("base64url")}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}
