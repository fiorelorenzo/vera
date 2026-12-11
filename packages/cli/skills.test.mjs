// `assistant skills forget-database-copies` (LOR-920): the command's wiring against a fake skills service, and the doctor's reading of the move into the libraries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseArgs } from "./lib/args.mjs";
import { CliError } from "./lib/errors.mjs";
import { runSkillsForgetDatabaseCopies } from "./lib/skills.mjs";
import { checkSkills } from "./lib/doctor.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "core", "tenant.homebase.fixture.yaml");

/** A throwaway tenant directory: the homebase fixture with the skills feature on. */
async function withTenant(fn, { skills = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cli-skills-"));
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

test("parseArgs: skills forget-database-copies takes --tenant, --dry-run and --discard-files, and nothing else", () => {
  const args = parseArgs(["skills", "forget-database-copies", "--tenant", "t", "--dry-run", "--discard-files"]);
  assert.equal(args.command, "skills");
  assert.equal(args.subcommand, "forget-database-copies");
  assert.equal(args.dryRun, true);
  assert.equal(args.discardFiles, true);
  assert.equal(parseArgs(["skills", "forget-database-copies", "--tenant", "t"]).discardFiles, false);
  assert.throws(() => parseArgs(["skills", "forget", "--tenant", "t"]), /skills: unknown subcommand "forget"/);
  assert.throws(() => parseArgs(["skills", "forget-database-copies"]), /--tenant is required/);
  assert.throws(() => parseArgs(["skills", "forget-database-copies", "extra", "--tenant", "t"]), /unexpected argument "extra"/);
});

test("the command asks the service with the bearer, prints what it deleted and what it skipped, and deletes nothing itself", async () => {
  await withTenant(async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push([url, init.method, init.headers.authorization, JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ ok: true, dryRun: false, people: [{ key: "aa", deleted: ["booking-a-room", "filing-expenses"], skipped: null, filesLeft: 0 }, { key: "bb", deleted: [], skipped: "the copy is not recorded as complete", filesLeft: 0 }, { key: "cc", deleted: ["notes-one"], skipped: null, filesLeft: 2 }] }) };
    };
    const lines = [];
    const { exitCode, result } = await runSkillsForgetDatabaseCopies({ tenant: "t", discardFiles: true, out: (l) => lines.push(l), fetchFn, tokenFn: () => "tok\n" });
    assert.equal(exitCode, 0);
    assert.deepEqual(seen, [["http://127.0.0.1:8323/v1/migration/forget-database-copies", "POST", "Bearer tok", { dryRun: false, discardFiles: true }]]);
    assert.deepEqual(lines, ["deleted 2 skills of aa: booking-a-room, filing-expenses", "skipped bb: the copy is not recorded as complete", "deleted 1 skill of cc: notes-one (and 2 files the library could not carry)", "3 database copies deleted"]);
    assert.equal(result.people.length, 3);
    const dry = [];
    await runSkillsForgetDatabaseCopies({ tenant: "t", dryRun: true, out: (l) => dry.push(l), fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, dryRun: true, people: [{ key: "aa", deleted: ["x-one"], skipped: null, filesLeft: 0 }] }) }), tokenFn: () => "tok" });
    assert.deepEqual(dry, ["would delete 1 skill of aa: x-one", "dry run: nothing deleted; 1 database copy would go"]);
  });
});

test("the command refuses a tenant without the skills feature, a missing key file, a service that refuses and one that is down", async () => {
  await withTenant(async () => {
    await assert.rejects(runSkillsForgetDatabaseCopies({ tenant: "t", out: () => {} }), (e) => e instanceof CliError && /does not enable the skills feature/.test(e.message));
  }, { skills: false });
  await withTenant(async () => {
    const run = (over) => runSkillsForgetDatabaseCopies({ tenant: "t", out: () => {}, tokenFn: () => "tok", ...over });
    await assert.rejects(run({ tokenFn: () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); } }), /no SKILLS_API_KEY file/);
    await assert.rejects(run({ fetchFn: async () => ({ ok: false, status: 400, json: async () => ({ ok: false, message: "dryRun must be true or false" }) }) }), /the service refused: dryRun must be true or false/);
    await assert.rejects(run({ fetchFn: async () => { throw new Error("ECONNREFUSED"); } }), /unreachable: ECONNREFUSED/);
  });
});

const skillsTenant = { id: "t", harness: "local", features: { skills: true }, skills: { port: 8323 }, models: { services: { skills: { model: "claude/claude-sonnet-5" } } }, credentials: { SKILLS_API_KEY: "skills.token" }, voices: [{ id: "chat" }] };
const complete = { complete: true, learned: { moved: [], remaining: [] }, database: { readable: true, error: null, people: {} } };
const healthy = { repo: { lastPushOk: true, dirty: false, count: 0 }, learner: { model: "m" }, agents: ["chat"], scope: { updated: [], unchanged: ["chat"], missing: [], error: null }, libraries: { people: 2, skills: 5, broken: [] }, migration: complete };
const run = (body) => checkSkills(skillsTenant, { tokenFn: () => "tok", fetchFn: async () => ({ ok: true, status: 200, json: async () => body }) });

test("doctor's skills row: every library parses, no learned skill is left at the top level, and the move into the libraries is complete or names what is not", async () => {
  assert.equal((await run(healthy)).status, "pass");
  const broken = await run({ ...healthy, libraries: { people: 1, skills: 1, broken: [{ key: "aa", name: "booking-a-room", error: "the frontmatter is not valid YAML" }] } });
  assert.equal(broken.status, "fail");
  assert.match(broken.reason, /1 library skill\(s\) do not parse: aa\/booking-a-room \(the frontmatter is not valid YAML\)/);
  assert.match((await run({ ...healthy, repo: { ...healthy.repo, count: 2 } })).reason, /2 learned skill\(s\) are still at the top level/);
  assert.match((await run({ ...healthy, migration: undefined })).reason, /no migration status/);
  const incomplete = await run({
    ...healthy,
    migration: { complete: false, learned: { moved: [], remaining: [{ name: "checking-ci", reason: "the owner's library already has a skill of that name" }] }, database: { readable: true, error: null, people: { bb: { complete: false, missing: ["booking-a-room"] }, cc: { complete: true, missing: [] } } } },
  });
  assert.equal(incomplete.status, "fail");
  assert.match(incomplete.reason, /not complete: learned skill\(s\) not moved: checking-ci \(the owner's library already has a skill of that name\); bb: no library copy of booking-a-room/);
  assert.ok(!incomplete.reason.includes("cc:"));
  assert.match((await run({ ...healthy, migration: { complete: false, learned: { remaining: [] }, database: { readable: false, error: "the head's database could not be read: ECONNREFUSED", people: {} } } })).reason, /could not be read: ECONNREFUSED/);
});

test("doctor's skills row names a prompt file the cutover could not copy", async () => {
  const out = await run({ ...healthy, migration: { complete: false, learned: { remaining: [] }, database: { readable: true, error: null, people: {} }, rules: { copied: [], skipped: [{ file: "profile.md", reason: "rules/profile.md contains an instruction to ignore earlier instructions" }] } } });
  assert.equal(out.status, "fail");
  assert.match(out.reason, /prompt file\(s\) not copied into the owner's rules: profile\.md \(rules\/profile\.md contains/);
});
