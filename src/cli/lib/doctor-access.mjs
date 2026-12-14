// What `veractl doctor` proves about the access model, beyond "the unit is active": that the
// identity key exists and is private, and that the dispatch server really refuses a call that names no one and really
// accepts one the head's key signed (a request with the shared bearer alone is the thing the installation must
// stop answering). Every installation has several people, so it always runs.
import { readFileSync, statSync } from "node:fs";
import { signIdentity, IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { identityKeyFile, readIdentityKey, IDENTITY_KEY_FILE_ENV } from "../../secrets/identity-key.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";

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

const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };

/**
 * @param {object} tenant a loaded tenant
 * @param {{ clientsDir: string, fetchFn?: typeof fetch, keyFile?: string, port?: number, now?: () => number }} deps
 */
export async function checkAccess(tenant, { clientsDir, fetchFn = fetch, keyFile, port, now = Date.now } = {}) {
  const name = "access";
  const file = keyFile ?? process.env[IDENTITY_KEY_FILE_ENV] ?? identityKeyFile(tenant.id);
  const key = readIdentityKey(file);
  if (!key) return { name, status: "fail", reason: `no identity key at ${file}: run \`veractl render\` (the head signs identities with it)` };
  try {
    if ((statSync(file).mode & 0o077) !== 0) return { name, status: "fail", reason: `${file} is readable by other users: chmod 600` };
  } catch (error) {
    return { name, status: "fail", reason: `cannot read ${file} (${error.code ?? error.message})` };
  }
  if (!tenant.features.dispatch) return { name, status: "pass", reason: "identity key present; no dispatch server to probe" };
  let bearer;
  try {
    bearer = readFileSync(resolveCredentialPath(clientsDir, tenant, tenant.credentials.DISPATCH_API_KEY ?? "dispatch.token"), "utf8").trim();
  } catch (error) {
    return { name, status: "fail", reason: `no dispatch bearer to probe with (${error.code ?? error.message})` };
  }
  const url = `http://127.0.0.1:${port ?? (Number(process.env.DISPATCH_PORT) || tenant.dispatch?.port || 8319)}/head`;
  const ask = async (extra) => {
    const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, ...extra }, body: JSON.stringify(INITIALIZE), signal: AbortSignal.timeout(5000) });
    return res.status;
  };
  try {
    const anonymous = await ask({});
    if (anonymous !== 401) return { name, status: "fail", reason: `the dispatch server answered ${anonymous} to a call that names no user: with several users it must refuse` };
    const owner = signIdentity({ uid: "doctor", email: tenant.access.owner, aud: "dispatch" }, key, { now: now(), ttlSec: 30 });
    const signed = await ask({ [IDENTITY_HEADER]: owner });
    if (signed !== 200) return { name, status: "fail", reason: `the dispatch server answered ${signed} to the owner's signed identity: it does not hold the key the head signs with` };
  } catch (error) {
    return { name, status: "fail", reason: `the dispatch server is unreachable: ${error.message}` };
  }
  return { name, status: "pass" };
}
