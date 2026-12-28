// The committed answer sheets (`access-sheet.mjs`): every tenant of `access-sheet.fixture.mjs` is answered byte for byte what its sheet says. A change that means to
// move an answer writes the sheets again, and the difference, one line a person, is what the change is reviewed on. The test sandbox lets no `UPDATE_SHEETS`
// through, so writing runs without its preload: `UPDATE_SHEETS=1 node --test src/tenant/access-sheet.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessSheet, renderSheet } from "./access-sheet.mjs";
import { FIXTURE_FILES, GENERATED } from "./access-sheet.fixture.mjs";
import { parseTenantText } from "./tenant.mjs";

const SHEETS = join(dirname(fileURLToPath(import.meta.url)), "access-sheets");

const tenants = {
  ...Object.fromEntries(Object.entries(FIXTURE_FILES).map(([name, file]) => [name, () => parseTenantText(readFileSync(file, "utf8"), file)])),
  ...GENERATED,
};

for (const [name, tenantOf] of Object.entries(tenants)) {
  test(`${name} is answered what its sheet says`, async () => {
    const answered = renderSheet(await accessSheet(tenantOf()));
    const file = join(SHEETS, `${name}.json`);
    if (process.env.UPDATE_SHEETS) {
      mkdirSync(SHEETS, { recursive: true });
      writeFileSync(file, answered);
    }
    assert.equal(answered, readFileSync(file, "utf8"));
  });
}
