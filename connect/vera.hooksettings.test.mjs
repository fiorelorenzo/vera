// The hooks' settings, kept in Vera instead of on each machine (LOR-945): the client writes `~/.config/vera/hooks.json` (what the hooks read) from the person's
// settings at every sync, offers an existing file once when Vera has none (the first offer wins), and overwrites a differing file afterwards, saying what changed.
// Everything runs against a temporary HOME and a fake head; the real `~/.config/vera/hooks.json` is never read or written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { connect, disconnect, sync } from "./vera.mjs";

const FILE = ".config/vera/hooks.json";
const settings = (...names) => ({ gmail: { typedClosingServers: names } });

async function machine(relay, files = {}) {
  const t = tempHome();
  put(t.home, ".claude/settings.json", '{"model":"opus"}\n');
  for (const [rel, text] of Object.entries(files)) put(t.home, rel, text);
  put(t.bin, "python3", "#!/bin/sh\n", 0o755);
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  const before = snapshot(t.home);
  // The connection runs a first sync: it is made against a head that sends no hook settings, so each test's own sync is the one that acts on them.
  const answer = relay.state.settingsAnswer;
  relay.state.settingsAnswer = { status: 200, body: { hooks: {} } };
  await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
  relay.state.settingsAnswer = answer;
  ctx.lines.length = 0;
  return { t, ctx, before, lines: () => ctx.lines.splice(0) };
}

const read = (m) => readFileSync(join(m.t.home, FILE), "utf8");

test("settings are written into hooks.json at sync, and a file that already says so is left alone", async () => {
  const relay = await fakeRelay();
  const m = await machine(relay);
  try {
    assert.ok(!existsSync(join(m.t.home, FILE)), "nothing is written while Vera has no settings");
    relay.state.hookSettings = settings("google-ada", "google-work");
    await sync(m.ctx, {});
    assert.deepEqual(JSON.parse(read(m)), settings("google-ada", "google-work"));

    const settled = snapshot(m.t.home);
    m.lines();
    await sync(m.ctx, {});
    const again = snapshot(m.t.home);
    delete settled[".local/share/vera/state.json"];
    delete again[".local/share/vera/state.json"];
    assert.deepEqual(again, settled, "a second sync changes nothing");
    assert.ok(!m.lines().some((line) => /hooks\.json/.test(line)), "and says nothing about it");

    // Vera changes it: the file follows, with a note.
    relay.state.hookSettings = settings("google-ada");
    await sync(m.ctx, {});
    assert.deepEqual(JSON.parse(read(m)), settings("google-ada"));

    await disconnect(m.ctx, {});
    assert.deepEqual(snapshot(m.t.home), m.before, "disconnecting takes the file this client made away");
  } finally {
    await relay.close();
    m.t.cleanup();
  }
});

test("an existing hooks.json is adopted once and the next machine's differing file is overwritten with a note", async () => {
  const relay = await fakeRelay();
  const first = await machine(relay, { [FILE]: '{"gmail":{"typedClosingServers":["google-ada"]}}\n' });
  const second = await machine(relay, { [FILE]: '{\n  "gmail": { "typedClosingServers": ["google-bob"] },\n  "other": 1\n}\n' });
  try {
    await sync(first.ctx, {});
    assert.deepEqual(relay.state.hookSettings, settings("google-ada"), "the first machine's file is Vera's now");
    assert.equal(relay.adoptRequests().length, 1);
    assert.ok(first.lines().some((line) => /hooks\.json is now Vera's/.test(line)));
    assert.equal(read(first), '{"gmail":{"typedClosingServers":["google-ada"]}}\n', "its own file is left as it was");

    await sync(second.ctx, {});
    assert.equal(relay.adoptRequests().length, 1, "the second machine's file was not offered: Vera had settings by then");
    assert.deepEqual(relay.state.hookSettings, settings("google-ada"));
    assert.deepEqual(JSON.parse(read(second)), settings("google-ada"));
    const said = second.lines().filter((line) => line.startsWith("Note: ") && /hooks\.json/.test(line));
    assert.equal(said.length, 1);
    assert.match(said[0], /google-bob/);
    assert.match(said[0], /google-ada/);

    // Disconnecting puts the person's own file back, byte for byte.
    await disconnect(second.ctx, {});
    assert.deepEqual(snapshot(second.t.home), second.before);
    await disconnect(first.ctx, {});
    assert.deepEqual(snapshot(first.t.home), first.before);
  } finally {
    await relay.close();
    first.t.cleanup();
    second.t.cleanup();
  }
});

test("adopt does nothing when settings exist, and an empty or unreadable file is not offered", async () => {
  const relay = await fakeRelay();
  relay.state.hookSettings = settings("google-ada");
  const kept = await machine(relay, { [FILE]: '{"gmail":{"typedClosingServers":["google-bob"]}}\n' });
  try {
    await sync(kept.ctx, {});
    assert.equal(relay.adoptRequests().length, 0);
    assert.deepEqual(relay.state.hookSettings, settings("google-ada"));
  } finally {
    await relay.close();
    kept.t.cleanup();
  }

  const open = await fakeRelay();
  const empty = await machine(open, { [FILE]: "{}\n" });
  const broken = await machine(open, { [FILE]: "{ not json" });
  try {
    await sync(empty.ctx, {});
    await sync(broken.ctx, {});
    assert.equal(open.adoptRequests().length, 0);
    assert.equal(open.state.hookSettings, null);
    assert.equal(read(broken), "{ not json", "an unreadable file is left as it is while Vera has nothing");
  } finally {
    await open.close();
    empty.t.cleanup();
    broken.t.cleanup();
  }
});

test("only names Vera can hold are offered, and the rest is said", async () => {
  const relay = await fakeRelay();
  const m = await machine(relay, { [FILE]: '{"gmail":{"typedClosingServers":["google-ada","Not A Name"]}}\n' });
  try {
    await sync(m.ctx, {});
    assert.deepEqual(relay.state.hookSettings, settings("google-ada"));
    assert.ok(m.lines().some((line) => /Not A Name in .*hooks\.json is not a Vera connector name/.test(line)));
  } finally {
    await relay.close();
    m.t.cleanup();
  }
});

test("an adopt that fails, or a head that sends no hook settings, leaves the file and the sync succeeds", async () => {
  const relay = await fakeRelay();
  const m = await machine(relay, { [FILE]: '{"gmail":{"typedClosingServers":["google-ada"]}}\n' });
  try {
    const { fetch } = m.ctx;
    m.ctx.fetch = (url, init) => (String(url).endsWith("/settings/adopt") ? Promise.reject(new Error("offline")) : fetch(url, init));
    await sync(m.ctx, {});
    m.ctx.fetch = fetch;
    assert.equal(relay.state.hookSettings, null);
    assert.ok(m.lines().some((line) => /were not sent to Vera/.test(line)));
    assert.equal(read(m), '{"gmail":{"typedClosingServers":["google-ada"]}}\n');

    // A head that predates the settings answers hooks only: nothing is adopted and nothing is written.
    relay.state.settingsAnswer = { status: 200, body: { hooks: {} } };
    await sync(m.ctx, {});
    assert.equal(relay.adoptRequests().length, 0);
    assert.equal(read(m), '{"gmail":{"typedClosingServers":["google-ada"]}}\n');
  } finally {
    await relay.close();
    m.t.cleanup();
  }
});
