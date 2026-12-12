// LOR-1149: where the sealed file of a machine key (`secrets:` entry with a `file`) is, and what binds its envelope to its name. Shared by the Settings service, which seals a
// value into it, and the secrets broker, which is the only code that opens it to hand the value out (`src/services/secrets-broker`).
import { resolve, sep } from "node:path";
import { credentialAad } from "./vault.mjs";
import { credentialRootFor } from "../render/render-env.mjs";

/** The sealed file of `entry` (a typed entry or a raw `secrets:` entry), or null when it has none or would leave the tenant's credentials folder. */
export function secretFilePath(tenant, entry, clientsDir) {
  if (typeof entry?.file !== "string") return null;
  const root = resolve(credentialRootFor(tenant, clientsDir));
  const file = resolve(root, entry.file);
  return file.startsWith(`${root}${sep}`) ? file : null;
}

/** The additional authenticated data of the envelope in a key's own file: the tenant and `secrets/<name>`, so it opens under no other name. */
export const secretAad = (tenantId, name) => credentialAad(tenantId, `secrets/${name}`);
