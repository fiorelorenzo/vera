// LOR-904, LOR-917: `up -d` starts a service again when what it read at start changed (a credential file it is given, the tenant blocks it reads) and leaves every other one running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { composeProfileLines } from "./render-compose.mjs";
import { INPUT_SERVICES, SERVICES, credentialEntriesOf, inputsVarOf, serviceValues } from "./service-spec.mjs";
import { composeTenant } from "./fixture.mjs";

const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });

/** The digest each service carries after a render of this tenant over this credentials directory. */
function digests(tenant, clients, dir) {
  const where = { home: join(dir, "home"), tenantDir: join(dir, "tenant"), clientsDir: clients, installEnv: join(dir, "install.env") };
  const { lines } = composeProfileLines(tenant, { ...where, env: {}, values: serviceValues(tenant, { repo: dir, ...where }) });
  return Object.fromEntries(INPUT_SERVICES.map((name) => [name, lines.find((l) => l.startsWith(`${inputsVarOf(name)}=`))?.split("=")[1]]));
}
const changed = (a, b) => Object.keys(a).filter((name) => a[name] !== b[name]).sort();

function withInstall(fn) {
  const dir = mkdtempSync(join(tmpdir(), "service-inputs-"));
  try {
    const tenant = composeTenant({ features: "full", browserEgress: ["example.com"] });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    for (const value of Object.values(tenant.credentials)) if (typeof value === "string") writeFileSync(join(clients, tenant.id, value), "v1\n");
    fn(tenant, clients, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("every service that carries the label has a digest variable, and compose.yml labels it with that variable", () => {
  for (const name of INPUT_SERVICES) {
    assert.equal(compose.services[name]?.labels?.["com.assistant.inputs"], `\${${inputsVarOf(name)}:-none}`, name);
  }
  assert.ok(Object.keys(SERVICES).every((name) => INPUT_SERVICES.includes(name)));
});

test("replacing a credential file moves the digest of exactly the services that are given it", () => {
  withInstall((tenant, clients, dir) => {
    const before = digests(tenant, clients, dir);
    assert.deepEqual(digests(tenant, clients, dir), before, "nothing changed, nothing moves");
    const file = tenant.credentials.HINDSIGHT_API_KEY;
    writeFileSync(join(clients, tenant.id, file), "v2\n");
    const readers = Object.keys(SERVICES).filter((name) => credentialEntriesOf(name, tenant).some((e) => e.file === file)).sort();
    assert.ok(readers.includes("memory-gate"));
    assert.deepEqual(changed(before, digests(tenant, clients, dir)), readers);
  });
});

test("a changed containerBrowser block moves exactly the services that read it", () => {
  withInstall((tenant, clients, dir) => {
    const before = digests(tenant, clients, dir);
    const [voice] = Object.keys(tenant.containerBrowser.voices);
    tenant.containerBrowser.voices[`${voice}-renamed`] = tenant.containerBrowser.voices[voice];
    delete tenant.containerBrowser.voices[voice];
    assert.deepEqual(changed(before, digests(tenant, clients, dir)), ["browser-broker", "browser-live", "dispatch", "docker-guard", "docker-guard-settings", "escalation", "settings"]);
  });
});
