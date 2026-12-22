// `vera project import`: what of a folder goes into a project and what stays on the machine. Against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, tempHome } from "./testkit.mjs";
import { connect, main, planImport } from "./vera.mjs";

/** An invented engagement folder, with everything that must not leave the machine. */
function folder(home) {
  const at = (path, text = `# ${path}\n`) => put(home, `acme/${path}`, text);
  at("AGENTS.md", "Answer in short sentences.\n");
  at("CLAUDE.md", "@AGENTS.md\n");
  at("STATUS.md", "## Now\nThe prototype reads the price list.\n");
  at("notes/2026-01-05-kickoff.md");
  at("documents/contract.pdf", "%PDF-1.4");
  at(".env", "A=1\n");
  at(".git/config");
  at("credentials.md");
  at("secrets/prod.md");
  at("billing.md", `stripe ${"sk_live_" + "a".repeat(24)}\n`);
  at("db.md", `postgres://app:${"hunter2"}@db.example.com/app\n`);
  at("access/api-token.txt");
  at("data/customers.csv", "a,b\n");
  at("handover.md", `the key is ${"ghp_" + "a".repeat(36)}\n`);
  at("build.js");
  at("a/b/c/d/e/f/deep.md");
  symlinkSync(join(home, "outside.md"), join(home, "acme/linked.md"));
  return join(home, "acme");
}

async function withMachine(fn) {
  const t = tempHome();
  const relay = await fakeRelay();
  const out = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    ctx.out = (line) => out.push(line);
    await fn({ t, relay, ctx, out });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("a folder's instructions, status page and pages are taken, and secrets, data and links stay with the reason", () => {
  const t = tempHome();
  try {
    const plan = planImport(folder(t.home));
    assert.equal(plan.instructions.text, "Answer in short sentences.");
    assert.deepEqual(plan.files.map((file) => file.path).sort(), ["documents/contract.pdf", "notes/2026-01-05-kickoff.md", "status.md"]);
    const why = Object.fromEntries(plan.skipped.map((entry) => [entry.path, entry.why]));
    assert.deepEqual(Object.keys(why).sort(), [".env", ".git", "CLAUDE.md", "a/b/c/d/e/f/deep.md", "access/api-token.txt", "billing.md", "build.js", "credentials.md", "data/customers.csv", "db.md", "handover.md", "linked.md", "secrets/"]);
    assert.equal(why[".env"], "a secrets file");
    assert.equal(why["data/customers.csv"], "a data file");
    assert.equal(why["handover.md"], "it holds what reads as a key");
  } finally {
    t.cleanup();
  }
});

test("import sends the files, replaces an unwritten starting page, leaves a written one and lists what stayed", async () => {
  await withMachine(async ({ t, relay, ctx, out }) => {
    relay.state.projectPages = [
      { path: "status.md", version: "v1", op: "frame" },
      { path: "notes/2026-01-05-kickoff.md", version: "v2", op: null },
    ];
    assert.equal(await main(["project", "import", folder(t.home), "--project", "Acme pilot"], ctx), 0);
    assert.deepEqual(relay.state.projects, [{ name: "Acme pilot", instructions: "Answer in short sentences." }]);
    assert.deepEqual(relay.state.projectFiles.map(({ path, base }) => [path, base]), [["documents/contract.pdf", null], ["status.md", "v1"]]);
    assert.ok(out.includes("skipped\tnotes/2026-01-05-kickoff.md\talready in the project"));
    assert.ok(out.includes("skipped\t.env\ta secrets file"));
    for (const request of relay.state.requests) assert.doesNotMatch(JSON.stringify(request.body), /ghp_a/, "a key never leaves the machine");
  });
});

test("--archive moves the folder aside only on a yes typed at a terminal", async () => {
  await withMachine(async ({ t, ctx, out }) => {
    const root = folder(t.home);
    ctx.stdinIsTTY = () => true;
    ctx.readLine = async () => "no\n";
    assert.equal(await main(["project", "import", root, "--archive"], ctx), 0);
    assert.ok(existsSync(root));
    ctx.readLine = async () => "yes\n";
    assert.equal(await main(["project", "import", root, "--archive"], ctx), 0);
    assert.ok(!existsSync(root) && existsSync(`${root}.imported/STATUS.md`));
    assert.ok(out.some((line) => line.startsWith("Moved to ")));
  });
});
