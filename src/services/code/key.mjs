// The key the head presents to the code service for what it does in a paired machine's name (`runner-api.mjs`): `code-service.key` under the
// tenant's credential root, made by `render` (0600, never replaced) and written into the head's `secrets.env`. No run and no machine holds it.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CODE_KEY_FILE = "code-service.key";
export const CODE_KEY_ENV = "CODE_SERVICE_KEY";
const KEY_CHARS = 32;

/** The key under `root`, or null when the file is absent or holds none. */
export function readCodeKey(root) {
  try {
    const key = readFileSync(join(root, CODE_KEY_FILE), "utf8").trim();
    return key.length >= KEY_CHARS ? key : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function ensureCodeKey(root) {
  const file = join(root, CODE_KEY_FILE);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const key = readCodeKey(root);
  if (!key) throw new Error(`${file} exists but holds no key (at least ${KEY_CHARS} characters); fix or remove it by hand`);
  chmodSync(file, 0o600);
  return key;
}
