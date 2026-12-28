// A matter that cannot wait (LOR-1820): what its notification says, what it opens, and that a hidden one tells nothing of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitiativeRoute } from "./initiative-route.mjs";

const KEY = "a".repeat(64);
const matter = { key: KEY, voice: "chat", deadline: "2026-12-26T23:59:00Z", timeZone: "Europe/Rome", language: "it" };

async function send(payload) {
  const pushed = [];
  const route = createInitiativeRoute({ push: async (message, to) => (pushed.push({ ...message, to }), { sent: to.userId === "alice" ? 1 : 0 }), looking: () => false, locale: () => "en" });
  return { answer: await route.urgent(payload, { userId: "alice" }), pushed };
}

test("its title and when it is due, in the person's zone, opening it on the new chat of its voice", async () => {
  const { pushed } = await send({ ...matter, title: "Convert on the exchange" });
  assert.deepEqual(pushed, [{ from: "Convert on the exchange", text: "Scade il 27 dicembre alle 00:59.", path: `/c/new?spec=chat&matter=${KEY}`, tag: `matter-${KEY}`, to: { userId: "alice" } }]);
});

test("what was found follows when it is due, within what a lock screen holds", async () => {
  const { pushed } = await send({ ...matter, title: "Convert on the exchange", detail: "The rate holds until midnight" });
  assert.equal(pushed[0].text, "Scade il 27 dicembre alle 00:59. The rate holds until midnight.");
  const long = await send({ ...matter, title: "Convert on the exchange", detail: "word ".repeat(60) });
  assert.ok(long.pushed[0].text.length <= 90);
  assert.match(long.pushed[0].text, /^Scade il 27 dicembre alle 00:59\. Word/);
});

test("a hidden one says when it is due, whose it is and where it comes from, and none of its words", async () => {
  const words = { title: "Convert on the exchange", detail: "The rate holds until midnight" };
  const { pushed } = await send({ ...matter, ...words, hidden: true, label: "Acme", source: "mail" });
  assert.equal(pushed[0].from, "Acme: scadenza vicina");
  assert.equal(pushed[0].text, "Scade il 27 dicembre alle 00:59, da una mail.");
  const bare = await send({ ...matter, ...words, language: "en", hidden: true, source: "constructor" });
  assert.equal(bare.pushed[0].from, "A deadline is near");
  assert.equal(bare.pushed[0].text, "Due December 27 at 00:59.");
});

test("a request with no key, deadline or words pushes nothing", async () => {
  for (const payload of [{ ...matter, title: "x", key: "nope" }, { ...matter, title: "x", deadline: "soon" }, { ...matter }]) {
    const { answer, pushed } = await send(payload);
    assert.equal(answer.ok, false);
    assert.equal(pushed.length, 0);
  }
});

test("ok only when a device took it, and nothing is sent to who is in Vera now", async () => {
  const sent = [];
  const route = (looking, took) => createInitiativeRoute({ push: async (message) => (sent.push(message), { sent: took }), looking: () => looking, locale: () => "en" });
  assert.deepEqual(await route(false, 0).urgent({ ...matter, title: "x" }, { userId: "alice" }), { ok: false, reason: "no device took it" });
  assert.deepEqual(await route(true, 1).urgent({ ...matter, title: "x" }, { userId: "alice" }), { ok: false, waiting: true, reason: "they are in Vera" });
  assert.equal(sent.length, 1);
});
