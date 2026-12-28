// The accounts of an installation with company sign-in (`auth.kind: oidc`) that the provider cannot make, and the login file the syncs read.
//
// A person signs in through the provider and has no password. The installation's own work (the agent sync, the role sync, the cost audit, every Settings apply) is done over the
// head's HTTP API and needs a session, which only a password gives: so it has an account of its own, the sync account, a local ADMIN whose password is in `librechat-login` in
// the credentials and nowhere else (never in a roster: no person is it). The head renders `ALLOW_EMAIL_LOGIN=false`, which hides the email form and refuses `/api/auth/login`,
// and `ALLOW_EMAIL_LOGIN_OVERRIDE=true`, which lets that route answer again for an account that has a password: the sync account (and later guests). Staff accounts have none.
//
// The accounts are made inside the head's container by the fork's own script (`apps/librechat/config/oidc-accounts.js`), with the password on stdin, never in an argument.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { generatePassword, signIn } from "./admin.mjs";
import { writeSecretFile } from "./secrets.mjs";
import { BROWSER_UA, headSession, headSessionFile } from "../tenant/head-session.mjs";

/** The head's built-in role of a guest from outside the installation (`SystemRoles.GUEST` of the fork). */
const GUEST_ROLE = "GUEST";
/** The head's built-in role of a person's own account, which is in no role of the installation (`SystemRoles.PERSON`). */
const PERSON_ROLE = "PERSON";

/** The head's container in the compose project. */
export const HEAD_CONTAINER = "vera-librechat";
export const SYNC_ACCOUNT_NAME = "Vera sync";
export const SYNC_ACCOUNT_USERNAME = "vera-sync";
export const RESULT_PREFIX = "VERA_RESULT ";

/** The sync account's address: on the installation's own host name, which is on no allowed domain and no company mailbox (the head's `registration.allowedDomains` does not apply to it). */
export const syncAccountEmail = (tenant) => `vera-sync@${tenant.domain}`;

/** The file the syncs read the account they sign in with from: `email:` and `pass:` lines. */
export const loginFileOf = (credentialDir) => join(credentialDir, "librechat-login");

export function readLogin(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const email = text.match(/^email:\s*(.+)$/m)?.[1]?.trim();
  const pass = text.match(/^pass:\s*(.+)$/m)?.[1]?.trim();
  return email && pass ? { email, pass } : null;
}

/** The `docker` argv that runs one command of the fork's script in the head's container. */
export const accountsArgs = (container, ...args) => ["exec", "-i", container, "npm", "run", "--silent", "oidc-accounts", "--", ...args];

/** The result line of the script, or null when it printed none. */
export function parseResult(stdout) {
  const line = String(stdout).split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).find((l) => l.startsWith(RESULT_PREFIX));
  return line ? JSON.parse(line.slice(RESULT_PREFIX.length)) : null;
}

function failure(what, made) {
  const said = (made.stdout + made.stderr).replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-2).join(" ");
  return new Error(`${what} (${said || `exit ${made.code}`})`);
}

/**
 * Makes the sync account (or brings the one there to this password), and records its login for the syncs. The password is the one the login file already holds for this account
 * (a second run keeps it), else a new one. A session saved for another account is dropped: the next sync signs in as this one.
 *
 * @param {object} deps
 * @param {{ domain: string }} deps.tenant
 * @param {string} deps.credentialDir
 * @param {string} deps.container the head's container
 * @param {(args: string[], input?: string) => Promise<{ code: number, stdout: string, stderr: string }>} deps.docker
 * @returns {Promise<{ email: string, created: boolean }>}
 */
export async function ensureSyncAccount({ tenant, credentialDir, container, docker }) {
  const email = syncAccountEmail(tenant);
  const file = loginFileOf(credentialDir);
  const existing = readLogin(file);
  const password = existing?.email === email ? existing.pass : generatePassword();
  const made = await docker(accountsArgs(container, "sync-account", email, SYNC_ACCOUNT_NAME, SYNC_ACCOUNT_USERNAME), `${password}\n`);
  const result = made.code === 0 ? parseResult(made.stdout) : null;
  if (!result) throw failure(`the sync account ${email} could not be made`, made);
  writeSecretFile(file, `email: ${email}\npass: ${password}`);
  rmSync(headSessionFile(file), { force: true });
  return { email, created: result.created };
}

/**
 * Turns the password accounts of an installation that changes to company sign-in into the provider's (`link-password-accounts`), except the sync account. Refuses while the sync
 * account's login is not in place and answers: converting first would leave the installation with no account its syncs can sign in as.
 *
 * @param {object} deps
 * @param {{ domain: string }} deps.tenant
 * @param {string} deps.credentialDir
 * @param {string} deps.container
 * @param {string} deps.base the head's origin
 * @param {string[]} [deps.agentIds] the voices (the agents the last sync recorded): handed to the sync account, the only author the head lets edit a voice
 * @param {boolean} [deps.dryRun]
 * @param {(args: string[], input?: string) => Promise<{ code: number, stdout: string, stderr: string }>} deps.docker
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {Promise<{ linked: string[], adopted: string[], dryRun: boolean }>}
 */
