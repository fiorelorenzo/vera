import { test } from "node:test";
import assert from "node:assert/strict";
import { mountOfProfile, profileOfMount } from "./profile-mount.mjs";

test("a browser mount with no identity drives the profile its name says: browser is main, browser-x is x", () => {
  assert.equal(profileOfMount({ name: "browser" }), "main");
  assert.equal(profileOfMount({ name: "browser-studio" }), "studio");
  const tenant = { servers: [{ name: "dispatch" }, { name: "browser" }, { name: "browser-studio" }] };
  assert.equal(mountOfProfile(tenant, "main"), "browser");
  assert.equal(mountOfProfile(tenant, "studio"), "browser-studio");
  assert.equal(mountOfProfile(tenant, "nope"), null);
});

test("a mount's own identity names its profile: the real fiorelorenzo pairings", () => {
  const tenant = { servers: [{ name: "dispatch" }, { name: "browser", identity: "personal" }, { name: "browser-ciao-harbor", identity: "harbor" }] };
  assert.equal(profileOfMount(tenant.servers[1]), "personal");
  assert.equal(mountOfProfile(tenant, "personal"), "browser");
  assert.equal(mountOfProfile(tenant, "harbor"), "browser-ciao-harbor");
  assert.equal(mountOfProfile(tenant, "main"), null, "the name rule does not apply to a mount that has an identity");
  assert.equal(mountOfProfile(tenant, "ciao-harbor"), null);
});
