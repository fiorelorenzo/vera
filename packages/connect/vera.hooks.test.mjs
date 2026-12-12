// The generic hooks the client installs for omp (LOR-932): copies (never links) of the sources in `hooks/`, recorded in the ledger so `disconnect`
// removes exactly them, and never over a hook of the same name the person already has.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { connect, disconnect, main } from "./vera.mjs";
import { withEmbedded } from "./embed-hooks.mjs";
import { needs } from "../../deploy/test-sandbox/prerequisites.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NEEDS_TYPESCRIPT = needs("a Node with TypeScript support", () => process.features.typescript);
const source = (name) => readFileSync(join(HERE, "hooks", name), "utf8");
const text = (home, rel) => readFileSync(join(home, rel), "utf8");

function ownersFiles(home) {
  put(home, ".omp/agent/config.yml", "theme:\n  dark: titanium\n");
}

async function withMachine(fn, { relay: relayOptions, prepare = ownersFiles } = {}) {
  const t = tempHome();
  const relay = await fakeRelay(relayOptions);
  prepare(t.home);
  const calls = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(null, calls) });
  const before = snapshot(t.home);
  try {
    await fn({ t, relay, ctx, calls, before });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("a connection installs the hooks as copies for omp, and disconnecting leaves every file as it was", async () => {
  await withMachine(async ({ t, relay, ctx, before }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const home = t.home;

    for (const file of ["reflect-gate.ts", "ui-render-reminder.ts", "gmail-format-guard.ts"]) {
      const path = join(home, ".omp/agent/hooks/post", file);
      assert.ok(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), `${file} is a copy`);
      assert.equal(readFileSync(path, "utf8"), source(file));
    }
    assert.deepEqual(readdirSync(join(home, ".omp/agent/hooks/post")).sort(), ["gmail-format-guard.ts", "reflect-gate.ts", "ui-render-reminder.ts", "vera-sync.js"]);

    await disconnect(ctx, {});
    assert.deepEqual(snapshot(home), before);
  });
});

test("installing again changes nothing, and a hook this client wrote is brought up to date while the person's edit of it is kept", async () => {
  await withMachine(async ({ t, relay, ctx }) => {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    const settled = snapshot(t.home);
    delete settled[".local/share/vera/state.json"];
    assert.equal(await main(["install"], ctx), 0);
    const again = snapshot(t.home);
    delete again[".local/share/vera/state.json"];
    assert.deepEqual(again, settled);

    // A hook the person edited after install stays theirs: nothing rewrites it, and removal leaves it.
    const mine = join(t.home, ".omp/agent/hooks/post/ui-render-reminder.ts");
    writeFileSync(mine, "// my change\n");
    assert.equal(await main(["install"], ctx), 0);
    assert.equal(readFileSync(mine, "utf8"), "// my change\n");
    await disconnect(ctx, {});
    assert.equal(readFileSync(mine, "utf8"), "// my change\n");
    assert.ok(ctx.lines.some((line) => /ui-render-reminder\.ts: left as it is, it was changed after this client wrote it/.test(line)));
  });
});

test("a hook of the same name the person already has is left alone, and said so", async () => {
  await withMachine(
    async ({ t, relay, ctx, before }) => {
      await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
      const home = t.home;
      assert.equal(text(home, ".omp/agent/hooks/post/reflect-gate.ts"), "// the person's own\n");
      assert.ok(lstatSync(join(home, ".omp/agent/hooks/post/gmail-format-guard.ts")).isFile(), "the other hooks are still installed");
      assert.ok(ctx.lines.some((line) => line.startsWith("Note: ") && line.includes(".omp/agent/hooks/post/reflect-gate.ts already exists and is not this client's")));
      await disconnect(ctx, {});
      assert.deepEqual(snapshot(home), before);
    },
    {
      prepare(home) {
        ownersFiles(home);
        put(home, ".omp/agent/hooks/post/reflect-gate.ts", "// the person's own\n");
      },
    },
  );
});

test("a link where a hook goes is never written through or replaced", async () => {
  await withMachine(
    async ({ t, relay, ctx, before }) => {
      await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
      assert.ok(lstatSync(join(t.home, ".omp/agent/hooks/post/gmail-format-guard.ts")).isSymbolicLink());
      assert.equal(readFileSync(join(t.home, "elsewhere/guard.ts"), "utf8"), "// theirs\n");
      await disconnect(ctx, {});
      assert.deepEqual(snapshot(t.home), before);
    },
    {
      prepare(home) {
        ownersFiles(home);
        put(home, "elsewhere/guard.ts", "// theirs\n");
        mkdirSync(join(home, ".omp/agent/hooks/post"), { recursive: true });
        spawnSync("ln", ["-s", join(home, "elsewhere/guard.ts"), join(home, ".omp/agent/hooks/post/gmail-format-guard.ts")]);
      },
    },
  );
});

