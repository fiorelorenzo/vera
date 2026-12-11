// `assistant sync [--write] [--record] --tenant <id>` (LOR-373). A thin wrapper: it resolves
// the tenant the same way every other command does (so the same three absent-submodule states
// are reported the same way, before ever spawning a subprocess), then hands
// `packages/core/sync-agents.mjs` its own `ASSISTANT_TENANT_DIR` and forwards the two flags it
// understands. No agent-sync logic is duplicated here; that script owns all of it.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTenant } from "./tenant-resolve.mjs";
import { defaultOutDir } from "./render.mjs";
import { CliError } from "./errors.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYNC_AGENTS_PATH = join(HERE, "..", "..", "core", "sync-agents.mjs");

/**
 * @param {{ repoRoot: string, tenant: string, write?: boolean, record?: boolean, avatars?: boolean }} args `avatars` uploads every voice's
 *   picture again (`sync-agents.mjs --avatars`), which a picture that changed needs: the agent keeps the one it has otherwise.
 * @param {(line: string) => void} [log]
 */
export function runSync({ repoRoot, tenant: tenantId, write = false, record = false, avatars = false, out }, log = console.log) {
  const { tenantDir } = resolveTenant(tenantId);

  const cliArgs = [SYNC_AGENTS_PATH];
  if (write) cliArgs.push("--write");
  if (record) cliArgs.push("--record");
  if (avatars) cliArgs.push("--avatars");

  // The sync rewrites the modelSpecs block of the RENDERED config and remembers the voice ->
  // agent map next to it (agents.json in the state dir), never the checked-in file.
  const outDir = out ?? defaultOutDir(tenantId);
  const config = join(outDir, "librechat.yaml");
  log(`running: node ${cliArgs.join(" ")} (ASSISTANT_TENANT_DIR=${tenantDir}, LIBRECHAT_CONFIG=${config})`);
  const result = spawnSync(process.execPath, cliArgs, {
    stdio: "inherit",
    env: { ...process.env, ASSISTANT_TENANT_DIR: tenantDir, LIBRECHAT_CONFIG: config },
  });
  if (result.error) throw new CliError(`failed to run sync-agents.mjs: ${result.error.message}`, { exitCode: 1 });
  return { exitCode: result.status ?? 1 };
}
