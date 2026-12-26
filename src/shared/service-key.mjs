// A key two services of an installation share and nothing else holds: a file under the tenant's credential root, made by `render` (0600,
// never replaced) and copied to the services that are given it. It is no `credentials:` entry, so no tenant file can hand it to anything.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEY_CHARS = 32;

/** The key `name` under `root`, or null when the file is absent or holds none. */
export function readServiceKey(root, name) {
  try {
    const key = readFileSync(join(root, name), "utf8").trim();
    return key.length >= KEY_CHARS ? key : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function ensureServiceKey(root, name) {
  const file = join(root, name);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const key = readServiceKey(root, name);
  if (!key) throw new Error(`${file} exists but holds no key (at least ${KEY_CHARS} characters); fix or remove it by hand`);
  chmodSync(file, 0o600);
  return key;
}
