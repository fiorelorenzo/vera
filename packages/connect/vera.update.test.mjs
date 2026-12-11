// The client keeps itself at the installation's version: after a sync that reached the head it asks `/connect/vera.mjs` (by ETag) and replaces
// the installed copy when the head serves a different valid client; anything that is not one leaves the installed copy as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { connect, sync } from "./vera.mjs";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, tempHome } from "./testkit.mjs";

const OLD = '#!/usr/bin/env node\nexport const CLIENT_VERSION = "1.0.0";\n';
const NEW = '#!/usr/bin/env node\nexport const CLIENT_VERSION = "1.1.0";\n';
/** The recorded `run`, but a candidate answers its `help` the way a real client does (the stubs here carry no main). */
function clientRun({ check = 0, help = "vera 1.1.0\n", helpStatus = 0 } = {}) {
  const run = makeRun();
  const fake = (cmd, args, options) => {
    if (args[0] === "--check") return (run(cmd, args, options), { status: check, stdout: "", stderr: check ? "SyntaxError: nope\nat x" : "" });
    if (args[1] === "help") return (run(cmd, args, options), { status: helpStatus, stdout: help, stderr: "" });
    return run(cmd, args, options);
  };
  fake.calls = run.calls;
  return fake;
}
const sha = (text) => createHash("sha256").update(text).digest("hex");

async function withMachine(fn, { run = clientRun() } = {}) {
  const t = tempHome();
  const relay = await fakeRelay();
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run });
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    put(t.home, ".local/share/vera/vera.mjs", OLD, 0o755);
    ctx.lines.length = 0;
    await fn({ t, relay, ctx, installed: ctx.paths.script });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

const notUpdated = (ctx) => ctx.lines.filter((line) => /^Client not updated: /.test(line));

test("a different valid client replaces the installed one, keeps its mode, leaves no temp file and says so; the next sync is a 304", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = NEW;
    await sync(ctx, {});
    assert.equal(readFileSync(installed, "utf8"), NEW);
    assert.equal(statSync(installed).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(ctx.paths.clientHome).filter((name) => name.includes("update")), []);
    assert.ok(ctx.lines.includes("Client updated to 1.1.0."));
    assert.ok(ctx.run.calls.some(([cmd, flag, file]) => cmd === process.execPath && flag === "--check" && file.startsWith(ctx.paths.clientHome)));

    ctx.lines.length = 0;
    await sync(ctx, {});
    const asked = relay.clientRequests();
    assert.equal(asked.at(-1).headers["if-none-match"], `"${sha(NEW)}"`, "the stored ETag is sent");
    assert.equal(readFileSync(installed, "utf8"), NEW);
    assert.ok(!ctx.lines.some((line) => /Client/.test(line)));
  });
});

test("the first ask carries no ETag, and an identical client is not rewritten but its ETag is recorded", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = OLD;
    const before = statSync(installed).mtimeMs;
    await sync(ctx, {});
    assert.equal(relay.clientRequests()[0].headers["if-none-match"], undefined);
    assert.equal(statSync(installed).mtimeMs, before);
    assert.equal(JSON.parse(readFileSync(ctx.paths.state, "utf8")).clientEtag, `"${sha(OLD)}"`);
    assert.ok(!ctx.lines.some((line) => /Client/.test(line)));
    assert.ok(!ctx.run.calls.some(([, flag]) => flag === "--check"));
    await sync(ctx, {});
    assert.equal(relay.clientRequests().at(-1).headers["if-none-match"], `"${sha(OLD)}"`);
  });
});

test("a stored ETag is not trusted when the installed file no longer hashes to it", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = NEW;
    await sync(ctx, {});
    put(ctx.home, ".local/share/vera/vera.mjs", OLD, 0o755);
    await sync(ctx, {});
    assert.equal(relay.clientRequests().at(-1).headers["if-none-match"], undefined);
    assert.equal(readFileSync(installed, "utf8"), NEW);
  });
});

const INVALID = {
  "over the size cap": ["#!/usr/bin/env node\nexport const CLIENT_VERSION = \"9\";\n" + "x".repeat(2 * 1024 * 1024), /too large/],
  "not UTF-8": [Buffer.concat([Buffer.from("#!/usr/bin/env node\nexport const CLIENT_VERSION = \"9\";\n"), Buffer.from([0xff, 0xfe, 0x00])]), /not text/],
  "without the node shebang": ['export const CLIENT_VERSION = "9";\n', /shebang/],
  "without CLIENT_VERSION": ["#!/usr/bin/env node\nconsole.log(1);\n", /CLIENT_VERSION/],
};
for (const [name, [body, why]] of Object.entries(INVALID)) {
  test(`a download ${name} leaves the installed client untouched and says why`, async () => {
    await withMachine(async ({ relay, ctx, installed }) => {
      relay.state.client = body;
      const result = await sync(ctx, {});
      assert.equal(readFileSync(installed, "utf8"), OLD);
      assert.equal(notUpdated(ctx).length, 1);
      assert.match(notUpdated(ctx)[0], why);
      assert.equal(JSON.parse(readFileSync(ctx.paths.state, "utf8")).clientEtag, undefined);
      assert.ok(result.revision, "the sync itself succeeded");
    });
  });
}

