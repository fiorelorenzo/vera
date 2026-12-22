// A rotated key: the old one is refused at once, and the next sync collects the new one with the token the machine registered, without
// pairing again. Against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { KEY, TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { connect, disconnect, sync } from "./vera.mjs";

test("a rotated key is collected at the next sync, replaced wherever it was written, and disconnect still restores everything", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  put(t.home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const before = snapshot(t.home);
  const read = (rel) => readFileSync(join(t.home, rel), "utf8");
  const machine = () => JSON.parse(read(".config/vera/machine.json"));
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    assert.equal(relay.state.rotationToken, machine().rotationToken, "given at pairing");

    const next = `vm_${"e".repeat(64)}`;
    relay.state.keys = new Set([next]);
    relay.state.rotatedKey = next;
    await sync(ctx, {});
    assert.equal(machine().key, next);
    assert.match(read(".omp/agent/config.yml"), new RegExp(next));
    assert.doesNotMatch(read(".omp/agent/config.yml"), new RegExp(KEY));

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(t.home), before);
  } finally {
    await relay.close();
    t.cleanup();
  }
});

test("a key rotated in the middle of a sync is collected, not taken for a removal", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  put(t.home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const machine = () => JSON.parse(readFileSync(join(t.home, ".config/vera/machine.json"), "utf8"));
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const next = `vm_${"e".repeat(64)}`;
    relay.state.keys = new Set([next]);
    relay.state.rotatedKey = next;
    // The settings cannot be read, so the refusal is first seen on a later call.
    relay.state.settingsAnswer = { status: 500, body: {} };
    const real = ctx.fetch;
    ctx.fetch = (url, init) => (String(url).endsWith("/settings") ? Promise.reject(new Error("timed out")) : real(url, init));
    await sync(ctx, {});
    assert.equal(machine().key, next);
  } finally {
    await relay.close();
    t.cleanup();
  }
});

test("a removed machine, with nothing to collect, is still cleaned up", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  put(t.home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    relay.state.revoked = true;
    await sync(ctx, {});
    assert.equal(existsSync(join(t.home, ".config/vera/machine.json")), false);
  } finally {
    await relay.close();
    t.cleanup();
  }
});
