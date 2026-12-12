// LOR-641: the first admin of a fresh head. LibreChat makes the first account created on an empty database
// an ADMIN (`registerUser`'s `isFirstRegisteredUser`, AuthService.js), so "create the first admin" is "create
// the first account and prove it signs in as one". The account is made by the head's own `create-user` script
// inside the head's container, with the password on stdin (never in an argument another process could read),
// and proven by signing in through the same HTTP API a browser uses.
import { randomBytes } from "node:crypto";

/** LibreChat refuses a request whose user agent does not look like a desktop browser (`uaParser`, "Illegal request"). */
export const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** A password with no look-alike characters and no shell-special ones: 20 characters of 31 symbols, about 99 bits. */
export function generatePassword(rng = randomBytes) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = rng(20);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}

/** The username LibreChat wants beside an email: the part before the `@`, reduced to letters, digits, `_`, `.` and `-`. */
export function usernameOf(email) {
  return email.split("@")[0].toLowerCase().replace(/[^a-z0-9_.-]/g, "") || "admin";
}

/** The `docker` argv that runs the head's `create-user` script; the password goes in on stdin. */
export function createUserArgs({ container, email, name }) {
  return ["exec", "-i", container, "npm", "run", "--silent", "create-user", "--", email, name, usernameOf(email), "--email-verified=true"];
}

/**
 * Signs in. Returns `{ ok: true, token, user }` or `{ ok: false, status }`; a network failure throws.
 *
 * @param {{ base: string, email: string, password: string, fetchImpl?: typeof fetch }} args
 */
export async function signIn({ base, email, password, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": BROWSER_UA },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) return { ok: false, status: res.status };
  const body = await res.json();
  return { ok: true, token: body.token, user: body.user };
}

/** The signed-in account's role, read the way the head's own client does. */
export async function roleOf({ base, token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${base}/api/user`, { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA } });
  if (!res.ok) throw new Error(`install: reading the signed-in account answered ${res.status}`);
  return (await res.json()).role;
}

/**
 * Makes the first admin, or finds it already made, and proves it.
 *
 * @param {object} deps
 * @param {string} deps.base - the head's origin, `http://127.0.0.1:3080`.
 * @param {string} deps.container - the head's container name.
 * @param {string} deps.email
 * @param {string} deps.name
 * @param {string} deps.password
 * @param {(args: string[], input?: string) => Promise<{ code: number, stdout: string, stderr: string }>} deps.docker
 * @param {typeof fetch} [deps.fetchImpl]
 * @returns {Promise<{ userId: string, created: boolean }>}
 */
export async function ensureAdmin({ base, container, email, name, password, docker, fetchImpl = fetch, knownUserId }) {
  let created = false;
  let session = await signIn({ base, email, password, fetchImpl });
  if (!session.ok) {
    const made = await docker(createUserArgs({ container, email, name }), `${password}\n`);
    // A created account says so; an existing one (a second run with another password) is the one failure worth naming.
    // The account is there and this password is not its own (a re-run of the installer with another password, or with the stored one lost): when the tenant already
    // names that account as the owner it is left exactly as it is, never reset, and the run goes on without being able to sign in as them.
    if (knownUserId && /already exists/.test(made.stdout + made.stderr)) return { userId: knownUserId, created: false, unverified: true };
    if (made.code !== 0 || !/User created successfully/.test(made.stdout + made.stderr)) {
      const said = (made.stdout + made.stderr).replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-2).join(" ");
      throw new Error(`install: the first admin could not be created (${said || `exit ${made.code}`})`);
    }
    created = true;
    session = await signIn({ base, email, password, fetchImpl });
    if (!session.ok) throw new Error(`install: the admin was created but signing in as them answered ${session.status}`);
  }
  const role = await roleOf({ base, token: session.token, fetchImpl });
  if (role !== "ADMIN") throw new Error(`install: ${email} signs in but is a ${role}, not the ADMIN the first account should be: the head's database was not empty`);
  return { userId: String(session.user.id ?? session.user._id), created };
}
