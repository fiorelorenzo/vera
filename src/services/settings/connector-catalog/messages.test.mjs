import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CATALOG_LEVELS } from "./levels.mjs";
import { ENTRIES } from "./entries.mjs";
import { CATALOG_DIRECTORIES, CATALOG_MESSAGES, SENDS_WITHOUT_MESSAGE } from "./messages.mjs";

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

/** What the running connectors take, argument by argument. */
const SCHEMAS = JSON.parse(readFileSync(new URL("./message-schemas.fixture.json", import.meta.url), "utf8"));

// A card draws what the description names: an argument nobody named would leave unseen.
test("every argument of a described tool is named by a field, and every field names one of its arguments", () => {
  for (const [id, tools] of Object.entries(CATALOG_MESSAGES)) {
    for (const [tool, { fields }] of Object.entries(tools)) {
      const taken = SCHEMAS[id]?.[tool];
      assert.ok(taken, `${id}: ${tool} has no recorded schema`);
      const named = new Set(Object.values(fields).flat());
      assert.deepEqual(taken.filter((argument) => !named.has(argument)), [], `${id}: ${tool} has arguments no field names`);
      assert.deepEqual([...named].filter((argument) => !taken.includes(argument)), [], `${id}: ${tool} names arguments it does not take`);
    }
  }
});

test("every detail a card shows has its words in en and it", () => {
  for (const [id, tools] of Object.entries(CATALOG_MESSAGES)) {
    for (const [tool, { fields, labels }] of Object.entries(tools)) {
      for (const argument of fields.details ?? []) {
        assert.ok(labels?.[argument]?.en && labels[argument].it, `${id}: ${tool} has no words for ${argument}`);
      }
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

test("a card's names are read with the connector's own read tools", () => {
  for (const [id, directory] of Object.entries(CATALOG_DIRECTORIES)) {
    const { readTools } = ENTRIES.find((entry) => entry.id === id);
    for (const { tool } of [...(directory.people ?? []), directory.accounts, directory.numbers].filter(Boolean)) {
      assert.ok(readTools.includes(tool), `${id}: ${tool} is not a read`);
    }
  }
});
