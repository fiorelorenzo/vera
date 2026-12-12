// The shared secret the head signs a signed-in person's identity with, and the host services verify
// (`identity.mjs`). Same idea as `browser-gate-key.mjs` (LOR-513): `assistant render` creates the key when absent, never
// replaces one that exists, and writes its value into the rendered `secrets.env` as `ASSISTANT_IDENTITY_KEY`, the head's side.
//
// It lives under the config home (`<config home>/identity/<tenant id>.key`, 0600, directory 0700), beside the credentials
// and not in the state directory: the worker permission policy treats the config home as a credential store, and a
// dispatched worker (a model running as this user) that could read this key could sign as any user for any audience.
// A different key from the browser gate's on purpose: that one proves "this comes from the head", this one proves "the
// head says this person is signed in".
import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { configHome } from "../tenant/install.mjs";

export const IDENTITY_KEY_ENV = "ASSISTANT_IDENTITY_KEY";
/** Overrides the key file a host service reads (a test, a second install on one box). */
export const IDENTITY_KEY_FILE_ENV = "ASSISTANT_IDENTITY_KEY_FILE";
const MIN_KEY_LENGTH = 32;

/** `<config home>/identity/<tenant id>.key`. */
export const identityKeyFile = (tenantId, home = configHome()) => join(home, "identity", `${tenantId}.key`);

/** The key, or null when the file is absent or shorter than 32 characters. */
export function readIdentityKey(file) {
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length >= MIN_KEY_LENGTH ? key : null;
  } catch {
    return null;
  }
}

/**
 * The key of `tenantId`, created when absent (and the mode asserted). Never rotates and never overwrites a non-empty
 * file: the key is written whole to a private temp name and linked into place, so a racing render either wins the link
 * or reads the winner's complete file, never an empty one.
 */
export function ensureIdentityKey(tenantId, { file = identityKeyFile(tenantId) } = {}) {
  const existing = readIdentityKey(file);
  if (existing) {
    chmodSync(file, 0o600);
    return existing;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString("hex");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${key}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
    return key;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const winner = readIdentityKey(file);
    if (winner) return winner;
    // A file is there and is not a key (hand-made, truncated): refuse to destroy it.
    throw new Error(`${file} exists but holds no identity key (at least ${MIN_KEY_LENGTH} characters); fix or remove it by hand`);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone.
    }
  }
}
