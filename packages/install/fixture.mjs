// A loaded tenant of the compose profile for the tests of this package: the scaffold's output, written to a directory and read back
// through the real schema, so a test never exercises a shape the loader would refuse.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { buildTenant, tenantFiles } from "./scaffold.mjs";

export const HOME = "/srv/assistant/home";
export const REPO = "/opt/assistant";
export const WHERE = { repo: REPO, home: HOME, tenantDir: `${HOME}/.config/assistant/tenants/assistant`, clientsDir: `${HOME}/.config/assistant/credentials`, installEnv: `${HOME}/.config/assistant/install.env` };

/** @param {Record<string, any>} [answers] @param {(tenant: any) => void} [edit] a change applied to the scaffold before it is written. */
export function composeTenant(answers = {}, edit = () => {}) {
  const tenant = buildTenant({ domain: "assistant.example.test", adminEmail: "admin@assistant.example.test", ...answers });
  edit(tenant);
  const dir = mkdtempSync(join(tmpdir(), "compose-tenant-"));
  try {
    for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), rel === "tenant.yaml" ? text : text);
    }
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
