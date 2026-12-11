// The shared secret between the head and the escalation service for the two routes that can start
// or grant a browser action from the chat (`/browser-gate/preflight`, `/browser-gate/chat-decision`).
//
// `assistant render` creates `<state>/browser-gate.key` (0600, 32 random bytes as hex) when it is
// absent and never replaces one that exists, and writes its value into the rendered `secrets.env` as
// `BROWSER_GATE_KEY`, which the head's hook and its resume notification send as `x-browser-gate-key`.
// The escalation service reads the same file. A process of the same user can read the file and the
// env as it can every other secret here; what the key stops is the model and a page, which know the
// ids but not this.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const BROWSER_GATE_KEY_HEADER = "x-browser-gate-key";
export const BROWSER_GATE_KEY_ENV = "BROWSER_GATE_KEY";

/** `<state dir>/browser-gate.key`; the state dir is `~/.local/state/assistant/<tenant id>` unless `render` was given another. */
export const browserGateKeyFile = (stateDir) => join(stateDir, "browser-gate.key");
export const defaultStateDir = (tenantId) => join(homedir(), ".local", "state", "assistant", tenantId);

/** The key, or null when the file is absent or empty. */
export function readBrowserGateKey(file) {
  try {
    const key = readFileSync(file, "utf8").trim();
    return key.length >= 32 ? key : null;
  } catch {
    return null;
  }
}

/** The key in `<stateDir>/browser-gate.key`, created (and the mode asserted) when absent. Never rotates. */
export function ensureBrowserGateKey(stateDir) {
  const file = browserGateKeyFile(stateDir);
  const existing = readBrowserGateKey(file);
  if (existing) {
    chmodSync(file, 0o600);
    return existing;
  }
  mkdirSync(stateDir, { recursive: true });
  const key = randomBytes(32).toString("hex");
  // `wx` so two renders racing never replace each other's key; the loser reads the winner's.
  try {
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST" || !existsSync(file)) throw err;
    const winner = readBrowserGateKey(file);
    if (winner) return winner;
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
  }
  return key;
}

/** Constant-time comparison of a presented key with the expected one (both reduced to a fixed-length digest first). */
export function browserGateKeyMatches(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string" || !expected) return false;
  const digest = (v) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}
