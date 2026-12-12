// LOR-1149: the key the callers of the secrets broker (`src/services/secrets-broker`) present to it: the Settings service (for a machine's reads), dispatch (for a run's) and the
// operator's own tools. It is the broker's one service credential; a person, a run or a sandbox job never holds it (a run holds its own run key, a job its own token).
//
// `assistant render` creates `<state>/broker.key` (0600, 32 random bytes as hex) when it is absent and never replaces one that exists, like the browser gate's key
// (`browser-gate-key.mjs`). The broker and dispatch are given a read-only copy of that one file (compose.yml mounts it at `/run/assistant/broker.key`, named by
// `BROKER_KEY_FILE`); the Settings service reads it from the state directory it already owns.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";

export const BROKER_KEY_FILE_ENV = "BROKER_KEY_FILE";
export const BROKER_URL_ENV = "BROKER_URL";
/** Where the broker listens on the host's loopback unless `BROKER_PORT` says otherwise. */
export const DEFAULT_BROKER_PORT = 8336;

/** `<state dir>/broker.key`. */
export const brokerKeyFile = (stateDir) => join(stateDir, "broker.key");

/** The key in `file`, or null when it is absent or too short to be one. */
export function readBrokerKey(file) {
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length >= 32 ? key : null;
  } catch {
    return null;
  }
}

/** The key in `<stateDir>/broker.key`, made (0600) when absent and never replaced: two renders racing end with one key. */
export function ensureBrokerKey(stateDir) {
  const file = brokerKeyFile(stateDir);
  const existing = readBrokerKey(file);
  if (existing) {
    chmodSync(file, 0o600);
    return existing;
  }
  mkdirSync(stateDir, { recursive: true });
  const key = randomBytes(32).toString("hex");
  try {
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST" || !existsSync(file)) throw err;
    const winner = readBrokerKey(file);
    if (winner) return winner;
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
  }
  return key;
}

/** Whether `presented` is `expected`, in constant time (both are reduced to a digest of one length first). */
export function brokerKeyMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string" || expected.length < 32) return false;
  const digest = (value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Where the broker is, for a service on the host's network: `BROKER_URL`, else the loopback port. */
export const brokerUrlFor = (env = process.env) => (env[BROKER_URL_ENV] || `http://127.0.0.1:${Number(env.BROKER_PORT) || DEFAULT_BROKER_PORT}`).replace(/\/+$/, "");

/** Where a service reads the key: `BROKER_KEY_FILE`, else `<ASSISTANT_STATE_DIR>/broker.key`. Null when neither is set. */
export function brokerKeyPathFor(env = process.env) {
  if (env[BROKER_KEY_FILE_ENV]) return env[BROKER_KEY_FILE_ENV];
  return env.ASSISTANT_STATE_DIR ? brokerKeyFile(env.ASSISTANT_STATE_DIR) : null;
}
