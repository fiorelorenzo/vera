// What a machine receives, changed in Vera after the connection: the next sync takes it, writes what was switched on and takes out what was
// switched off of the connectors, without pairing again. Everything runs against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, tempHome } from "./testkit.mjs";
import { connect, sync } from "./vera.mjs";

test("a service switched off and on again is followed at the next sync, with the same key", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  put(t.home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const read = (rel) => readFileSync(join(t.home, rel), "utf8");
  const machine = () => JSON.parse(read(".config/vera/machine.json"));
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const { key } = machine();

    relay.state.receives = { memory: false, skills: true, rules: true, connectors: false };
    await sync(ctx, {});
    assert.equal(machine().receives.memory, false);

    relay.state.receives = { memory: true, skills: true, rules: true, connectors: true };
    relay.state.connectors = [{ name: "calendar", voices: [{ id: "chat", label: "Vera" }] }];
    await sync(ctx, {});
    assert.deepEqual(machine().receives, relay.state.receives);
    assert.equal(machine().key, key);
    assert.match(read(".omp/agent/config.yml"), /backend: hindsight/);
    assert.match(read(".omp/agent/mcp.json"), /connectors\/calendar\/mcp/);

    relay.state.receives = { ...relay.state.receives, connectors: false };
    await sync(ctx, {});
    assert.doesNotMatch(read(".omp/agent/mcp.json"), /connectors\/calendar\/mcp/);
  } finally {
    await relay.close();
    t.cleanup();
  }
});
