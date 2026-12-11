// LOR-1147: the typed entry every secret is described by, and how a read is resolved against its grants.
import test from "node:test";
import assert from "node:assert/strict";
import { GrantSchema, SecretSchema, entryOf, entryProblems, granted, legacyGrants, machineSurface, typedSecrets, visible } from "./secret-schema.mjs";

const OWNER = "owner@example.com";
const OTHER = "other@example.com";

/** What `packages/settings/secrets.mjs` decided before LOR-1147: the machine is listed and the person is the owner. */
const oldRule = (secret, machineId, person) => secret.machines.includes(machineId) && secret.owner === person.toLowerCase();

test("every key made before the typed schema is read as a personal entry with one grant per machine, and resolves exactly as the old rule did", () => {
  const legacy = {
    "linear-vortex": { credential: "LINEAR_KEY", note: "a note", owner: OWNER, machines: ["desktop-2"] },
    "pitchbox-env": { file: "secrets/pitchbox-env.secret", kind: "env", path: "~/.env", owner: OWNER, machines: ["desktop-2", "laptop"] },
    "nobody-yet": { file: "secrets/nobody-yet.secret", owner: OWNER, machines: [] },
  };
  for (const [name, raw] of Object.entries(legacy)) {
    const secret = SecretSchema.parse(raw);
    const entry = entryOf(name, secret);
    assert.equal(entry.class, "personal");
    assert.equal(entry.owner, OWNER);
    assert.equal(entry.type, secret.kind === "env" ? "env" : "token");
    assert.deepEqual(entry.grants, secret.machines.map((id) => ({ person: OWNER, surface: machineSurface(id) })));
    for (const machineId of ["desktop-2", "laptop", "other-box"]) {
      for (const person of [OWNER, OTHER, "", "OWNER@example.com"]) {
        assert.equal(granted(entry, { person, roles: ["member"], surface: machineSurface(machineId) }), oldRule(secret, machineId, person), `${name} ${machineId} ${person}`);
      }
    }
  }
});

test("a personal entry is read by its owner alone, whatever a grant says and whichever role anyone holds", () => {
  const entry = entryOf("mine", SecretSchema.parse({ file: "secrets/mine.secret", owner: OWNER, machines: ["laptop"], grants: [{ surface: "sandbox" }] }));
  assert.equal(granted(entry, { person: OWNER, surface: "sandbox" }), true);
  assert.equal(granted(entry, { person: OTHER, roles: ["admin"], surface: "sandbox" }), false, "a grant without a person still does not hand a personal key to somebody else");
  assert.equal(granted(entry, { person: OTHER, roles: ["admin"], surface: machineSurface("laptop") }), false);
  assert.equal(visible(entry, { email: OWNER, roles: ["member"] }), true);
  assert.equal(visible(entry, { email: OTHER, roles: ["admin"], admin: true }), false, "an administrator is not shown it");
});

test("a shared entry belongs to its roles: they see it and read it where a grant allows; an administrator sees it and reads it only if a role of theirs holds it", () => {
  const entry = entryOf("deploy", SecretSchema.parse({ file: "secrets/deploy.secret", class: "shared", roles: ["ops"], type: "ssh-key", grants: [{ role: "ops", surface: machineSurface("ci-1") }, { run: "run-7" }] }));
  assert.equal(entry.type, "ssh-key");
  assert.equal(entry.owner, null);
  assert.equal(granted(entry, { person: OWNER, roles: ["ops"], surface: machineSurface("ci-1") }), true);
  assert.equal(granted(entry, { person: OWNER, roles: ["ops"], surface: machineSurface("laptop") }), false, "every field a grant names must match");
  assert.equal(granted(entry, { person: OWNER, roles: ["ops"], run: "run-7" }), true, "a run grant");
  assert.equal(granted(entry, { person: OWNER, roles: ["ops"], run: "run-8" }), false);
  assert.equal(granted(entry, { person: OTHER, roles: ["member"], surface: machineSurface("ci-1") }), false, "not a person of its roles");
  assert.equal(granted(entry, { person: OTHER, roles: ["admin"], surface: machineSurface("ci-1") }), false, "an administrator does not read a key just by administering");
  assert.equal(visible(entry, { email: OTHER, roles: ["member"] }), false);
  assert.equal(visible(entry, { email: OTHER, roles: ["ops"] }), true);
  assert.equal(visible(entry, { email: OTHER, roles: ["admin"], admin: true }), true);
});

test("a legacy machine of a shared entry is a grant of the machine alone, and typedSecrets reads a whole section", () => {
  assert.deepEqual(legacyGrants({ class: "shared", roles: ["ops"], machines: ["ci-1"] }), [{ surface: "machine:ci-1" }]);
  assert.deepEqual([...typedSecrets({ b: { owner: OWNER, file: "x", machines: [] }, a: { owner: OWNER, file: "y", machines: [] } }).keys()], ["b", "a"]);
  assert.equal(typedSecrets(undefined).size, 0);
});

