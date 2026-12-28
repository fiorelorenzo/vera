// The notification of an ended sign-in: told once, silent until it has worked again, and taken down when it does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnectionRoute } from "./connection-route.mjs";

test("a service that refuses is told to its person once, across restarts, and again only after it has worked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "connection-route-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pushes = [];
  const closes = [];
  const make = () =>
    createConnectionRoute({ push: async (message, to) => pushes.push([message, to.userId]), close: async (tags, to) => closes.push([tags, to.userId]), locale: () => "it", statePath: join(dir, "sign-ins.json") });
  const ada = { userId: "u-ada" };
  const report = (state, caller = ada) => ({ server: "gws-work", name: "Google Work", state });

  const route = make();
  await route.signIn(report("restored"), ada);
  await route.signIn(report("ended"), ada);
  await route.signIn(report("ended"), ada);
  await make().signIn(report("ended"), ada);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pushes, [[{ from: "Google Work scollegato", text: "Serve un nuovo accesso.", path: "/settings?area=my-connections&tab=connectors&connection=gws-work", tag: "connection-gws-work" }, "u-ada"]]);
  assert.deepEqual(closes, []);

  await route.signIn(report("restored"), ada);
  await route.signIn(report("ended"), ada);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([pushes.length, closes], [2, [[["connection-gws-work"], "u-ada"]]]);

  assert.equal((await route.signIn({ server: "a/b", state: "ended" }, ada)).ok, false);
  assert.equal((await route.signIn(report("ended"), { userId: null })).ok, false);
});

test("a notice about an app outside Vera opens who can get in, in the person's language, and anything else is refused", async () => {
  const pushes = [];
  const route = createConnectionRoute({ push: async (message, to) => pushes.push([message, to.userId]), close: async () => {}, locale: () => "it", statePath: join(tmpdir(), "unused.json") });
  const ada = { userId: "u-ada" };
  assert.equal((await route.outside({ kind: "trying", name: "Claude Code", id: "grant_1", language: "en" }, ada)).ok, true);
  assert.deepEqual(pushes, [[{ from: "Claude Code still tries", text: "You closed it, and it keeps asking to get in.", path: "/settings?area=who-is-in", tag: "outside-trying-grant_1" }, "u-ada"]]);
  assert.equal((await route.outside({ kind: "machine", name: "Work laptop", id: "work-laptop", language: "en" }, ada)).ok, true);
  assert.equal(pushes[1][0].path, "/settings?area=my-connections&tab=machines");
  for (const payload of [{ kind: "other", name: "A", id: "1" }, { kind: "trying", name: " ", id: "1" }, { kind: "trying", name: "A" }]) assert.equal((await route.outside(payload, ada)).ok, false);
  assert.equal((await route.outside({ kind: "trying", name: "A", id: "1" }, {})).ok, false);
});
