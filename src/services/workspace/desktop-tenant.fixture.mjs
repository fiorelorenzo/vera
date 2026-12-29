// The example tenant with a workspace, and desktops when asked: what the tests of the running service start it on. Not a test.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const EXAMPLE = fileURLToPath(new URL("../../tenant/tenant.example.yaml", import.meta.url));

/**
 * Writes `<dir>/tenant.yaml` and answers the tenant's id. `change` edits it before it is written.
 */
export function writeDesktopTenant(dir, desktop, change = () => {}) {
  const tenant = parseYaml(readFileSync(EXAMPLE, "utf8"));
  tenant.features.workspace = true;
  tenant.features.desktop = desktop;
  tenant.credentials.WORKSPACE_API_KEY = "workspace.token";
  tenant.servers.push({
    name: "workspace",
    chatMenu: false,
    timeout: 60000,
    identity: "example-user",
    transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/mcp" },
    auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" },
    healthcheck: { tool: "workspace_list", args: {} },
    writeTools: ["delete"],
  });
  if (desktop) {
    tenant.servers.push({
      name: "desktop",
      chatMenu: false,
      timeout: 120000,
      identity: "example-user",
      transport: { kind: "streamable-http", url: "http://127.0.0.1:8330/desktop/mcp" },
      auth: { kind: "header", header: "Authorization", ref: "WORKSPACE_API_KEY", scheme: "Bearer" },
    });
    tenant.voices[0].servers.push("workspace", "desktop");
  }
  change(tenant);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(tenant));
  return tenant.id;
}
