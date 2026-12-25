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