test("a client that fails node --check is not installed, and no temp file is left", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = NEW;
    await sync(ctx, {});
    assert.equal(readFileSync(installed, "utf8"), OLD);
    assert.match(notUpdated(ctx)[0], /does not parse \(SyntaxError: nope\)/);
    assert.deepEqual(readdirSync(ctx.paths.clientHome).filter((name) => name.includes("update")), []);
    assert.equal(existsSync(`${installed}.prev`), false);
  }, { run: clientRun({ check: 1 }) });
});

for (const [name, options] of Object.entries({ "exits non-zero": { helpStatus: 1 }, "does not print its name": { help: "Error\n" } })) {
  test(`a client that parses but ${name} when run is not installed`, async () => {
    await withMachine(async ({ relay, ctx, installed }) => {
      relay.state.client = NEW;
      await sync(ctx, {});
      assert.equal(readFileSync(installed, "utf8"), OLD);
      assert.match(notUpdated(ctx)[0], /does not start/);
      assert.deepEqual(readdirSync(ctx.paths.clientHome).filter((entry) => entry.includes("update") || entry.endsWith(".prev")), []);
    }, { run: clientRun(options) });
  });
}

test("the replaced client is kept as vera.mjs.prev, and the next replacement overwrites it", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = NEW;
    await sync(ctx, {});
    assert.equal(readFileSync(`${installed}.prev`, "utf8"), OLD);
    const newer = NEW.replace("1.1.0", "1.2.0");
    relay.state.client = newer;
    await sync(ctx, {});
    assert.equal(readFileSync(installed, "utf8"), newer);
    assert.equal(readFileSync(`${installed}.prev`, "utf8"), NEW);
  });
});

test("the smoke run of the candidate comes after the status post", async () => {
  await withMachine(async ({ relay, ctx }) => {
    relay.state.client = NEW;
    await sync(ctx, {});
    const statusAt = relay.state.requests.findIndex((r) => r.url.endsWith("/status") && r.body?.clientVersion);
    assert.ok(statusAt >= 0);
    assert.ok(relay.state.requests.length > statusAt && ctx.run.calls.some(([, file, arg]) => arg === "help"));
  });
});

test("a quiet sync says nothing about a client it could not update, and an unreachable or refusing head leaves it alone", async () => {
  await withMachine(async ({ relay, ctx, installed }) => {
    relay.state.client = '#!/usr/bin/env node\nnothing\n';
    await sync(ctx, { quiet: true });
    assert.deepEqual(ctx.lines, []);
    relay.state.client = null;
    await sync(ctx, {});
    assert.match(notUpdated(ctx)[0], /Vera answered 404/);
    assert.equal(readFileSync(installed, "utf8"), OLD);
  });
});

test("an offline sync does not look for a new client", async () => {
  await withMachine(async ({ relay, ctx, installed, t }) => {
    relay.state.client = NEW;
    const offline = makeTestContext({ home: t.home, bin: t.bin, fetch: async () => { throw new TypeError("fetch failed"); } });
    const result = await sync(offline, { quiet: true });
    assert.equal(result.offline, true);
    assert.equal(readFileSync(installed, "utf8"), OLD);
    assert.equal(relay.clientRequests().length, 0);
  });
});

test("only the client installed in the client's own directory is replaced: a missing script is not made, a linked one is not followed", async () => {
  await withMachine(async ({ relay, ctx, installed, t }) => {
    relay.state.client = NEW;
    const elsewhere = put(t.root, "checkout/vera.mjs", OLD, 0o755);
    rmSync(installed);
    await sync(ctx, {});
    assert.equal(existsSync(installed), false, "a repo checkout or a test has no installed copy to replace");
    assert.equal(relay.clientRequests().length, 0);
    symlinkSync(elsewhere, installed);
    await sync(ctx, {});
    assert.equal(readFileSync(elsewhere, "utf8"), OLD);
    assert.equal(notUpdated(ctx).length, 0);
  });
});
