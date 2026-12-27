// The one reader of a tenant's credential by NAME (the model code uses it for a provider's key and a search API's key; the container harness for the
// coding agents' environment). A credential is a name in `tenant.yaml`'s `credentials:` map; its value is a file under
// the install's credentials directory: a bare value as made by hand, or one typed in the head's Settings and encrypted (`vault.mjs`).
import { resolveCredentialPath } from "../render/render-env.mjs";
import { clientsDir } from "../tenant/install.mjs";
import { readCredential as readVaultCredential, credentialAad } from "./vault.mjs";

/**
 * The value of credential `name` of `tenant`, trimmed. Throws a readable error naming the file; the file is read at each call, never at
 * load and never cached, so a tenant whose key is not provisioned yet still loads and a rotated key is the next call's key.
 *
 * @param {import("../tenant/tenant.mjs").Tenant} tenant
 * @returns {(name: string) => string}
 */
export function credentialReader(tenant, env = process.env) {
  return (name) => {
    const ref = tenant.credentials[name];
    if (!ref) throw new Error(`tenant ${tenant.id} declares no credential "${name}"`);
    const path = resolveCredentialPath(clientsDir(env), tenant, ref);
    let value;
    try {
      value = readVaultCredential(path, { aad: credentialAad(tenant.id, name), tenant, env }).trim();
    } catch (err) {
      throw new Error(`credential ${name} of tenant ${tenant.id} cannot be read at ${path} (${err.code ?? err.message})`);
    }
    if (!value) throw new Error(`credential ${name} of tenant ${tenant.id} is empty (${path})`);
    return value;
  };
}