export async function linkPasswordAccounts({ tenant, credentialDir, container, base, docker, agentIds = [], dryRun = false, fetchImpl = fetch }) {
  const email = syncAccountEmail(tenant);
  const login = readLogin(loginFileOf(credentialDir));
  if (login?.email !== email) throw new Error(`the sync account ${email} has no login in ${loginFileOf(credentialDir)}: run \`veractl auth sync-account\` first`);
  const session = await signIn({ base, email, password: login.pass, fetchImpl });
  if (!session.ok) throw new Error(`the sync account ${email} cannot sign in to the head (answered ${session.status}): nothing was changed, because the installation's syncs would be left with no account`);
  const made = await docker(accountsArgs(container, "link-password-accounts", `--keep=${email}`, ...(agentIds.length > 0 ? [`--adopt=${agentIds.join(",")}`] : []), ...(dryRun ? ["--dry-run"] : [])));
  const result = made.code === 0 ? parseResult(made.stdout) : null;
  if (!result) throw failure("the password accounts could not be linked", made);
  return { linked: result.linked, adopted: result.adopted ?? [], dryRun: result.dryRun };
}

/**
 * What the head holds for an address: `{ found: false }`, or its id, provider, role and whether the provider has claimed it (an `openidId`: a person signed in through the
 * provider with it). An account `link-accounts` converted and nobody has signed in to is `provider: openid, claimed: false`: whoever first asserts that address at the provider takes it.
 *
 * @returns {Promise<{ found: false } | { found: true, id: string, provider: string, claimed: boolean, role: string }>}
 */
export async function inspectAccount({ container, docker, email }) {
  const made = await docker(accountsArgs(container, "inspect-account", email));
  const result = made.code === 0 ? parseResult(made.stdout) : null;
  if (!result) throw failure(`the account ${email} could not be read`, made);
  return result;
}

/**
 * The local (password) accounts of the head other than the sync account: with company sign-in the form is hidden but `ALLOW_EMAIL_LOGIN_OVERRIDE` leaves the password route open to
 * every account that has a password, whoever it was made for, with no provider, no domain rule and no offboarding at the provider. An installation that changed kind is half done
 * while any is left (`veractl auth link-accounts` ends them). A guest and a person account (the head's `GUEST` and `PERSON` roles,
 * docs/administer/multi-user.md) are the password accounts that stay: neither is of the installation's company sign-in. Read over
 * the head's admin API, as the sync account.
 *
 * @returns {Promise<string[]>} their emails
 */
export async function leftoverLocalAccounts({ tenant, credentialDir, base, fetchImpl = fetch }) {
  const email = syncAccountEmail(tenant);
  const accounts = await listHeadAccounts({ credentialDir, base, expectEmail: email, fetchImpl });
  return accounts.filter((user) => user.provider === "local" && user.role !== GUEST_ROLE && user.role !== PERSON_ROLE && user.email.toLowerCase() !== email).map((user) => user.email);
}

/**
 * Every account of the head, over its admin API, as the account the syncs sign in with (the login file in the credentials names it): `[{ id, email, provider, role }]`. With
 * `expectEmail` the file must name that account, else this throws the same words as the callers that look for the sync account.
 *
 * @returns {Promise<Array<{ id: string, email: string, provider: string }>>}
 */
export async function listHeadAccounts({ credentialDir, base, expectEmail, fetchImpl = fetch }) {
  const loginFile = loginFileOf(credentialDir);
  const login = readLogin(loginFile);
  if (!login || (expectEmail !== undefined && login.email !== expectEmail)) throw new Error(`no sync account login in ${loginFile}: run \`veractl auth sync-account\``);
  const { token } = await headSession({ base, email: login.email, password: login.pass, file: headSessionFile(loginFile), fetchImpl });
  const accounts = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetchImpl(`${base}/api/admin/users?limit=100&offset=${offset}`, { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA } });
    if (!res.ok) throw new Error(`listing the head's accounts answered ${res.status}`);
    const page = await res.json();
    for (const user of page.users ?? []) accounts.push({ id: String(user.id ?? user._id ?? ""), email: String(user.email ?? ""), provider: String(user.provider ?? ""), role: String(user.role ?? "") });
    if ((page.users ?? []).length === 0 || offset + page.users.length >= page.total) break;
  }
  return accounts;
}

/** The refusal for what `leftoverLocalAccounts` found. */
export const leftoverMessage = (emails, tenantId) =>
  `${emails.length} password account${emails.length === 1 ? "" : "s"} can still sign in to the head, past the provider: ${emails.join(", ")}. The installation changed to company sign-in without \`veractl auth link-accounts --tenant ${tenantId}\` (it turns them into the provider's and ends their sessions)`;