test("a grant names at least one of person, role, surface and run, and only those", () => {
  assert.ok(GrantSchema.safeParse({ surface: "machine:desktop-2" }).success);
  assert.ok(GrantSchema.safeParse({ person: OWNER, run: "run-1" }).success);
  for (const bad of [{}, { surface: "Machine:X" }, { person: "Not An Email" }, { person: "Owner@Example.com" }, { run: "bad run" }, { who: OWNER }]) assert.equal(GrantSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test("an entry that contradicts its class, type or grants is described, not loaded", () => {
  const ctx = { credentialRefs: new Set(["KNOWN"]), roleNames: new Set(["admin", "member", "ops"]) };
  const issues = (secret, name = "k") => entryProblems(name, SecretSchema.parse({ file: "secrets/k.secret", ...secret }), ctx).map((p) => p.message);
  assert.deepEqual(issues({ owner: OWNER }), []);
  assert.deepEqual(issues({ class: "shared", roles: ["ops"] }), []);
  assert.match(issues({})[0], /is personal, so it names its owner/);
  assert.match(issues({ owner: OWNER, roles: ["ops"] })[0], /roles belong to a shared secret/);
  assert.match(issues({ owner: OWNER, grants: [{ role: "ops" }] })[0], /grant to a role would hand it/);
  assert.match(issues({ owner: OWNER, grants: [{ person: OTHER }] })[0], /names its owner or nobody/);
  assert.match(issues({ class: "shared" })[0], /names the roles that hold it/);
  assert.match(issues({ class: "shared", roles: ["nobody"] })[0], /not a role of this tenant/);
  assert.match(issues({ owner: OWNER, kind: "env", type: "ssh-key" })[0], /kind env but its type is ssh-key/);
  assert.match(issues({ owner: OWNER, type: "ssh-key", path: "~/.ssh/id" })[0], /only an env value is written to a file/);
  assert.deepEqual(issues({ owner: OWNER, type: "env", path: "~/.env" }), []);
  assert.equal(SecretSchema.safeParse({ file: "x", owner: OWNER, type: "github-app" }).success, false, "a held type is never declared");
});

test("a token may be injected into a run's requests for named hosts: the hosts, the header and the prefix are described, not loaded, when they are wrong (LOR-1170)", () => {
  const base = { file: "secrets/x.secret", owner: "o@example.com" };
  const ok = SecretSchema.safeParse({ ...base, inject: { hosts: ["api.example.com", "alt.example.com:8443"], header: "Authorization", prefix: "Bearer " } });
  assert.equal(ok.success, true);
  assert.deepEqual(entryOf("k", ok.data).inject, { hosts: [{ host: "api.example.com", port: 443 }, { host: "alt.example.com", port: 8443 }], header: "Authorization", prefix: "Bearer " });
  assert.equal(entryOf("k", SecretSchema.parse(base)).inject, null);
  for (const hosts of [[], ["localhost"], ["10.0.0.1"], ["*.example.com"], ["Api.Example.com"], ["api.example.com:0"], ["api.example.com:70000"], ["api.example.com/path"], Array.from({ length: 9 }, (_, i) => `h${i}.example.com`)]) {
    assert.equal(SecretSchema.safeParse({ ...base, inject: { hosts, header: "Authorization" } }).success, false, JSON.stringify(hosts));
  }
  for (const header of ["Host", "content-length", "Transfer-Encoding", "Proxy-Authorization", "X Key", "", "X-Key\r\nX-Evil"]) {
    assert.equal(SecretSchema.safeParse({ ...base, inject: { hosts: ["api.example.com"], header } }).success, false, JSON.stringify(header));
  }
  assert.equal(SecretSchema.safeParse({ ...base, inject: { hosts: ["api.example.com"], header: "Authorization", prefix: "Bearer\n" } }).success, false);
  assert.equal(SecretSchema.safeParse({ ...base, inject: { hosts: ["api.example.com"], header: "Authorization", extra: 1 } }).success, false);
  // Only a one-line token goes in a header.
  const env = SecretSchema.parse({ ...base, type: "env", inject: { hosts: ["api.example.com"], header: "Authorization" } });
  assert.match(entryProblems("k", env, { credentialRefs: new Set(), roleNames: new Set() }).map((p) => p.message).join("\n"), /only a token/);
  const twice = SecretSchema.parse({ ...base, inject: { hosts: ["api.example.com", "api.example.com"], header: "Authorization" } });
  assert.match(entryProblems("k", twice, { credentialRefs: new Set(), roleNames: new Set() }).map((p) => p.message).join("\n"), /twice/);
});
