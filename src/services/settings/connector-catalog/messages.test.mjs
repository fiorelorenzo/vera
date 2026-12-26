import assert from "node:assert/strict";
import { test } from "node:test";

import { CATALOG_LEVELS } from "./levels.mjs";
import { CATALOG_MESSAGES, SENDS_WITHOUT_MESSAGE } from "./messages.mjs";

// A tool that sends and is not described would fall to an ordinary question, with no card of what leaves.
test("every tool a catalog connector sends with is described as a message or named as none", () => {
  for (const [id, levels] of Object.entries(CATALOG_LEVELS)) {
    const described = CATALOG_MESSAGES[id] ?? {};
    const others = SENDS_WITHOUT_MESSAGE[id] ?? [];
    for (const tool of levels.send ?? []) {
      assert.ok(Object.hasOwn(described, tool) !== others.includes(tool), `${id}: ${tool} sends, so it takes one entry in messages.mjs`);
    }
  }
});

test("every description names a recipient, and nothing is both a message and none", () => {
  for (const [id, tools] of Object.entries(CATALOG_MESSAGES)) {
    for (const [tool, { channel, label, fields }] of Object.entries(tools)) {
      assert.ok(channel && label && fields.to.length > 0, `${id}: ${tool}`);
      assert.ok(!(SENDS_WITHOUT_MESSAGE[id] ?? []).includes(tool), `${id}: ${tool}`);
    }
  }
});
