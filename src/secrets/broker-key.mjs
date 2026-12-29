// The key the callers of the secrets broker (`src/services/secrets-broker`) present to it: the Settings service (for a machine's reads), dispatch (for a run's) and the
// operator's own tools. It is the broker's one service credential; a person, a run or a sandbox job never holds it (a run holds its own run key, a job its own token).
//
// `veractl render` creates `<state>/broker.key` (0600, 32 random bytes as hex) when it is absent and never replaces one that exists, like the browser gate's key
// (`browser-gate-key.mjs`). The broker and dispatch are given a read-only copy of that one file (compose.yml mounts it at `/run/vera/broker.key`, named by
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

/** The key in `file`, made (0600, in `stateDir`) when absent and never replaced: two renders racing end with one key. */
function ensureKeyFile(stateDir, file) {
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

/** The key in `<stateDir>/broker.key`, made (0600) when absent and never replaced: two renders racing end with one key. */
export const ensureBrokerKey = (stateDir) => ensureKeyFile(stateDir, brokerKeyFile(stateDir));

/**
 * The sandbox egress service's own credential (`<state>/sandbox-egress.key`): a second key the broker accepts from that one service for the lease routes and for one caller, `{ kind: "job", via: "egress" }`,
 * and for nothing else (`src/services/secrets-broker/http.mjs`). The service parses traffic from sandbox runs, so it is never given the service key, which opens every route.
 */
export const SANDBOX_EGRESS_KEY_FILE_ENV = "SANDBOX_EGRESS_KEY_FILE";
export const sandboxEgressKeyFile = (stateDir) => join(stateDir, "sandbox-egress.key");
export const ensureSandboxEgressKey = (stateDir) => ensureKeyFile(stateDir, sandboxEgressKeyFile(stateDir));
/** Where the broker reads that key: `SANDBOX_EGRESS_KEY_FILE`, else `<VERA_STATE_DIR>/sandbox-egress.key`. Null when neither is set. */
export function sandboxEgressKeyPathFor(env = process.env) {
  if (env[SANDBOX_EGRESS_KEY_FILE_ENV]) return env[SANDBOX_EGRESS_KEY_FILE_ENV];
  return env.VERA_STATE_DIR ? sandboxEgressKeyFile(env.VERA_STATE_DIR) : null;
}

/**
 * The workspace service's own credential (`<state>/sandbox-jobs.key`): the third key the broker accepts, from that one service, and only to mint a sandbox job's token and to end it
 * (`POST /v1/job-tokens`, `POST /v1/job-tokens/<job>/revoke`). It cannot lease, read or list anything, so a compromised workspace service can name a job but has no key of the broker's
 * to read with; the job's own token (which the service hands to the container) is what leases.
 */
export const SANDBOX_JOBS_KEY_FILE_ENV = "SANDBOX_JOBS_KEY_FILE";
export const sandboxJobsKeyFile = (stateDir) => join(stateDir, "sandbox-jobs.key");
export const ensureSandboxJobsKey = (stateDir) => ensureKeyFile(stateDir, sandboxJobsKeyFile(stateDir));
/** Where the broker reads that key: `SANDBOX_JOBS_KEY_FILE`, else `<VERA_STATE_DIR>/sandbox-jobs.key`. Null when neither is set. */
export function sandboxJobsKeyPathFor(env = process.env) {
  if (env[SANDBOX_JOBS_KEY_FILE_ENV]) return env[SANDBOX_JOBS_KEY_FILE_ENV];
  return env.VERA_STATE_DIR ? sandboxJobsKeyFile(env.VERA_STATE_DIR) : null;
}

/**
 * The key each asking service proves itself with to the broker (`<state>/ask/<service>.key`), one of its own: it gets that service's names and nothing else
 * (`services/secrets-broker/asked.mjs`). The service is mounted with its one file, the broker with the folder.
 */
export const ASK_KEYS_DIR_ENV = "VERA_ASK_KEYS_DIR";
export const askKeysDir = (stateDir) => join(stateDir, "ask");
export const askKeyFile = (stateDir, service) => join(askKeysDir(stateDir), `${service}.key`);
export const ensureAskKey = (stateDir, service) => ensureKeyFile(askKeysDir(stateDir), askKeyFile(stateDir, service));
/** The folder the broker reads them in: `VERA_ASK_KEYS_DIR`, else `<VERA_STATE_DIR>/ask`. */
export const askKeysDirFor = (env = process.env) => env[ASK_KEYS_DIR_ENV] || (env.VERA_STATE_DIR ? askKeysDir(env.VERA_STATE_DIR) : null);

/** Whether `presented` is `expected`, in constant time (both are reduced to a digest of one length first). */
export function brokerKeyMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string" || expected.length < 32) return false;
  const digest = (value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Where the broker is, for a service on the host's network: `BROKER_URL`, else the loopback port. */
export const brokerUrlFor = (env = process.env) => (env[BROKER_URL_ENV] || `http://127.0.0.1:${Number(env.BROKER_PORT) || DEFAULT_BROKER_PORT}`).replace(/\/+$/, "");

/** Where a service reads the key: `BROKER_KEY_FILE`, else `<VERA_STATE_DIR>/broker.key`. Null when neither is set. */
export function brokerKeyPathFor(env = process.env) {
  if (env[BROKER_KEY_FILE_ENV]) return env[BROKER_KEY_FILE_ENV];
  return env.VERA_STATE_DIR ? brokerKeyFile(env.VERA_STATE_DIR) : null;
}
