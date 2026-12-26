// What of the identity keys a container is mounted with, for its restart label (`com.vera.inputs`). A container keeps the file it was started with: a key made
// again, after one was lost, reaches it only when it is made again too, and `up -d` does that only for a definition that changed. Which files each service
// is given is read from compose.yml itself, so a new mount is stamped without being listed twice.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { readSigningKey } from "../secrets/identity-key.mjs";

const MOUNT = /\/identity\/\$\{VERA_TENANT_ID:-vera\}\.([^:]+):/;
let mounts;

/** `{ <compose service>: ["head.pem", "keyring", ...] }`, what follows `<tenant id>.` in each identity path it mounts. */
export function identityMounts() {
  if (!mounts) {
    const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
    mounts = Object.fromEntries(
      Object.entries(compose.services)
        .map(([name, service]) => [name, (service.volumes ?? []).map((volume) => MOUNT.exec(String(volume))?.[1]).filter(Boolean)])
        .filter(([, files]) => files.length > 0),
    );
  }
  return mounts;
}

/** Which file a path is now, without reading it: the keyring's directory is read live and the old shared secret is never digested. */
function fileOnDisk(path) {
  try {
    const { ino, birthtimeMs } = statSync(path);
    return `${ino}.${Math.trunc(birthtimeMs)}`;
  } catch {
    return "missing";
  }
}

/**
 * The stamp of the identity files `name` is given, or "" for a service given none. A private key stands by the id of its PUBLIC half
 * (`keyIdOf`); nothing here digests a private file or the shared secret.
 */
export function identityStamp(name, tenantId, home) {
  return (identityMounts()[name] ?? [])
    .map((file) => {
      const path = join(home, "identity", `${tenantId}.${file}`);
      return `${file}=${file.endsWith(".pem") ? (readSigningKey(path)?.kid ?? "missing") : fileOnDisk(path)}`;
    })
    .join(",");
}
