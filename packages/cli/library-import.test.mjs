// `assistant library import` (LOR-925), end to end: the command reads a fixture corpus, a real skills service (the real store over a real git
// working copy behind the real operator routes) makes every write through the person's library, and the result is exactly the expected library and the
// expected lists. Only the address is rewritten, so the fixture tenant's port reaches the test's own server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseArgs } from "./lib/args.mjs";
import { CliError } from "./lib/errors.mjs";
import { runLibraryImport } from "./lib/library-import.mjs";
import { createStore, personActor } from "../skills/store.mjs";
import { createOperatorRoutes } from "../skills/operator-http.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { PNG, makeCorpus } from "../skills/corpus.fixture.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "core", "tenant.homebase.fixture.yaml");
// Person keys built at run time: a 24-hex literal beside the word KEY reads as a secret to the repository's scanner.
const person = (last) => `65f0c1a2b3c4d5e6f7a8b9c${last}`;
const KEY = person(0);
const OTHER = person(1);
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

/** A throwaway tenant directory: the homebase fixture with the skills feature on. */
async function withTenant(fn, { skills = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cli-library-"));
  const tenant = parseYaml(readFileSync(FIXTURE, "utf8"));
  if (skills) {
    tenant.features = { ...tenant.features, skills: true };
    tenant.skills = { repo: "example-org/skills", port: 8323 };
    tenant.credentials = { ...tenant.credentials, SKILLS_API_KEY: "skills.token" };
  }
  writeFileSync(join(root, "tenant.yaml"), stringifyYaml(tenant));
  const prev = process.env.ASSISTANT_TENANT_DIR;
  process.env.ASSISTANT_TENANT_DIR = root;
  try {
    return await fn(root);
  } finally {
    if (prev === undefined) delete process.env.ASSISTANT_TENANT_DIR;
    else process.env.ASSISTANT_TENANT_DIR = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

/** The real service in this process: a store whose product owns `opening-a-pull-request`, the operator routes behind a bearer, two people. */
async function withService(fn) {
  const dir = mkdtempSync(join(tmpdir(), "cli-library-store-"));
  const corpus = mkdtempSync(join(tmpdir(), "cli-library-corpus-"));
  const store = createStore({ dir, knownVoices: ["chat"], reservedNames: () => ["opening-a-pull-request"] });
  await store.init();
  const people = { "a@example.com": KEY, "b@example.com": OTHER };
  const server = serveMcp({
    port: 0,
    token: "tok",
    serverName: "skills",
    tools: [],
    call: async () => ({ text: "" }),
    http: createOperatorRoutes({ store, resolvePerson: async (email) => people[email] ?? null }),
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  const seen = [];
  const fetchFn = (url, init) => {
    seen.push([url, init.headers.authorization]);
    return fetch(url.replace("127.0.0.1:8323", `127.0.0.1:${port}`), init);
  };
  try {
    const expected = makeCorpus(corpus);
    return await fn({ store, dir, corpus, expected, fetchFn, seen });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(corpus, { recursive: true, force: true });
  }
}

const run = (ctx, over = {}) => {
  const lines = [];
  return runLibraryImport({ tenant: "t", person: "a@example.com", from: ctx.corpus, machine: "devbox", machineSkills: ["checking-box-health"], out: (l) => lines.push(l), fetchFn: ctx.fetchFn, tokenFn: () => "tok\n", ...over }).then((r) => ({ ...r, lines }));
};

test("parseArgs: library import takes the person, the corpus, the machine and its skills, the notes file and --dry-run", () => {
  const args = parseArgs(["library", "import", "--tenant", "t", "--person", "a@example.com", "--from", "/c", "--machine", "devbox", "--machine-skills", "a-one, b-two,,c-three", "--notes", "/n.md", "--dry-run"]);
  assert.deepEqual([args.command, args.subcommand, args.person, args.from, args.machine, args.machineSkills, args.notes, args.dryRun], ["library", "import", "a@example.com", "/c", "devbox", ["a-one", "b-two", "c-three"], "/n.md", true]);
  assert.equal(parseArgs(["library", "import", "--tenant", "t", "--person", "p@x.io", "--from", "/c"]).machineSkills, undefined);
  assert.throws(() => parseArgs(["library", "import", "--tenant", "t", "--from", "/c"]), /--person <email> is required/);
  assert.throws(() => parseArgs(["library", "import", "--tenant", "t", "--person", "p@x.io"]), /--from <dir> is required/);
  assert.throws(() => parseArgs(["library", "export", "--tenant", "t"]), /library: unknown subcommand "export"/);
  assert.throws(() => parseArgs(["library", "import", "extra", "--tenant", "t", "--person", "p@x.io", "--from", "/c"]), /unexpected argument "extra"/);
  assert.throws(() => parseArgs(["library", "import", "--person", "p@x.io", "--from", "/c"]), /--tenant is required/);
});

test("importing the fixture corpus makes exactly the expected library, with the person as the actor, and lists exactly what it did not import", async () => {
  await withTenant(async () => {
    await withService(async (ctx) => {
      // The person already has one skill of a name the corpus also has, and already wrote their profile.
      await ctx.store.library(KEY).write({ name: "already-here", description: "Use when the person already wrote this one in the library, by hand.", body: "Mine." }, personActor(KEY));
      await ctx.store.library(KEY).rules.write("profile.md", "I wrote this one myself.", personActor(KEY));

      const { exitCode, lines, result } = await run(ctx);
      assert.equal(exitCode, 0);
      assert.deepEqual(ctx.seen[0], ["http://127.0.0.1:8323/v1/operator/library/skills", "Bearer tok"]);

      const lib = ctx.store.library(KEY);
      assert.deepEqual((await lib.list()).map((s) => s.name), ["already-here", "checking-box-health", "making-a-page"]);
      assert.equal((await lib.get("already-here")).body, "Mine.", "a skill the person has is never overwritten");

      const page = await lib.get("making-a-page");
      assert.deepEqual(page.audience, { voices: [], agents: true, machines: null });
      assert.equal(page.origin, "authored");
      assert.equal(page.body, "Run `scripts/check.sh`, then follow `taste-profile.md`.");
      assert.deepEqual(page.files.map((f) => f.path), ["assets/logo.png", "scripts/check.sh", "scripts/lib/helper.py", "taste-profile.md", "templates/page.html"]);
      assert.deepEqual(Buffer.from(page.files[0].contentBase64, "base64"), PNG);
      assert.equal(page.files[3].content, "Plain words, short sentences.\n");
      const skillMd = readFileSync(join(ctx.dir, "people", KEY, "skills", "making-a-page", "SKILL.md"), "utf8");
      assert.match(skillMd, /origin: authored/);
      assert.match(skillMd, /source: the session where the template was first made/);
      assert.doesNotMatch(skillMd, /version|updated|status|audit_ack|lint_allow/);
      assert.deepEqual((await lib.get("checking-box-health")).audience, { voices: [], agents: true, machines: ["devbox"] });

      // Not carried: the dotfile and the symlink inside the folder.
      assert.equal(existsSync(join(ctx.dir, "people", KEY, "skills", "making-a-page", ".DS_Store")), false);
      assert.equal(existsSync(join(ctx.dir, "people", KEY, "skills", "making-a-page", "scripts", "link.sh")), false);

      // Refused, with the reasons; vendored, deprecated and linked ones not imported at all.
      assert.deepEqual(result.refused.map((r) => r.name), ["leaking-a-token", "opening-a-pull-request", "writing-the-wrong-way"]);
      assert.match(result.refused[0].reason, /scripts\/run\.sh contains an Anthropic or OpenAI style API key/);
      assert.match(result.refused[1].reason, /that name belongs to a built-in skill/);
      assert.match(result.refused[2].reason, /description must start with `Use when`/);
      for (const name of ["leaking-a-token", "opening-a-pull-request", "writing-the-wrong-way", "finding-skills", "retired-deploy-flow", "linked-product-skill"]) assert.equal(await lib.get(name), null, name);

      // The rules: the corpus's profile is not written over the person's own; the other two are, and the notes belong to the machine.
      assert.equal((await lib.rules.get()).files.profile, "I wrote this one myself.\n");
      assert.equal((await lib.rules.get()).files.writing, "## Writing style\n\nShort words. No filler.\n");
      assert.equal((await lib.rules.get()).files.rules, "## Rules\n\nAsk before deploying.\n\n### A detail\n\nStaging is free.\n\n## Git\n\nSmall commits.\n");
      assert.equal((await lib.notes.get("devbox")).text, "The box has 16 GB of RAM and no GPU.\n");
      assert.equal(existsSync(join(ctx.dir, "people", OTHER)), false, "no other person's library was touched");

      // One commit per change, by the person, with the reason.
      const log = git(ctx.dir, "log", "--format=%s%n%b%x1e").split("\x1e").filter((e) => /making-a-page/.test(e))[0];
      assert.match(log, new RegExp(`Actor: person:${KEY}`));
      assert.match(log, new RegExp(`Why: imported from ${ctx.corpus.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

      assert.equal(lines.length, 16);
      assert.deepEqual(lines.slice(0, 3), [
        "imported checking-box-health (machine devbox)",
        "imported making-a-page (5 files; 2 not scanned (kept as they are): assets/logo.png, templates/page.html)",
        "kept already-here: the library already has a skill of this name",
      ]);
      assert.match(lines[3], /^refused leaking-a-token: the skill was refused; scripts\/run\.sh contains an Anthropic or OpenAI style API key/);
      assert.match(lines[4], /^refused opening-a-pull-request: that name belongs to a built-in skill/);
      assert.match(lines[5], /^refused writing-the-wrong-way: the skill was refused; description must start with `Use when`/);
      assert.deepEqual(lines.slice(6), [
        "vendored finding-skills (vendored:example-labs): not imported, add its upstream as a source",
        "skipped linked-product-skill: a symlink (a product skill linked in)",
        "skipped retired-deploy-flow: deprecated",
        "left out making-a-page/.DS_Store: a dotfile",
        "left out making-a-page/scripts/link.sh: a symlink",
        "kept rules/profile.md: the person already has this file",
        "wrote rules/rules.md",
        "wrote rules/writing.md",
        "wrote machines/devbox/notes.md",
        "2 imported, 1 kept, 3 refused, 1 vendored (not imported), 2 skipped",
      ]);

      // Run again: everything the library has is kept, nothing is written twice, and what was refused is refused again.
      const before = git(ctx.dir, "rev-parse", "HEAD");
      const again = await run(ctx);
      assert.equal(git(ctx.dir, "rev-parse", "HEAD"), before);
      assert.equal(again.result.imported.length, 0);
      assert.deepEqual(again.result.kept.map((k) => k.name), ["already-here", "checking-box-health", "making-a-page"]);
      assert.deepEqual(again.result.rules.map((r) => r.outcome), ["kept", "kept", "kept"]);
      assert.equal(again.result.notes.outcome, "kept");
      assert.equal(again.result.refused.length, 3);
    });
  });
});

test("a dry run says what would happen, with the same refusals, and writes nothing", async () => {
  await withTenant(async () => {
    await withService(async (ctx) => {
      const { exitCode, lines, result } = await run(ctx, { dryRun: true });
      assert.equal(exitCode, 0);
      assert.equal(result.dryRun, true);
      assert.equal(git(ctx.dir, "rev-list", "--all", "--count").trim(), "0", "nothing was committed");
      assert.equal(existsSync(join(ctx.dir, "people")), false);
      assert.deepEqual(lines.filter((l) => /^would /.test(l)), [
        "would import already-here",
        "would import checking-box-health (machine devbox)",
        "would import making-a-page (5 files; 2 not scanned (kept as they are): assets/logo.png, templates/page.html)",
        "would write rules/profile.md",
        "would write rules/rules.md",
        "would write rules/writing.md",
        "would write machines/devbox/notes.md",
      ]);
      assert.equal(lines.filter((l) => /^refused /.test(l)).length, 3, "the same three are refused in a dry run");
      assert.equal(lines.at(-1), "dry run, nothing written: 3 to import, 0 kept, 3 refused, 1 vendored (not imported), 2 skipped");
    });
  });
});

test("notes need a machine, machine skills need a machine, and --notes names another file", async () => {
  await withTenant(async () => {
    await withService(async (ctx) => {
      await assert.rejects(run(ctx, { machine: undefined }), (e) => e instanceof CliError && /--machine-skills needs --machine/.test(e.message));
      const r = await run(ctx, { machine: undefined, machineSkills: [] });
      assert.deepEqual(r.result.notes, { outcome: "skipped", reason: "no --machine: notes belong to one machine" });
      assert.ok(r.lines.includes("skipped the machine's notes: no --machine: notes belong to one machine"));
      await assert.rejects(run(ctx, { machine: "Not A Machine", machineSkills: [] }), /is not a machine id/);
      const notes = join(ctx.corpus, "other-notes.md");
      writeFileSync(notes, "Another box.\n");
      const named = await run(ctx, { person: "b@example.com", notes, dryRun: true });
      assert.equal(named.result.notes.outcome, "written");
      assert.deepEqual((await run(ctx, { machineSkills: ["checking-box-health", "typo-skill"], dryRun: true })).lines.filter((l) => /^warning/.test(l)), ["warning: typo-skill is named in --machine-skills and is not an imported skill of the corpus"]);
    });
  });
});

test("an unknown person, a missing key, a tenant without skills, a missing corpus and a service that is down each stop the command with one sentence", async () => {
  await withTenant(async () => {
    await withService(async (ctx) => {
      await assert.rejects(run(ctx, { person: "nobody@example.com" }), (e) => e instanceof CliError && /this installation has no person with the email nobody@example\.com/.test(e.message));
      assert.equal(existsSync(join(ctx.dir, "people")), false);
      await assert.rejects(run(ctx, { tokenFn: () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } }), /no SKILLS_API_KEY file/);
      await assert.rejects(run(ctx, { fetchFn: async () => { throw new Error("ECONNREFUSED"); } }), /the skills service is unreachable: ECONNREFUSED/);
      await assert.rejects(run(ctx, { fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ ok: false, code: "unauthorized", message: "unauthorized" }) }) }), /the service refused: unauthorized/);
      await assert.rejects(run(ctx, { from: join(ctx.corpus, "nope") }), /no skills directory in/);
      await assert.rejects(run(ctx, { person: "" }), /--person <email> is required/);
    });
  });
  await withTenant(async () => {
    await assert.rejects(runLibraryImport({ tenant: "t", person: "a@example.com", from: "/x", out: () => {} }), (e) => e instanceof CliError && /does not enable the skills feature/.test(e.message));
  }, { skills: false });
});

test("a skill the service refuses for a file that is also a folder is listed with the reason and the import goes on", async () => {
  await withTenant(async () => {
    await withService(async (ctx) => {
      const refusal = { ok: false, code: "refused", message: "the skill was refused", problems: [{ message: 'file "a" is also a folder: "a/b" is inside it' }] };
      const fetchFn = async (url, init) => (JSON.parse(init.body).name === "making-a-page" ? { ok: false, status: 400, json: async () => refusal } : ctx.fetchFn(url, init));
      const { exitCode, lines, result } = await run(ctx, { fetchFn });
      assert.equal(exitCode, 0);
      assert.ok(lines.includes('refused making-a-page: the skill was refused; file "a" is also a folder: "a/b" is inside it'));
      assert.ok(result.imported.some((s) => s.name === "checking-box-health"), "the import went on after it");
    });
  });
});
