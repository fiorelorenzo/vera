// `access.agents` where the head has one builder: an old file still loads with `personal` and with `central`, and `veractl
// doctor` and Settings say to remove the line, which the head's rendered environment alone switches on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { checkAccessAgents } from "../cli/lib/doctor.mjs";
import { createHealth } from "../services/settings/health.mjs";
import { READER, can } from "../services/settings/test-support.mjs";
import { loadTenant } from "../tenant/tenant.mjs";

const EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", "tenant", "tenant.example.yaml");

/** A tenant directory holding the example with `access` and `roles` as given, and a state directory with `env` rendered. */
function installation({ agents, roles, env = "" }) {
  const dir = mkdtempSync(join(tmpdir(), "own-agents-"));
  const file = parseYaml(readFileSync(EXAMPLE, "utf8"));
  file.access = { owner: "owner@example.com", ...(agents && { agents }) };
  if (roles) file.roles = roles;
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(file));
  writeFileSync(join(dir, "librechat.env"), `HOST=127.0.0.1\n${env}`);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const ON = "VERA_OWN_AGENTS=true\n";
const builder = [{ name: "makers", capabilities: { AGENTS: ["USE", "CREATE"] }, members: ["sam@example.com"], sections: ["agents"] }];

test("a tenant file with access.agents personal or central loads as before", () => {
  for (const [agents, roles] of [["personal", builder], ["central", undefined], [undefined, undefined]]) {
    const r = installation({ agents, roles, env: ON });
    try {
      assert.equal(loadTenant(r.dir).access.agents, agents ?? "central");
    } finally {
      r.done();
    }
  }
});

test("doctor says to remove the line with the switch on, and names the roles the file would then be refused for", () => {
  const r = installation({ agents: "personal", roles: builder, env: ON });
  try {
    const row = checkAccessAgents(r.dir, r.dir, {});
    assert.equal(row.status, "warn");
    assert.match(row.reason, /remove the line from tenant\.yaml, together with AGENTS\.CREATE and MARKETPLACE\.USE of the role "makers"/);
  } finally {
    r.done();
  }
});

test("doctor says nothing with the switch off, or where the file holds no line", () => {
  const off = installation({ agents: "personal", roles: builder });
  const none = installation({ env: ON });
  try {
    assert.equal(checkAccessAgents(off.dir, off.dir, {}), null);
    assert.equal(checkAccessAgents(none.dir, none.dir, {}), null);
  } finally {
    off.done();
    none.done();
  }
});

test("Settings' own check carries the warning, on or off, and only with the switch on", async () => {
  const on = installation({ agents: "central", env: ON });
  const off = installation({ agents: "central" });
  const health = (r, selfMonitor) =>
    createHealth({ stateDir: r.dir, tenantDir: r.dir, audit: { record: () => {} }, can, tenantNow: async () => ({ id: "homebase", features: { selfMonitor } }), env: {} }).read(READER);
  try {
    assert.deepEqual(await health(on, false), { enabled: false, warnings: [{ code: "access_agents", roles: [] }] });
    assert.deepEqual((await health(on, true)).warnings, [{ code: "access_agents", roles: [] }]);
    assert.deepEqual(await health(off, false), { enabled: false });
  } finally {
    on.done();
    off.done();
  }
});
