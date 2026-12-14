// Where a tenant's workspace lives on the host: every person's files, one directory per person and per voice
// (`src/services/workspace`). Under the install's data directory, so it is one tree to back up and restore
// (`src/install/backup/sources.mjs`, the `workspace` tree). One function, two callers (the render creates and
// mounts it, the service reads its own path from `VERA_WORKSPACE_DIR`, which compose sets to where it mounts it).
// `VERA_WORKSPACE_DIR` outranks the default, the way `VERA_ARTIFACTS_DIR` does for the artifacts directory.
import { join } from "node:path";
import { defaultStateDir } from "../secrets/browser-gate-key.mjs";

/** The workspace directory for `tenant`, an absolute path: `VERA_WORKSPACE_DIR` when it is absolute, else `<state dir>/data/workspace`
 * (`VERA_DATA`'s own default is `<state dir>/data`; a box that keeps its data elsewhere passes the directory it renders from). */
export function workspaceDirFor(tenant, env = process.env) {
  const fromEnv = env.VERA_WORKSPACE_DIR;
  if (typeof fromEnv === "string" && fromEnv.startsWith("/")) return fromEnv;
  if (!tenant?.id) throw new Error("workspaceDirFor: no tenant id to derive the default workspace directory from");
  return join(defaultStateDir(tenant.id), "data", "workspace");
}
