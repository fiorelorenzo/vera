// LOR-617: where a tenant's published artifacts live on the host (`tenant.yaml`'s `artifacts.dir`,
// default `artifacts` in the tenant's state dir). One function, two callers
// (`src/cli/lib/render.mjs` bind-mounts it read-only into the head,
// `src/services/escalation/artifacts-watch.mjs` watches it for a new one), so they cannot disagree.
// `ASSISTANT_ARTIFACTS_DIR` outranks the tenant file: a test or a one-off run points it elsewhere
// without touching the real directory, the way `ASSISTANT_DATA` does for the data volume.
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultStateDir } from "../secrets/browser-gate-key.mjs";

const expandHome = (path) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);

/** The artifacts directory for `tenant`, an absolute path. A relative `ASSISTANT_ARTIFACTS_DIR`
 * or `artifacts.dir` is ignored: it would mean "wherever this process happens to run".
 * Neither set: `<state dir>/artifacts` (`~/.local/state/assistant/<tenant id>/artifacts`). */
export function artifactsDirFor(tenant, env = process.env) {
  const fromEnv = env.ASSISTANT_ARTIFACTS_DIR;
  if (typeof fromEnv === "string" && fromEnv.startsWith("/")) return fromEnv;
  const configured = tenant?.artifacts?.dir;
  if (typeof configured === "string") {
    const expanded = expandHome(configured);
    if (expanded.startsWith("/")) return expanded;
  }
  if (!tenant?.id) throw new Error("artifactsDirFor: no tenant id to derive the default artifacts directory from");
  return join(defaultStateDir(tenant.id), "artifacts");
}
