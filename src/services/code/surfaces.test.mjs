// The fixtures beside the card language's own are what these surfaces draw: the head's validator reads them in its suite (`a2ui.spec.ts`), and
// this test holds the service to them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { planSurface, runSurface, statusSurface, ticketSurface } from "./surfaces.mjs";

const fixture = new URL("../../../apps/librechat/packages/data-provider/src/a2ui/fixtures/valid/", import.meta.url);
const strings = chatStrings("en").code.surface;
const cards = [
  { card: "APP-2", title: "Pick the accent colour", project: "app", state: "waiting-for-you", runner: "u1/laptop", runAsks: "Which colour?" },
  { card: "APP-3", title: "Export drops the last row", project: "app", state: "delivering", delivery: "merge", pullRequest: "https://github.com/example/app/pull/3" },
  { card: "APP-1", title: "Settings scroll sideways on a phone", project: "app", state: "running", runner: "u1/laptop" },
];
const told = {
  counts: { "waiting-for-you": 1, running: 1, delivering: 1 },
  cards,
  runners: [{ runner: "u1/laptop", online: true, running: 2 }, { runner: "u1/desktop", online: false, running: 0 }],
  problems: [strings.trackerDown("lin", "auth")],
};

for (const [name, fallback, surface] of [
  ["code-status", "Three delegated cards: one waits for you.", statusSurface(told, strings)],
  ["code-run", "APP-3 is being delivered.", runSurface(cards[1], strings)],
  ["code-ticket", "APP-1, in progress.", ticketSurface({ id: "APP-1", title: "Export drops the last row", state: "In Progress", description: "The last row is missing.", url: "https://linear.app/x/issue/APP-1" }, strings)],
  ["code-plan", "A plan of two cards.", planSurface({ title: "Export to CSV", cards: [{ title: "Write the exporter" }, { title: "Add the button" }] }, strings)],
]) {
  test(`the ${name} surface is the one of its fixture`, () => {
    const file = new URL(`${name}.json`, fixture);
    const made = { fallback, ...surface };
    if (process.env.VERA_TEST_WRITE_FIXTURES) writeFileSync(file, `${JSON.stringify(made, null, 2)}\n`);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), made);
  });
}

test("a board with no card says so, and a run's words stay words", () => {
  const empty = statusSurface({ counts: {}, cards: [], runners: [] }, strings);
  const { components } = empty.messages[1].updateComponents;
  assert.deepEqual(components.map((part) => part.component), ["Column", "Text"]);
  const odd = ticketSurface({ id: "APP-9", title: "t", state: "s", description: "", url: "javascript:alert(1)" }, strings);
  assert.ok(!JSON.stringify(odd).includes("javascript:"));
});
