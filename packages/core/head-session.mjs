// LOR-799: the session the syncs (agents, roles, the cost audit) talk to the head with, signed in once and kept.
//
// The head limits sign-ins to 7 per 5 minutes for an address (`LOGIN_MAX`, `LOGIN_WINDOW`, answering 429), successful ones included. Each process of a run used to sign in
// for itself, and an installer run signs in once more for the first admin, so a few applies in a row from Settings, or a few runs of `install.sh`, were refused until the window
// passed (measured 2026-11-02: `login failed: 429`). The access token is good for minutes (`SESSION_EXPIRY`, 15 by default), so the first process of a run signs in, writes the
// token beside the account's login file, and the next one, in this run or the next, asks the head whether it still holds and uses it. A token the head no longer
// accepts, one about to expire or one of another account or head is not used: the process signs in, which is what it did before.
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** LibreChat's `uaParser` middleware answers `Illegal request` to anything that does not look like a desktop browser (the same guard `sync-agents.mjs` documents). */
export const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

/** A token with less than this left is not reused: the sync that holds it has to outlive it. */
export const MIN_LEFT_MS = 120_000;

/** When the JWT expires, in ms since the epoch, or null when the token does not say. */
export function expiryOf(token) {
  try {
    const exp = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")).exp;
    return typeof exp === "number" ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function readSaved(file) {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return typeof saved?.token === "string" ? saved : null;
  } catch {
    return null;
  }
}

/** Best effort: a state directory that cannot be written only means the next process signs in for itself. */
function save(file, saved) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch {
    // see above
  }
}

/**
 * The access token of `email` at `base`: the one saved in `file` when the head still accepts it, else a new sign-in, saved.
 *
 * @param {{ base: string, email: string, password: string, file?: string, fetchImpl?: typeof fetch, now?: () => number, log?: (line: string) => void }} args
 * @returns {Promise<{ token: string, reused: boolean }>}
 */
export async function headSession({ base, email, password, file, fetchImpl = fetch, now = Date.now, log = () => {} }) {
  const saved = file ? readSaved(file) : null;
  if (saved && saved.base === base && saved.email === email) {
    const expires = expiryOf(saved.token);
    if (expires != null && expires - now() >= MIN_LEFT_MS) {
      const alive = await fetchImpl(`${base}/api/user`, { headers: { authorization: `Bearer ${saved.token}`, "user-agent": BROWSER_UA } }).then((res) => res.ok, () => false);
      if (alive) {
        log(`the sync reused the head session of ${email} (${Math.round((expires - now()) / 60_000)} min left)`);
        return { token: saved.token, reused: true };
      }
    }
  }
  const res = await fetchImpl(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": BROWSER_UA },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  const { token } = await res.json();
  if (file) save(file, { base, email, token });
  log(`the sync signed in to the head as ${email}`);
  return { token, reused: false };
}

/** Where the session of the account whose login is in `loginFile` is kept: beside that file, which is a credential of the same account. */
export const headSessionFile = (loginFile) => join(dirname(loginFile), "librechat-session");
