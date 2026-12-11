// The profiles a person may use: the tenant's mounts plus the ones the Settings area made (`profile-access.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allProfiles, findProfile, mayUseProfile, mayUseProfileNamed, profileRecordsFile, readProfileRecords } from "./profile-access.mjs";

const mount = (name, port) => ({ name, port, pictures: true, label: { it: name, en: name } });
const entry = (name, port) => ({ name, cdpUrl: `http://127.0.0.1:${port}`, up: false });

test("a profile made in Settings is listed beside the mounts, by the name that was typed", () => {
  const list = allProfiles({
    mounts: [mount("browser-harbor", 9395)],
    registry: [entry("harbor", 9395), entry("e2e-scratch", 9397), entry("scratch", 9393)],
    records: { "e2e-scratch": { createdBy: "owner@example.com", owner: "owner@example.com" } },
  });
  assert.deepEqual(list.map((p) => p.name), ["browser-harbor", "e2e-scratch"]);
  const made = list[1];
  assert.deepEqual(made.label, { it: "e2e-scratch", en: "e2e-scratch" });
  assert.equal(made.port, 9397);
  assert.equal(made.handoffName, "e2e-scratch");
  assert.equal(list[0].handoffName, "harbor", "a mount is taken over under the registry's own name for its port");
  assert.equal(findProfile(list, "harbor")?.name, "browser-harbor", "?browser=<host name> resolves to the mount");
  assert.equal(findProfile(list, "e2e-scratch")?.name, "e2e-scratch");
  assert.equal(findProfile(list, "scratch"), null, "a profile of the machine that is neither mounted nor made here is nobody's");
});

test("a made profile that the registry no longer has, or that shares a mount's port or name, is not listed twice", () => {
  const list = allProfiles({
    mounts: [mount("browser", 9391)],
    registry: [entry("personal", 9391), entry("browser", 9399)],
    records: { personal: { createdBy: "a@b.it" }, gone: { createdBy: "a@b.it" }, browser: { createdBy: "a@b.it" } },
  });
  assert.deepEqual(list.map((p) => p.name), ["browser"]);
});

test("with machineProfiles every other profile of the registry is listed once, under its own name, and is the installation owner's", () => {
  const list = allProfiles({
    mounts: [mount("browser-harbor", 9395)],
    registry: [entry("harbor", 9395), entry("scratch", 9393), entry("e2e-scratch", 9397), entry("twin", 9393)],
    records: { "e2e-scratch": { createdBy: "a@x.it", owner: "a@x.it" } },
    machine: true,
  });
  assert.deepEqual(list.map((p) => p.name), ["browser-harbor", "scratch", "e2e-scratch"], "a second name on a taken port is not listed twice");
  const scratch = findProfile(list, "scratch");
  assert.deepEqual([scratch.handoffName, scratch.owner, scratch.mount], ["scratch", null, null]);
  assert.equal(list[2].owner, "a@x.it", "a made profile keeps its owner");
  const multi = { ...MULTI, browserPanel: { machineProfiles: true } };
  assert.equal(mayUseProfile(multi, OWNER, scratch), true);
  assert.equal(mayUseProfile(multi, A, scratch), false);
  assert.equal(mayUseProfileNamed(multi, OWNER, "scratch", {}), true);
  assert.equal(mayUseProfileNamed(multi, A, "scratch", {}), false);
  assert.equal(mayUseProfileNamed(MULTI, OWNER, "scratch", {}), false, "without the setting a machine profile is nobody's, the owner's included");
});

const MULTI = { access: { owner: "owner@example.com" }, roles: [{ name: "users", members: ["a@x.it", "b@x.it"], grants: ["browser.use"], connectors: ["browser-a"] }], servers: [{ name: "browser-a", owner: "a@x.it" }] };
const A = { email: "a@x.it", isOwner: false };
const B = { email: "b@x.it", isOwner: false };
const OWNER = { email: "owner@example.com", isOwner: true };

