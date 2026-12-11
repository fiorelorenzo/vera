// LOR-794, LOR-813: `repo-sync.mjs` wired to this installation: the tenant file read afresh when it changes (Settings writes the list there and this
// service does not restart for it), the GitHub App's read-only clone tokens asked of the Settings service, and the state under the services' own home.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createCloneTokens, createGithubSettings } from "@assistant/core/github-settings.mjs";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { createRepoSync, repoFolders, repoSyncStateFile } from "./repo-sync.mjs";
import { tenantDir } from "./tenant-dir.mjs";

/**
 * @param {import("@assistant/core/tenant.mjs").Tenant} served the tenant this process started with
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, log?: (line: string) => void, settings?: ReturnType<typeof createGithubSettings> }} [options]
 */
export function startRepoSync(served, { home = homedir(), env = process.env, log = (line) => process.stdout.write(`${line}\n`), settings = null } = {}) {
  let current = { mtime: null, tenant: served };
  const tenantNow = () => {
    // The file is parsed again only when it changed; one that does not load right now (a write in progress) leaves the last good one in force.
    try {
      const mtime = statSync(join(tenantDir(), "tenant.yaml")).mtimeMs;
      if (mtime !== current.mtime) current = { mtime, tenant: loadTenant(tenantDir()) };
    } catch {
      /* keep what is in force */
    }
    return current.tenant;
  };
  const sync = createRepoSync({
    repos: () => {
      const tenant = tenantNow();
      // No agents, no repositories to offer: a run cannot start, so nothing is cloned.
      if (!tenant.features.dispatch) return null;
      return { entries: tenant.dispatch.repos, host: tenant.dispatch.repoHost, setupCommands: tenant.dispatch.setupCommands, ...repoFolders(tenant.dispatch, home) };
    },
    cloneToken: createCloneTokens({ settings: settings ?? createGithubSettings({ tenant: tenantNow, env }) }),
    stateFile: repoSyncStateFile(home),
    log: (line) => log(line),
  });
  const stop = sync.start();
  return { status: sync.status, reconcile: sync.reconcile, stop };
}
