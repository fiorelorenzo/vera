// Binds the owner of an installation with company sign-in to their account in the head, once they have signed in.
//
// With a password the installer makes the first admin and learns their id (`install.mjs`). With company sign-in nobody exists yet: the owner's account is made by their first sign-in
// (as a USER, like everyone's), and only then are there two things to do, both of which this does and neither of which the head can do for itself:
//   - make them an ADMIN of the head (its own role records follow `user.role`: the Admin panel and the permission bits; the tenant file already says "administrator" by their email,
//     `capabilities.mjs`, but that is what the host services read, not the head);
//   - record their head id in the tenant file as `access.ownerUserId` and in the inbox sender that delivers to them (`setAdmin`), so what was recorded before they had an id is theirs.
// Idempotent: a second run finds the owner bound and changes nothing. `veractl up` runs it for a tenant whose `access.ownerUserId` is not set, and a person can run it by hand
// (`veractl auth bind-owner`).
import { readFileSync, writeFileSync } from "node:fs";
import { setAdmin } from "./install.mjs";
import { inspectAccount, loginFileOf, readLogin } from "./oidc-accounts.mjs";
import { api } from "../render/sync-roles.mjs";
import { headSession, headSessionFile } from "../tenant/head-session.mjs";

/**
 * @param {object} args
 * @param {{ access: { owner: string, ownerUserId?: string }, auth: { kind: string } }} args.tenant
 * @param {string} args.tenantFile the tenant's `tenant.yaml`
 * @param {string} args.credentialDir
 * @param {string} args.base the head's origin
 * @param {string} args.container the head's container
 * @param {(args: string[], input?: string) => Promise<{ code: number, stdout: string, stderr: string }>} args.docker
 * @param {(line: string) => void} [args.log]
 * @param {typeof fetch} [args.fetchImpl]
 * @returns {Promise<{ bound: boolean, reason?: string, userId?: string, changedFile: boolean }>}
 */
export async function bindOwner({ tenant, tenantFile, credentialDir, base, container, docker, log = () => {}, fetchImpl = fetch }) {
  if (tenant.auth.kind !== "oidc") return { bound: false, reason: "auth.kind is not oidc: the installer made the owner's account", changedFile: false };
  const loginFile = loginFileOf(credentialDir);
  const login = readLogin(loginFile);
  if (!login) return { bound: false, reason: `no sync account login in ${loginFile}: run \`veractl auth sync-account\``, changedFile: false };
  // The account is the owner's only when the provider has vouched for it: it was made by their sign-in through the provider (it has the provider's id for them), and it is the
  // one the tenant already names when it names one. An account that merely holds the address (one made by someone else before, or one `link-accounts` converted that nobody has
  // signed in to) is not, and making it an administrator would hand the installation to whoever got there first.
  const owner = await inspectAccount({ container, docker, email: tenant.access.owner });
  if (!owner.found) return { bound: false, reason: `${tenant.access.owner} has not signed in yet: open the head, choose the sign-in button and sign in as the owner`, changedFile: false };
  if (owner.provider !== "openid" || !owner.claimed) {
    return { bound: false, reason: `${tenant.access.owner} has an account in the head that the provider has not claimed (a ${owner.provider} account, nobody has signed in to it through the provider): the owner signs in through the sign-in button first`, changedFile: false };
  }
  if (tenant.access.ownerUserId && String(tenant.access.ownerUserId) !== owner.id) {
    return { bound: false, reason: `access.ownerUserId is ${tenant.access.ownerUserId} but the account of ${tenant.access.owner} is ${owner.id}: nothing was changed; correct the tenant file if the owner's account was recreated`, changedFile: false };
  }
  const { token } = await headSession({ base, email: login.email, password: login.pass, file: headSessionFile(loginFile), fetchImpl, log });
  await api(base, token, "/api/admin/roles/ADMIN/members", "POST", { userId: owner.id });
  const text = readFileSync(tenantFile, "utf8");
  const bound = setAdmin(text, { email: tenant.access.owner, userId: owner.id });
  if (bound) writeFileSync(tenantFile, bound);
  log(bound ? `the owner ${tenant.access.owner} is bound: administrator of the head, recorded in ${tenantFile}` : `the owner ${tenant.access.owner} is already bound`);
  return { bound: true, userId: owner.id, changedFile: bound !== null };
}
