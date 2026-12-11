// Resolves `--tenant <id>` to a directory and a loaded, validated tenant (LOR-373), the one
// place every command (render, sync, doctor, up) goes through so all four fail the same way on
// the same states docs/tenants.md names, instead of each command inventing its own ENOENT
// message. Where the tenants live is an install-time setting (`ASSISTANT_TENANTS_ROOT`,
// `packages/core/install.mjs`), never a directory of this repository.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { tenantDirFor as installTenantDirFor, tenantsRoot } from "@assistant/core/install.mjs";
import { CliError } from "./errors.mjs";

/** The directory `loadTenant` reads `tenant.yaml` from (`ASSISTANT_TENANT_DIR` wins, else `<tenants root>/<id>`). */
export function tenantDirFor(tenantId) {
  return installTenantDirFor(tenantId);
}

function tenantIdsUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/**
 * Loads `<tenants root>/<id>/tenant.yaml`. Distinguishes the ways it can be absent (no tenants
 * root at all, a root with no directory for this id) from a schema failure, and never lets
 * either reach the caller as a bare ENOENT or zod stack trace. Skipped entirely when
 * `ASSISTANT_TENANT_DIR` overrides the directory: that env var points at one tenant directory
 * on purpose, so "is the tenants root populated" no longer applies.
 *
 * @returns {{ tenant: import("@assistant/core/tenant.mjs").Tenant, tenantDir: string }}
 */
export function resolveTenant(tenantId) {
  const overridden = Boolean(process.env.ASSISTANT_TENANT_DIR);
  const tenantDir = tenantDirFor(tenantId);

  if (!overridden) {
    const root = tenantsRoot();
    const existingIds = tenantIdsUnder(root);
    if (existingIds.length === 0) {
      throw new CliError(
        `${root} has no tenant directories. Point ASSISTANT_TENANTS_ROOT (or install.env) at the directory ` +
          `that holds one <tenant id>/tenant.yaml per tenant, or make the first one with: ` +
          `assistant install (examples/tenants/example/ is a complete tenant to copy)`,
        { exitCode: 2 },
      );
    }
    if (!existingIds.includes(tenantId)) {
      throw new CliError(
        `no tenant "${tenantId}" under ${root} (have: ${existingIds.sort().join(", ")}). ` +
          `Create ${join(root, tenantId, "tenant.yaml")} (examples/tenants/example/ is a complete tenant to copy).`,
        { exitCode: 2 },
      );
    }
  }

  let tenant;
  try {
    tenant = loadTenant(tenantDir);
  } catch (err) {
    // loadTenant's own message already names the file, the field, and the reason (a bad YAML
    // parse, a zod issue per field, or the credential-shaped-value guard); repeating any of that
    // here would only paraphrase it worse.
    throw new CliError(err.message, { exitCode: 1 });
  }
  return { tenant, tenantDir };
}
