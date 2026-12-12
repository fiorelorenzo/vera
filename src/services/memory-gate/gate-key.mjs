// The shared secret between the head and the memory gate (`gate.mjs`): the bearer the head's memory mounts send.
//
// `assistant render` creates `memory-gate.key` (0600, 32 random bytes as hex) under the tenant's credential root when it is
// absent and never replaces one that exists, and writes its value into the rendered `secrets.env` as `MEMORY_GATE_KEY`, which the
// rendered `librechat.yaml` references as `Authorization: Bearer ${MEMORY_GATE_KEY}`. The gate reads the same file. It is a
// different key from Hindsight's own: the head's key opens the gate only, and the real Hindsight key stays with the gate.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export const MEMORY_GATE_KEY_FILE = "memory-gate.key";
export const MEMORY_GATE_KEY_ENV = "MEMORY_GATE_KEY";
/** The loopback port of the gate. 8331 is the subscription proxy's. */
export const MEMORY_GATE_PORT = 8333;

const KEY_CHARS = 32;

/** The key under `root` (the tenant's credential root), or null when the file is absent or too short. */
export function readMemoryGateKey(root) {
  try {
    const key = readFileSync(join(root, MEMORY_GATE_KEY_FILE), "utf8").trim();
    return key.length >= KEY_CHARS ? key : null;
  } catch {
    return null;
  }
}

/** The key under `root`, created (0600) when absent. Never rotates; a file that exists but holds no key is an error, not overwritten. */
export function ensureMemoryGateKey(root) {
  const file = join(root, MEMORY_GATE_KEY_FILE);
  const existing = readMemoryGateKey(root);
  if (existing) {
    chmodSync(file, 0o600);
    return existing;
  }
  if (existsSync(file) && readFileSync(file, "utf8").trim() !== "") throw new Error(`${file} exists but holds no key (at least ${KEY_CHARS} characters); fix or remove it by hand`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const key = randomBytes(32).toString("hex");
  try {
    // `wx` so two renders racing never replace each other's key; the loser reads the winner's.
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const winner = readMemoryGateKey(root);
    if (winner) return winner;
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
  }
  chmodSync(file, 0o600);
  return key;
}
