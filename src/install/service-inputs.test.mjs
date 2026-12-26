// `up -d` starts a service again when what it read at start changed (a credential file it is given, the tenant blocks it reads) and leaves every other one running.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { composeProfileLines } from "./render-compose.mjs";
import { identityMounts } from "./identity-stamp.mjs";
import { ensureIdentityKey, ensureIdentityKeys, identityKeyFile, keyringFile, signingKeyFile } from "../secrets/identity-key.mjs";
import { ensureNoticeKeys, noticeKeyFile } from "../secrets/notice-key.mjs";
import { checkAccess } from "../cli/lib/doctor-access.mjs";
import { INPUT_SERVICES, SERVICES, credentialEntriesOf, inputsVarOf, serviceValues } from "./service-spec.mjs";
import { composeTenant } from "./fixture.mjs";

const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });

/** The digest each service carries after a render of this tenant over this credentials directory. */
function digests(tenant, clients, dir) {
  const where = { home: join(dir, "home"), tenantDir: join(dir, "tenant"), clientsDir: clients, installEnv: join(dir, "install.env") };
  const { lines } = composeProfileLines(tenant, { ...where, env: { VERA_CONFIG_HOME: join(dir, "config") }, values: serviceValues(tenant, { repo: dir, ...where }) });
  return Object.fromEntries([...INPUT_SERVICES, "api"].map((name) => [name, lines.find((l) => l.startsWith(`${inputsVarOf(name)}=`))?.split("=")[1]]));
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
    assert.equal(compose.services[name]?.labels?.["com.vera.inputs"], `\${${inputsVarOf(name)}:-none}`, name);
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
    assert.deepEqual(changed(before, digests(tenant, clients, dir)), ["browser-broker", "browser-live", "docker-guard", "docker-guard-settings", "escalation", "settings"]);
  });
});

/** Every key a render makes, over the installation in `dir`. */
function renderKeys(tenant, home) {
  ensureIdentityKey(tenant.id, { file: identityKeyFile(tenant.id, home) });
  ensureIdentityKeys(tenant.id, { home });
  ensureNoticeKeys(tenant.id, { home });
}

test("every service that mounts an identity file carries the restart label, and each file is stamped", () => {
  const given = Object.keys(identityMounts()).filter((name) => name !== "api-next");
  assert.ok(given.includes("api") && given.includes("skills") && given.includes("watch"));
  for (const name of given) assert.equal(compose.services[name]?.labels?.["com.vera.inputs"], `\${${inputsVarOf(name)}:-none}`, name);
});

test("a key lost and made again moves the digest of exactly the services that are given it", () => {
  withInstall((tenant, clients, dir) => {
    const home = join(dir, "config");
    renderKeys(tenant, home);
    const before = digests(tenant, clients, dir);
    renderKeys(tenant, home);
    assert.deepEqual(digests(tenant, clients, dir), before, "a render that replaces nothing moves nothing");
    // This tenant has not every feature on, so not every service has a label rendered.
    const given = (file) => Object.entries(identityMounts()).filter(([name, files]) => files.includes(file) && before[name] !== undefined).map(([name]) => name).sort();
    const lost = {
      "head.pem": signingKeyFile(tenant.id, "head", home),
      "skills.pem": signingKeyFile(tenant.id, "skills", home),
      "projects.pem": signingKeyFile(tenant.id, "projects", home),
      "memory.pem": signingKeyFile(tenant.id, "memory", home),
      "watch.pem": noticeKeyFile(tenant.id, "watch", home),
      "routine-notify.pem": noticeKeyFile(tenant.id, "routine-notify", home),
    };
    for (const file of ["head.pem", "skills.pem", "memory.pem", "watch.pem"]) assert.ok(given(file).length > 0, file);
    for (const [file, path] of Object.entries(lost)) {
      const was = digests(tenant, clients, dir);
      rmSync(path);
      renderKeys(tenant, home);
      const mounted = given(file);
      assert.deepEqual(changed(was, digests(tenant, clients, dir)), mounted, file);
    }
    // The keyring's directory made again: every service that holds it open has the old one.
    const was = digests(tenant, clients, dir);
    rmSync(join(keyringFile(tenant.id, home), ".."), { recursive: true });
    renderKeys(tenant, home);
    const moved = changed(was, digests(tenant, clients, dir));
    // A file system may hand a new directory the old one's number at once; then only its birth time tells them apart.
    assert.deepEqual(moved, given("keyring"));
  });
});

test("a key that became a directory is said plainly by the render and by doctor", () => {
  withInstall((tenant, clients, dir) => {
    const home = join(dir, "config");
    renderKeys(tenant, home);
    for (const path of [signingKeyFile(tenant.id, "head", home), noticeKeyFile(tenant.id, "watch", home), identityKeyFile(tenant.id, home)]) {
      rmSync(path);
      mkdirSync(path);
      assert.throws(() => renderKeys(tenant, home), /is a directory, not a key.*rmdir/s);
      const was = process.env.VERA_CONFIG_HOME;
      process.env.VERA_CONFIG_HOME = home;
      const row = checkAccess(tenant);
      if (was === undefined) delete process.env.VERA_CONFIG_HOME;
      else process.env.VERA_CONFIG_HOME = was;
      assert.equal(row.status, "fail");
      assert.match(row.reason, /is a directory, not a key/);
      rmSync(path, { recursive: true });
      renderKeys(tenant, home);
    }
  });
});
