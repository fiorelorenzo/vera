// A passkey is bound to the host name it was made on for life (WebAuthn's relying party id is `tenant.domain`): after a domain change the head would offer
// none of them. So a render refuses the change while any is stored. Which domain they were made on is kept in the state directory by the render that turns
// passkeys on, so turning them off first does not get past the check; how many there are only the running head knows.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BROWSER_UA, headSession, headSessionFile } from "../tenant/head-session.mjs";
import { loginFileOf, readLogin } from "./oidc-accounts.mjs";

/** The file of the state directory that names the domain passkeys were turned on for. */
export const passkeyDomainFile = (stateDir) => join(stateDir, "passkeys-domain");

/** How many passkeys the head stores, asked as the account the syncs sign in with. */
export async function countPasskeys({ credentialDir, base, fetchImpl = fetch }) {
  const file = loginFileOf(credentialDir);
  const login = readLogin(file);
  if (!login) throw new Error(`no sync account login in ${file}`);
  const { token } = await headSession({ base, email: login.email, password: login.pass, file: headSessionFile(file), fetchImpl });
  const res = await fetchImpl(`${base}/api/tenant/people/passkeys`, { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA } });
  if (!res.ok) throw new Error(`the head answered ${res.status}`);
  const { count } = await res.json();
  if (!Number.isInteger(count)) throw new Error("the head named no count");
  return count;
}

/** Throws, with the reason, when `tenant.domain` differs from the one passkeys were made on and the head still stores some, or cannot say. */
export async function assertPasskeyDomain(tenant, { stateDir, credentialDir, base = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080", fetchImpl = fetch }) {
  const file = passkeyDomainFile(stateDir);
  if (!existsSync(file)) return;
  const bound = readFileSync(file, "utf8").trim();
  if (bound === "" || bound === tenant.domain) return;
  const refusal = `the domain cannot change from ${bound} to ${tenant.domain}`;
  let count;
  try {
    count = await countPasskeys({ credentialDir, base, fetchImpl });
  } catch (error) {
    throw new Error(`${refusal}: passkeys are bound to ${bound} and the head could not say whether any exist (${error.message}). Start it on ${bound} and try again`);
  }
  if (count > 0) throw new Error(`${refusal}: ${count} passkey${count === 1 ? " is" : "s are"} bound to ${bound} and would stop working. Keep the domain, or have their owners remove them first (Settings, Account, Passkeys)`);
}

/** Keeps the record after a render: the domain while passkeys are on; a record for an old domain, which the check has just let go, is dropped. */
export function rememberPasskeyDomain(tenant, stateDir) {
  const file = passkeyDomainFile(stateDir);
  if (tenant.auth.kind === "email-only" && tenant.auth.passkeys === true) writeFileSync(file, `${tenant.domain}\n`);
  else if (existsSync(file) && readFileSync(file, "utf8").trim() !== tenant.domain) rmSync(file);
}
