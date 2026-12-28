import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OWN_VENDORS, VENDOR_PREFIX } from "./own-vendors.mjs";

test("the head and the Settings service list the same vendors and models, none with an address or a credential of the installation", () => {
  const head = readFileSync(new URL("../../apps/librechat/packages/api/src/utils/ownVendors.ts", import.meta.url), "utf8");
  const listed = [...head.matchAll(/providerId: '([^']+)',[\s\S]*?models: \[([^\]]*)\]/g)].map(([, id, models]) => [id, [...models.matchAll(/'([^']+)'/g)].map((m) => m[1])]);
  assert.deepEqual(listed, OWN_VENDORS.map((vendor) => [vendor.id, vendor.models.map((model) => model.id)]));
  for (const vendor of OWN_VENDORS) assert.ok(vendor.id.startsWith(VENDOR_PREFIX) && !("baseURL" in vendor) && !("credential" in vendor), vendor.id);
});