test("the friction nudge is installed only for a machine that receives skills or rules", async () => {
  await withMachine(
    async ({ t, relay, ctx }) => {
      await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
      const hooks = readdirSync(join(t.home, ".omp/agent/hooks/post"));
      assert.ok(!hooks.includes("reflect-gate.ts"));
      assert.ok(hooks.includes("ui-render-reminder.ts"));
    },
    { relay: { receives: { memory: true, skills: false, rules: false } } },
  );
});

test("vera.mjs embeds the hooks/ sources as they are now", () => {
  const client = readFileSync(join(HERE, "vera.mjs"), "utf8");
  assert.equal(withEmbedded(client), client, "run `node packages/connect/embed-hooks.mjs`");
});

test("the hooks name no person, account or machine", () => {
  for (const name of readdirSync(join(HERE, "hooks"))) {
    assert.doesNotMatch(source(name), /fiore|lorenzo|rebase|\/home\/|gws-/i, name);
  }
});

test("the omp hooks load and answer (Node with TypeScript support)", { skip: NEEDS_TYPESCRIPT }, async () => {
  const guard = (await import(pathToFileURL(join(HERE, "hooks", "gmail-format-guard.ts")).href)).default;
  const handlers = {};
  guard({ on: (event, handler) => (handlers[event] = handler) });
  assert.match((await handlers.tool_call({ toolName: "mcp__mail__draft_gmail_message", input: { body: "x" } })).reason, /body_format "html"/);
  assert.equal(await handlers.tool_call({ toolName: "mcp__mail__draft_gmail_message", input: { body_format: "html", body: "<p>Hi</p>" } }), undefined);
  const closed = "<p>See you.</p><p>Best regards,<br>Ada Lovelace</p>";
  assert.match((await handlers.tool_call({ toolName: "mcp__mail__send_gmail_message", input: { body_format: "html", body: closed } })).reason, /closing/);
  assert.match((await handlers.tool_call({ toolName: "mcp__mail__send_gmail_message", input: { body_format: "html", body: closed, include_signature: false } })).reason, /closing/);
  const viaDevice = { toolName: "write", input: { path: "xd://mcp__mail__draft_gmail_message", content: JSON.stringify({ body: "x" }) } };
  assert.match((await handlers.tool_call(viaDevice)).reason, /body_format/);

  const reflect = (await import(pathToFileURL(join(HERE, "hooks", "reflect-gate.ts")).href)).default;
  const events = {};
  reflect({ on: (event, handler) => (events[event] = handler) });
  await events.tool_result({ toolName: "bash", isError: true, input: { a: 1 } });
  await events.tool_result({ toolName: "bash", isError: true, input: { a: 2 } });
  const out = await events.context({ messages: [{ role: "user", content: "do it" }] });
  assert.match(out.messages.at(-1).content[0].text, /2 tool errors/);
  assert.equal(await events.context({ messages: [{ role: "user", content: "do it" }] }), undefined, "once per process");
});

test("the omp Gmail guard lets a listed server type its closing in both tool namings, and no other", { skip: NEEDS_TYPESCRIPT }, async () => {
  const t = tempHome();
  const home = process.env.HOME;
  try {
    process.env.HOME = t.home;
    put(t.home, ".config/vera/hooks.json", JSON.stringify({ gmail: { typedClosingServers: ["shared-mailbox"] } }));
    const guard = (await import(pathToFileURL(join(HERE, "hooks", "gmail-format-guard.ts")).href)).default;
    const handlers = {};
    guard({ on: (event, handler) => (handlers[event] = handler) });
    const input = { body_format: "html", body: "<p>See you.</p><p>Best regards,<br>Ada Lovelace</p>" };
    assert.equal(await handlers.tool_call({ toolName: "mcp__shared-mailbox__send_gmail_message", input }), undefined);
    assert.equal(await handlers.tool_call({ toolName: "mcp__shared_mailbox_send_gmail_message", input }), undefined, "omp's own naming");
    const device = { toolName: "write", input: { path: "xd://mcp__shared_mailbox_draft_gmail_message", content: JSON.stringify(input) } };
    assert.equal(await handlers.tool_call(device), undefined, "through its device");
    assert.match((await handlers.tool_call({ toolName: "mcp__mail_send_gmail_message", input })).reason, /closing/);
  } finally {
    process.env.HOME = home;
    t.cleanup();
  }
});
