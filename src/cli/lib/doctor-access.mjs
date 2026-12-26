// What `veractl doctor` proves about the access model, beyond "the unit is active": that the
// identity keys exist and are private. Every installation has several people, so it always runs.
import { statSync } from "node:fs";
import { SIGNERS, signIdentity } from "../../secrets/identity.mjs";
import { identityKeyFile, keyringFile, readKeyring, readSigningKey, signingKeyFile } from "../../secrets/identity-key.mjs";
import { directoryInPlaceOf } from "../../secrets/key-directory.mjs";
import { NOTE_SENDERS, noticeKeyFile } from "../../secrets/notice-key.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";

/**
 * The owner's signed identity for `aud`, for a probe `doctor` makes as the operator on the host: the servers that need a person
 * (`identityServers`, `access-export.mjs`) refuse a call that names none, so without it their healthcheck would fail. Signed with the
 * operator's key, which speaks for the owner alone and only on a check's read (`identity.mjs`); it is mounted into no service, so a
 * process without it sends none and the server's own refusal is what the row shows. `voice`: the voice the call goes through, for a
 * server that scopes a call to one (the workspace).
 */
export function operatorIdentity(tenant, aud, { now = Date.now, voice } = {}) {
  const held = readSigningKey(signingKeyFile(tenant.id, "operator"));
  if (!held || !tenant.access?.owner) return null;
  try {
    return signIdentity({ uid: ownerUserIdOf(tenant) ?? "doctor", email: tenant.access.owner, aud, ...(voice ? { voice } : {}) }, { ...held, tenant: tenant.id }, { now: now(), ttlSec: 30 });
  } catch {
    return null;
  }
}

/** @param {object} tenant a loaded tenant */
export function checkAccess(tenant) {
  const name = "access";
  const paths = [identityKeyFile(tenant.id), ...Object.keys(SIGNERS).map((signer) => signingKeyFile(tenant.id, signer)), ...NOTE_SENDERS.map((service) => noticeKeyFile(tenant.id, service))];
  for (const path of paths) {
    const words = directoryInPlaceOf(path);
    if (words) return { name, status: "fail", reason: words };
  }
  const ring = keyringFile(tenant.id);
  if (!readKeyring(ring)) return { name, status: "fail", reason: `no identity keyring at ${ring}: run \`veractl render\` (the services check identities with it)` };
  const file = signingKeyFile(tenant.id, "head");
  if (!readSigningKey(file)) return { name, status: "fail", reason: `no identity key at ${file}: run \`veractl render\` (the head signs identities with it)` };
  try {
    if ((statSync(file).mode & 0o077) !== 0) return { name, status: "fail", reason: `${file} is readable by other users: chmod 600` };
  } catch (error) {
    return { name, status: "fail", reason: `cannot read ${file} (${error.code ?? error.message})` };
  }
  return { name, status: "pass" };
}
