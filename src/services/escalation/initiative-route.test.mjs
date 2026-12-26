// A matter that cannot wait (LOR-1820): what its notification says, what it opens, and that a hidden one tells nothing of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitiativeRoute } from "./initiative-route.mjs";

const KEY = "a".repeat(64);
const matter = { key: KEY, voice: "chat", deadline: "2026-12-26T23:59:00Z", timeZone: "Europe/Rome", language: "it" };

async function send(payload) {
  const pushed = [];
  const route = createInitiativeRoute({ push: async (message, to) => pushed.push({ ...message, to }), locale: () => "en" });
  return { answer: await route.urgent(payload, { userId: "alice" }), pushed };
}

test("its title and when it is due, in the person's zone, opening it on the new chat of its voice", async () => {
  const { pushed } = await send({ ...matter, title: "Convert on the exchange" });
  assert.deepEqual(pushed, [{ from: "Convert on the exchange", text: "Scade il 27 dicembre alle 00:59.", path: `/c/new?spec=chat&matter=${KEY}`, tag: `matter-${KEY}`, to: { userId: "alice" } }]);
});

test("a hidden one says only that there is something, whatever it is handed", async () => {
  const { pushed } = await send({ ...matter, language: "en", hidden: true, title: "Convert on the exchange" });
  assert.equal(pushed[0].from, "A deadline is near");
  assert.equal(pushed[0].text, "Something is due within a day.");
});

test("a request with no key, deadline or words pushes nothing", async () => {
  for (const payload of [{ ...matter, title: "x", key: "nope" }, { ...matter, title: "x", deadline: "soon" }, { ...matter }]) {
    const { answer, pushed } = await send(payload);
    assert.equal(answer.ok, false);
    assert.equal(pushed.length, 0);
  }
});
