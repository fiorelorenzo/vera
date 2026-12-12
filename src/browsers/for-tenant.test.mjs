import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTenant } from "../tenant/tenant.mjs";
import { browserLifecycleFor, browserProfilesFor, containerBrowserFor, noBrowserProfiles } from "./for-tenant.mjs";
import { BROWSER_PROFILES_METHODS } from "./profiles.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "..", "tenant", "tenant.acme.fixture.yaml");

const BLOCK = `containerBrowser:
  secretFile: browser-master
  prefix: lor-test-
  voices:
    acme:
      port: 19711
`;

/** The acme fixture (no browser) loaded as it is, or with `features.browser` on and `block` appended; `id` replaces the tenant's. */
function load({ browser = false, block = "", id = "acme" } = {}) {
  let text = readFileSync(FIXTURE, "utf8").replace(/^id: acme$/m, `id: ${id}`);
  if (browser) text = text.replace(/^  browser: false$/m, "  browser: true");
  const dir = mkdtempSync(join(tmpdir(), "for-tenant-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), text + block, "utf8");
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("features.browser with its block loads, and the block's defaults are filled", () => {
  const tenant = load({ browser: true, block: BLOCK });
  assert.equal(tenant.containerBrowser.memory, "2g");
  assert.equal(tenant.containerBrowser.voices.acme.port, 19711);
});

test("features.browser without its block fails naming the block; a block with the feature off fails too", () => {
  assert.throws(() => load({ browser: true }), /features.browser requires a `containerBrowser` block/);
  assert.throws(() => load({ block: BLOCK }), /containerBrowser. block is set but features.browser is off/);
});

test("a tenant id docker names cannot be built from fails to load with a browser, and loads without one", () => {
  assert.throws(() => load({ browser: true, block: BLOCK, id: "Sen.Care" }), /"Sen.Care" must match/);
  assert.equal(load({ id: "Sen.Care" }).id, "Sen.Care");
});

test("a containerBrowser browser that is neither a voice nor a profile a mount drives fails to load, naming it", () => {
  assert.throws(() => load({ browser: true, block: BLOCK.replace("acme:", "ghost:") }), /names "ghost", which is neither a voice nor the profile a browser mount drives/);
});

test("browserProfilesFor: the container browsers' methods with a block, NotEnabled for every method without one", async () => {
  const withBrowser = browserProfilesFor(load({ browser: true, block: BLOCK }));
  for (const method of BROWSER_PROFILES_METHODS) assert.equal(typeof withBrowser[method], "function", method);
  // A handoff opens the screen of a browser that is up (LOR-764); starting one is the broker's, so a profile with no browser running has nothing to hand over.
  await assert.rejects(() => withBrowser.handoff({ profile: "acme", reason: "x" }), /is not running, so there is no screen to hand over/);
  const none = browserProfilesFor(load());
  assert.equal(none, noBrowserProfiles);
  for (const method of BROWSER_PROFILES_METHODS) {
    const answer = await none[method]({ name: "x" });
    assert.equal(answer.enabled, false, method);
    assert.equal(typeof answer.reason, "string");
  }
});

test("browserLifecycleFor hands the broker the container browsers' stop and isPinned, and refuses a tenant with no browser", async () => {
  const lifecycle = browserLifecycleFor(load({ browser: true, block: BLOCK }));
  assert.equal(typeof lifecycle.browserProfiles.up, "function");
  assert.equal(typeof lifecycle.stop, "function");
  assert.deepEqual(await lifecycle.isPinned({ name: "acme" }), { pinned: false });
  assert.throws(() => browserLifecycleFor(load()), /has no containerBrowser block/);
});

test("the container browsers read the master secret lazily: loading never touches the credential root, and one is built once per tenant", () => {
  const tenant = load({ browser: true, block: BLOCK });
  assert.doesNotThrow(() => containerBrowserFor(tenant));
  assert.equal(containerBrowserFor(tenant), containerBrowserFor(tenant), "built once per tenant");
  assert.notEqual(containerBrowserFor(tenant), containerBrowserFor(tenant, { viaBroker: true }));
});
