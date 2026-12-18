// What `veractl doctor` proves about the access model, beyond "the unit is active": that the
// identity key exists and is private. Every installation has several people, so it always runs.
import { statSync } from "node:fs";
import { signIdentity } from "../../secrets/identity.mjs";
import { identityKeyFile, readIdentityKey, IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";

/**
 * The owner's signed identity for `aud`, for a probe `doctor` makes as the operator on the host (which holds the key): the servers
 * that need a person (`identityServers`, `access-export.mjs`) refuse a call that names none, so without it their healthcheck would
 * fail on every multi-user installation. Null when there is no key or no owner, and the call is then made without it and the
 * server's own refusal is what the row shows. `voice`: the voice the call goes through, for a server that scopes a call to one (the workspace).
 */
export function operatorIdentity(tenant, aud, { keyFile, now = Date.now, voice } = {}) {
  const key = readIdentityKey(keyFile ?? process.env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id));
  if (!key || !tenant.access?.owner) return null;
  try {
    return signIdentity({ uid: ownerUserIdOf(tenant) ?? "doctor", email: tenant.access.owner, aud, ...(voice ? { voice } : {}) }, key, { now: now(), ttlSec: 30 });
  } catch {
    return null;
  }
}

/**
 * @param {object} tenant a loaded tenant
 * @param {{ keyFile?: string }} deps
 */
export function checkAccess(tenant, { keyFile } = {}) {
  const name = "access";
  const file = keyFile ?? process.env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id);
  const key = readIdentityKey(file);
  if (!key) return { name, status: "fail", reason: `no identity key at ${file}: run \`veractl render\` (the head signs identities with it)` };
  try {
    if ((statSync(file).mode & 0o077) !== 0) return { name, status: "fail", reason: `${file} is readable by other users: chmod 600` };
  } catch (error) {
    return { name, status: "fail", reason: `cannot read ${file} (${error.code ?? error.message})` };
  }
  return { name, status: "pass" };
}
