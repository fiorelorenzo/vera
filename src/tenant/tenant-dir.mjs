// Which tenant the running process serves. No tenant is the default: a deployment names its own,
// either as a directory (`ASSISTANT_TENANT_DIR`, what the rendered unit and the CLI set) or as an
// id under the tenants root (`ASSISTANT_TENANT`, see install.mjs). Called lazily, so a module that
// is imported where no tenant is configured (a dry run, a test) only fails when it needs one.
import { basename, join } from "node:path";
import { clientsDir, tenantDirFor } from "./install.mjs";
import { defaultStateDir } from "../secrets/browser-gate-key.mjs";
import { loadTenant } from "./tenant.mjs";
import { resolveCredentialPath } from "../render/render-env.mjs";

export const NO_TENANT_MESSAGE = "no tenant configured: set ASSISTANT_TENANT_DIR (a directory holding tenant.yaml) or ASSISTANT_TENANT (a tenant id under the tenants root)";

/** The directory holding the served tenant's `tenant.yaml`. */
export function tenantDir(env = process.env) {
  if (env.ASSISTANT_TENANT_DIR) return env.ASSISTANT_TENANT_DIR;
  if (env.ASSISTANT_TENANT) return tenantDirFor(env.ASSISTANT_TENANT, env);
  throw new Error(NO_TENANT_MESSAGE);
}

/** The served tenant's id: `ASSISTANT_TENANT`, else the name of its directory (`<tenants root>/<id>`). */
export function tenantId(env = process.env) {
  return env.ASSISTANT_TENANT || basename(tenantDir(env));
}

/**
 * The file holding the `email:` / `pass:` lines of the LibreChat account the sync and eval scripts
 * log in as: `LIBRECHAT_CREDS`, else `librechat-login` in the tenant's credentials directory.
 * `id` may be a function, called only when `LIBRECHAT_CREDS` is not set (so a caller that knows
 * the file needs no tenant).
 */
export function librechatLoginFile(id, env = process.env) {
  if (env.LIBRECHAT_CREDS) return env.LIBRECHAT_CREDS;
  return join(clientsDir(env), typeof id === "function" ? id() : id, "librechat-login");
}

/** The rendered `librechat.yaml` the sync and cost scripts read: `LIBRECHAT_CONFIG`, else the one `assistant render` wrote in the tenant's state dir. `id` may be a function, as for `librechatLoginFile`. */
export function librechatConfigFile(id, env = process.env) {
  if (env.LIBRECHAT_CONFIG) return env.LIBRECHAT_CONFIG;
  return join(defaultStateDir(typeof id === "function" ? id() : id), "librechat.yaml");
}

/**
 * The bearer-token file of one of this tenant's own servers: `env[envName]` when set (what a
 * rendered unit sets), else the file the tenant's `credentials` map names for `ref`, under the
 * install's credentials directory. Neither: an error saying which of the two to provide.
 */
export function serverTokenFile(ref, envName, env = process.env) {
  if (env[envName]) return env[envName];
  const tenant = loadTenant(tenantDir(env));
  const value = tenant.credentials[ref];
  if (value === undefined) throw new Error(`no token file: set ${envName}, or declare the ${ref} credential in the tenant's tenant.yaml`);
  return resolveCredentialPath(clientsDir(env), tenant, value);
}