test("with several users a made profile is its owner's alone, and the installation's owner does not get it", () => {
  const list = allProfiles({ mounts: [], registry: [entry("a-work", 9397), entry("shared", 9398)], records: { "a-work": { createdBy: "a@x.it", owner: "a@x.it" }, shared: { createdBy: "owner@example.com" } } });
  const aWork = list.find((p) => p.name === "a-work");
  const shared = list.find((p) => p.name === "shared");
  assert.equal(mayUseProfile(MULTI, A, aWork), true);
  assert.equal(mayUseProfile(MULTI, B, aWork), false);
  assert.equal(mayUseProfile(MULTI, OWNER, aWork), false);
  assert.equal(mayUseProfile(MULTI, OWNER, shared), true, "a record with no owner is the installation owner's");
  assert.equal(mayUseProfile(MULTI, A, shared), false);
});

test("a handoff asks the same question by the host's own name, from the records alone", () => {
  const records = { "a-work": { createdBy: "a@x.it", owner: "a@x.it" } };
  assert.equal(mayUseProfileNamed(MULTI, A, "a-work", records), true);
  assert.equal(mayUseProfileNamed(MULTI, B, "a-work", records), false);
  assert.equal(mayUseProfileNamed(MULTI, A, "unknown", records), false);
  assert.equal(mayUseProfileNamed(MULTI, A, "a", records), true, "the mount browser-a drives the profile a, which a@x.it owns");
  assert.equal(mayUseProfileNamed(MULTI, B, "a", records), false);
});

test("the records are read from the Settings state directory, and a missing or broken file is no records", () => {
  const dir = mkdtempSync(join(tmpdir(), "profile-access-"));
  try {
    assert.equal(profileRecordsFile("t", { ASSISTANT_STATE_DIR: dir }), join(dir, "settings", "browser-profiles.json"));
    // A compose service sees the Settings directory where it is mounted for it, not where the Settings service keeps it.
    assert.equal(profileRecordsFile("t", { ASSISTANT_STATE_DIR: dir, BROWSER_PROFILE_RECORDS_FILE: "/run/assistant/settings/browser-profiles.json" }), "/run/assistant/settings/browser-profiles.json");
    const file = join(dir, "settings", "browser-profiles.json");
    assert.deepEqual(readProfileRecords(file), {});
    mkdirSync(join(dir, "settings"));
    writeFileSync(file, "not json");
    assert.deepEqual(readProfileRecords(file), {});
    writeFileSync(file, JSON.stringify({ x: { createdBy: "a@b.it" } }));
    assert.deepEqual(readProfileRecords(file), { x: { createdBy: "a@b.it" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mount is reached by its identity, the profile name the panel and a handoff use (LOR-749)", () => {
  const tenant = {
    access: { multiUser: true, owner: "owner@example.com" },
    roles: [],
    servers: [{ name: "browser", identity: "personal", owner: "owner@example.com" }, { name: "browser-ciao-harbor", identity: "harbor", owner: "a@x.it" }],
    browserPanel: {},
  };
  const records = { scratch: { createdBy: "a@x.it", owner: "a@x.it" } };
  assert.equal(mayUseProfileNamed(tenant, OWNER, "personal", records), true);
  assert.equal(mayUseProfileNamed(tenant, A, "personal", records), false);
  assert.equal(mayUseProfileNamed(tenant, A, "harbor", records), true);
  assert.equal(mayUseProfileNamed(tenant, B, "harbor", records), false);
  assert.equal(mayUseProfileNamed(tenant, OWNER, "main", records), false, "the name rule gives way to the identity");
  assert.equal(mayUseProfileNamed(tenant, A, "scratch", records), true, "a Settings-made profile is its owner's");
  assert.equal(mayUseProfileNamed(tenant, B, "scratch", records), false, "and refused for another person");
});

test("a name given in Settings overrides the label of a mounted and of a made profile, in both languages", () => {
  const list = allProfiles({
    mounts: [{ name: "browser-harbor", port: 9395, pictures: true, label: { it: "Chrome Harbor", en: "Harbor Chrome" } }, mount("browser-x", 9396)],
    registry: [entry("harbor", 9395), entry("made", 9397), entry("x", 9396)],
    records: { harbor: { label: "Work" }, made: { createdBy: "a@x.it", owner: "a@x.it", label: "Mine" }, x: { label: "  " } },
  });
  assert.deepEqual(list[0].label, { it: "Work", en: "Work" });
  assert.deepEqual(list[1].label, { it: "browser-x", en: "browser-x" }, "a blank name is no name");
  assert.deepEqual(list[2].label, { it: "Mine", en: "Mine" });
});
