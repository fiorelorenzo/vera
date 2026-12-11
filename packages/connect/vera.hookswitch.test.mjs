// The product's hooks, switched per machine in Vera (LOR-944): the client asks the head for this machine's switches on every sync and reconciles the hooks
// with them. A hook that is off has its unchanged copy removed; a copy the person edited stays and is reported `edited`; when the head cannot answer,
// nothing changes. Everything runs against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { connect, disconnect, sync } from "./vera.mjs";

function ownersFiles(home) {
  put(home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
}

async function withMachine(fn) {
  const t = tempHome();
  const relay = await fakeRelay();
  ownersFiles(t.home);
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const before = snapshot(t.home);
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    await fn({ t, relay, ctx, before });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

const text = (home, rel) => readFileSync(join(home, rel), "utf8");
const lastStatus = (relay) => relay.statuses().filter((s) => s?.hooks).at(-1);
const stateOf = (status, agent, hook) => status.hooks.find((h) => h.agent === agent && h.hook === hook)?.state;

const OMP = (name) => `.omp/agent/hooks/post/${name}`;

test("a hook switched off has its unchanged file removed at the next sync", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    const home = t.home;
    assert.ok(existsSync(join(home, OMP("gmail-format-guard.ts"))));

    relay.state.hooks = { "gmail-format-guard": false };
    await sync(ctx, {});

    assert.ok(!existsSync(join(home, OMP("gmail-format-guard.ts"))), "the file is gone");
    assert.ok(existsSync(join(home, OMP("reflect-gate.ts"))) && existsSync(join(home, OMP("ui-render-reminder.ts"))), "the other hooks stay");

    const status = lastStatus(relay);
    assert.equal(stateOf(status, "omp", "gmail-format-guard"), "off");
    assert.equal(stateOf(status, "omp", "ui-render-reminder"), "installed");
    assert.equal(status.hooks.length, 3);

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  });
});

test("an edited hook switched off keeps its file, reported edited", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    const home = t.home;
    const mine = join(home, OMP("ui-render-reminder.ts"));
    writeFileSync(mine, "// my change\n");

    relay.state.hooks = { "ui-render-reminder": false };
    await sync(ctx, {});

    assert.equal(readFileSync(mine, "utf8"), "// my change\n", "the person's file is never deleted");
    assert.equal(stateOf(lastStatus(relay), "omp", "ui-render-reminder"), "edited");
    assert.ok(ctx.lines.some((line) => /ui-render-reminder\.ts was changed by hand and omp loads every file in that folder/.test(line)));

    // The edit still stays theirs when it is switched back on: never rewritten.
    relay.state.hooks = {};
    await sync(ctx, {});
    assert.equal(readFileSync(mine, "utf8"), "// my change\n");
    assert.equal(stateOf(lastStatus(relay), "omp", "ui-render-reminder"), "edited");

    await disconnect(ctx, {});
    assert.equal(readFileSync(mine, "utf8"), "// my change\n");
  });
});

test("when /settings fails the hooks are left as they are and the sync succeeds", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    const home = t.home;
    relay.state.hooks = { "gmail-format-guard": false };
    await sync(ctx, {});
    assert.ok(!existsSync(join(home, OMP("gmail-format-guard.ts"))));

    // Now the head fails (5xx, then an answer that is not the shape): the hook that was switched off stays off, and the one that was on stays on, with no change.
    for (const answer of [{ status: 503, body: { code: "DOWN" } }, { status: 200, body: { hooks: "all" } }, { status: 404, body: { code: "NOT_FOUND" } }]) {
      relay.state.settingsAnswer = answer;
      relay.state.hooks = {};
      const settled = snapshot(home);
      delete settled[".local/share/vera/state.json"];
      const before = ctx.lines.length;
      await sync(ctx, {});
      const after = snapshot(home);
      delete after[".local/share/vera/state.json"];
      assert.deepEqual(after, settled);
      assert.ok(ctx.lines.slice(before).some((line) => /Hooks were left as they are/.test(line)));
    }
    assert.equal(JSON.parse(text(home, ".local/share/vera/state.json")).machineSettings.hooks["gmail-format-guard"], false, "the previous settings are kept");

    // Offline, too: the sync still finishes.
    relay.state.settingsAnswer = null;
    const lines = ctx.lines.length;
    const { fetch } = ctx;
    ctx.fetch = (url, init) => (String(url).endsWith("/settings") ? Promise.reject(new Error("offline")) : fetch(url, init));
    await sync(ctx, {});
    ctx.fetch = fetch;
    assert.ok(ctx.lines.slice(lines).some((line) => /Hooks were left as they are/.test(line)));
    assert.ok(relay.statuses().length > 0);
  });
});

test("switching it on again writes it back", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    const home = t.home;
    // The manifest keeps the order the files were made in, so it is not compared; what `disconnect` leaves is, below.
    const settled = () => {
      const snap = snapshot(home);
      delete snap[".local/share/vera/state.json"];
      delete snap[".local/share/vera/manifest.json"];
      return snap;
    };
    const written = settled();

    relay.state.hooks = { "gmail-format-guard": false, "reflect-gate": false };
    await sync(ctx, {});
    assert.ok(!existsSync(join(home, OMP("reflect-gate.ts"))) && !existsSync(join(home, OMP("gmail-format-guard.ts"))));

    relay.state.hooks = {};
    await sync(ctx, {});
    assert.deepEqual(settled(), written, "every file is back as it was after the connection");
    assert.equal(stateOf(lastStatus(relay), "omp", "gmail-format-guard"), "installed");

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  });
});

test("a reinstall honours the switches the head last gave", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    const home = t.home;
    relay.state.hooks = { "reflect-gate": false };
    await sync(ctx, {});
    const { install, detectAgents } = await import("./vera.mjs");
    const config = JSON.parse(text(home, ".config/vera/machine.json"));
    install(ctx, { origin: config.origin, key: config.key, receives: config.receives, agents: detectAgents(ctx) });
    assert.ok(!existsSync(join(home, OMP("reflect-gate.ts"))), "install does not bring back a hook that is off");
    assert.ok(existsSync(join(home, OMP("ui-render-reminder.ts"))));
    assert.equal(relay.settingsRequests().length > 0, true);
  });
});
