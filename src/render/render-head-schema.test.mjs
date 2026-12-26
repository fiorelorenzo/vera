// What the render writes for the message cards and the approval questions, kept for the head's own schema to judge: a head refuses its whole file for one bad field and does
// not start. The fork's `packages/api/src/agents/hitl/rendered.spec.ts` parses the fixture: `VERA_UPDATE_FIXTURES=1 node --test <this file>` writes it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { ENTRIES } from "../services/settings/connector-catalog/entries.mjs";
import { catalog } from "../services/settings/connector-catalog/index.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderLibrechat } from "./render-librechat.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = new URL("../../apps/librechat/packages/api/src/agents/hitl/renderedPolicy.fixture.json", import.meta.url);

/** The fixture tenant with one connector of every entry of the catalog mounted beside its own. */
function tenantWithEveryConnector() {
  const file = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
  const refs = { key: "EVERY_KEY", connection: "EVERY_CONNECTION", clientId: "EVERY_CLIENT_ID", clientSecret: "EVERY_CLIENT_SECRET" };
  const files = { adminKeyFile: "every-admin", apiIdFile: "every-api-id", apiHashFile: "every-api-hash" };
  /* A messaging connector is a person's own account, so it names its owner. */
  const mount = (entry) => catalog.serverFor(entry, { name: `every-${entry.id}`, refs, account: "every", port: 8799, files });
  file.servers.push(...ENTRIES.map((entry) => (entry.auth.kind === "messaging" ? { ...mount(entry), owner: file.access.owner } : mount(entry))));
  for (const name of Object.values(refs)) file.credentials[name] = structuredClone(Object.values(file.credentials)[0]);
  const dir = mkdtempSync(join(tmpdir(), "render-head-schema-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(file));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the policy and the message tools of a tenant with every connector are the ones the head's schema is tested on", () => {
  const rendered = parseYaml(renderLibrechat(tenantWithEveryConnector()));
  for (const entry of ENTRIES) assert.ok(rendered.mcpServers[`every-${entry.id}`], `${entry.id} is not rendered`);
  const messageTools = Object.fromEntries(Object.entries(rendered.mcpServers).flatMap(([name, server]) => (server.messageTools ? [[name, server.messageTools]] : [])));
  const text = `${JSON.stringify({ toolApproval: rendered.endpoints.agents.toolApproval, messageTools }, null, 1)}\n`;
  if (process.env.VERA_UPDATE_FIXTURES) writeFileSync(FIXTURE, text);
  assert.equal(readFileSync(FIXTURE, "utf8"), text);
});
