// LOR-1149: the one place that opens the value of a machine key: the sealed file of its own (`secrets/<name>.secret`, bound to `<tenant>/secrets/<name>` by the vault's additional
// authenticated data) or the credential it points at. The Settings service seals values into these files and never opens one to hand it on; this is.
import { readCredential } from "@assistant/core/vault.mjs";
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";
import { secretAad, secretFilePath } from "@assistant/core/secret-files.mjs";
import { createCredentials } from "@assistant/settings/credentials.mjs";

/**
 * @param {{ env?: NodeJS.ProcessEnv }} options
 * @returns {(tenant: object, entry: object) => string | null} null when nothing is stored; throws when a value is there and does not open with this key for this tenant and name.
 */
export function createReader({ env = process.env } = {}) {
  const credentials = createCredentials({ env });
  return (tenant, entry) => {
    if (typeof entry.credential === "string") return credentials.readValueStrict(tenant, entry.credential);
    const file = secretFilePath(tenant, entry, installClientsDir(env));
    if (file === null) return null;
    try {
      const value = readCredential(file, { aad: secretAad(tenant.id, entry.name), env });
      return value === "" ? null : value;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  };
}
