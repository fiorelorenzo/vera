// `assistant browser <reset|token> --tenant <id> [--voice <name>]` (LOR-529): the operator's two
// levers on a tenant's browsers (`features.browser`).
//
//   reset  removes the voice's browser container and deletes its profile volume, so the next
//          call starts a browser with no cookies, no logins and no history. Without --voice it
//          resets every browser the tenant file names; a profile made from Settings is reset
//          by naming it (--voice <profile>), and stays, empty (LOR-765). The workspace volume (downloads, screenshots) is
//          kept, the line OpenBot's own `reset` draws.
//   token  derives the voice's bearer from the master secret and writes it to
//          `browser-<voice>.token` in the tenant's credential root (0600), so the voice's MCP
//          mount can name it in `credentials:` and `stdio.env` and render it into the head
//          container. It prints the path, never the value. The master stays on the host. Without
//          --voice it writes the tenant file's voices'; a profile made from Settings is named
//          with --voice <profile>, which is how a voice gets a mount on it (LOR-765).
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";
import { mkdirSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { containerBrowserFor } from "@assistant/harness-container/for-tenant.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

/** The credential file name a voice's derived bearer is written to. */
export const tokenFileName = (voice) => `browser-${voice}.token`;

/**
 * @param {{ repoRoot: string, tenant: string, subcommand: "reset" | "token", voice?: string,
 *   out?: (line: string) => void, clientsDir?: string, browsers?: ReturnType<typeof containerBrowserFor> }} args
 *   `browsers` and `clientsDir` exist so a test can run the command against a fake without Docker.
 * @returns {Promise<{ exitCode: number }>}
 */
export async function runBrowser({ repoRoot, tenant: tenantId, subcommand, voice, out = console.log, clientsDir = installClientsDir(), browsers }) {
  const { tenant } = resolveTenant(tenantId);
  if (!tenant.containerBrowser) {
    throw new CliError(`browser ${subcommand}: tenant "${tenant.id}" has no browser (features.browser is off)`, { exitCode: 2 });
  }
  const profiles = browsers ?? containerBrowserFor(tenant);
  const names = voice ? [voice] : profiles.profileNames;
  if (voice && !(await profiles.has(voice))) {
    throw new CliError(`browser ${subcommand}: tenant "${tenant.id}" has no container browser for voice or profile "${voice}" (have: ${profiles.profileNames.join(", ")}, and the profiles made from Settings)`, { exitCode: 2 });
  }

  for (const name of names) {
    if (subcommand === "reset") {
      const r = await profiles.reset({ name });
      out(`reset ${name}: container ${r.container ? "removed" : "was absent"}, profile volume ${r.profileVolume ? "deleted" : "was absent"}`);
    } else {
      const path = resolveCredentialPath(clientsDir, tenant, tokenFileName(name));
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Written beside the target and renamed over it, so a reader never sees half a token.
      const tmp = join(dirname(path), `.${basename(path)}.tmp`);
      writeFileSync(tmp, `${await profiles.token(name)}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
      out(`token ${name}: wrote ${path} (0600); name it in credentials: as "${tokenFileName(name)}"`);
    }
  }
  return { exitCode: 0 };
}
