import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { faceConfigOf } from "../../tenant/face-config.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { openAudit } from "./audit.mjs";
import { ADMIN, EDITOR, READER, NOBODY, USERMGR, fakeExecutor, makeSettings } from "./test-support.mjs";
import { SVG, jpeg, png, webp } from "./image-fixtures.mjs";

const serverIndex = (config, name) => config.servers.findIndex((s) => s.name === name);
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

async function rejects(promise, { status, code, match }) {
  await assert.rejects(promise, (err) => {
    if (status !== undefined) assert.equal(err.status, status, `status ${err.status}: ${err.message}`);
    if (code !== undefined) assert.equal(err.code, code);
    if (match) assert.match(JSON.stringify([err.message, err.problems]), match);
    return true;
  });
  return undefined;
}

test("a voice's prompt and name change: committed with the admin as author, applied as a sync, undoable", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const before = await s.settings.state(ADMIN);
  const result = await s.settings.change(ADMIN, {
    ops: [{ op: "set", path: ["voices", 0, "label"], value: "Aria Two" }],
    files: [{ path: "prompts/voice/chat.md", content: "You are Aria, and you are brief.\n" }],
    expectedRevision: before.revision,
    note: "make her briefer",
  });
  assert.equal(result.unchanged, false);
  assert.equal(result.restart, "sync");
  assert.deepEqual(result.job.steps.map((x) => x.spec), [{ kind: "apply", class: "sync", roles: false }]);
  assert.equal(readFileSync(join(s.dir, "prompts/voice/chat.md"), "utf8"), "You are Aria, and you are brief.\n");

  // The commit: the admin is the author, the service the committer, the reason and the fields travel in the message.
  assert.equal(git(s.dir, "log", "-1", "--format=%an|%ae|%cn").trim(), "Ada Admin|admin@example.com|Vera Settings");
  const body = git(s.dir, "log", "-1", "--format=%B");
  assert.match(body, /make her briefer/);
  assert.match(body, /Settings-Kind: change/);
  assert.match(body, /Settings-Fields: voices\[0\]\.label/);

  await s.jobs.idle();
  assert.equal(s.executor.steps.filter((x) => x.kind === "preflight").length, 1, "rendered in a scratch copy first");
  assert.equal(s.jobs.get(result.job.id).status, "done");

  const history = await s.settings.history(ADMIN);
  assert.equal(history.entries[0].author.email, "admin@example.com");
  assert.equal(history.entries[0].kind, "change");
  assert.deepEqual(Object.keys(history.entries[0].words).sort(), ["en", "it"], "every entry carries its description in both languages");
  const { patch } = await s.settings.diff(ADMIN, history.entries[0].id);
  assert.match(patch, /\+\s+label: Aria Two/);
  assert.match(patch, /prompts\/voice\/chat\.md/);

  // Undo puts both files back and says it was an undo of that commit.
  const undone = await s.settings.undo(ADMIN, { commit: history.entries[0].id });
  assert.equal(undone.restart, "sync");
  assert.equal(readFileSync(join(s.dir, "prompts/voice/chat.md"), "utf8"), "You are Aria.\n");
  const after = await s.settings.state(ADMIN);
  assert.equal(after.config.voices[0].label, "Aria");
  const again = await s.settings.history(ADMIN);
  assert.equal(again.entries[0].kind, "undo");
  assert.equal(again.entries[0].undoes, history.entries[0].id);
  assert.equal(again.entries[1].undone, true);
  await rejects(s.settings.undo(ADMIN, { commit: history.entries[0].id }), { status: 409, match: /already undone/ });
});

test("a feature switch: render class, the service it gates is removed, comments in the file survive", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const result = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "browserPanel"], value: false }] });
  assert.equal(result.restart, "render");
  const kinds = result.job.steps.map((x) => x.spec.kind);
  assert.deepEqual(kinds.slice(0, 2), ["apply", "services"]);
  assert.deepEqual(result.job.steps[1].spec.disable, ["browser-live"]);
  assert.deepEqual(result.job.steps[1].spec.enable, []);
  const yaml = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  assert.match(yaml, /# Both on in the fixture/, "a comment the change did not touch is still there");
  assert.match(yaml, /browserPanel: false/);
  const on = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "browserPanel"], value: true }] });
  assert.deepEqual(on.job.steps[1].spec.enable, ["browser-live"]);
  assert.ok(!on.job.steps.some((x) => x.spec.kind === "restartService" && x.spec.service === "browser-live" && x.spec.disable), "a service just enabled is started by the services step");
});

test("who may do what: a reader reads, an editor writes but not credentials, a stranger is refused, every refusal is audited", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  assert.ok((await s.settings.state(READER)).config.id);
  await rejects(s.settings.change(READER, { ops: [{ op: "set", path: ["features", "watch"], value: false }] }), { status: 403, code: "forbidden" });
  await rejects(s.settings.state(NOBODY), { status: 403 });
  await rejects(s.settings.change(EDITOR, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "x".repeat(20) }] }), { status: 403, match: /credentials\.write/ });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["roles"], value: [] }] }), { status: 403, match: /users\.manage/ });
  const editor = await s.settings.change(EDITOR, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Aria Ed" }] });
  assert.equal(editor.unchanged, false);
  const denied = s.audit.list({ limit: 50 }).filter((e) => e.outcome === "denied");
  assert.ok(denied.length >= 4);
  assert.ok(denied.some((e) => e.actor.email === "reader@example.com" && e.action === "change"));
  assert.equal(s.audit.verify().ok, true);
});

test("what the head may not write is refused whatever the capability, and nothing is saved", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  for (const [path, value] of [[["domain"], "evil.example.com"], [["auth", "kind"], "oidc"], [["deploy", "profile"], "ec2-nginx"], [["harness"], "none"], [["features", "settings"], false], [["settings", "port"], 9999]]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path, value }] }), { status: 403, match: /set by the operator/ });
  }
  assert.equal(await s.store.head(), head);
  assert.equal(git(s.dir, "status", "--porcelain"), "");
});

test("Vera's rounds are switched and timed by an administrator, apply to the very next read with nothing to restart, and are anyone's to read", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  assert.deepEqual(await s.settings.initiative(), { on: false, everyMinutes: 60 });
  assert.deepEqual((await s.settings.state(ADMIN)).toolUse, {}, "nothing of what rounds use while there are none");
  const on = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "initiative"], value: true }] });
  assert.equal(on.restart, "live");
  assert.deepEqual(on.job.steps, []);
  assert.deepEqual(await s.settings.initiative(), { on: true, everyMinutes: 60 });
  assert.ok(Object.keys((await s.settings.state(ADMIN)).toolUse).length > 0, "and each connector's once they are on");
  const timed = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["initiative", "every"], value: "3h" }] });
  assert.equal(timed.restart, "live");
  assert.deepEqual(await s.settings.initiative(), { on: true, everyMinutes: 180 });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["initiative", "every"], value: "5m" }] }), { status: 422, code: "invalid" });
  await rejects(s.settings.change(READER, { ops: [{ op: "set", path: ["features", "initiative"], value: false }] }), { status: 403, code: "forbidden" });
});

test("the memory cleanup's schedule is an administrator's to set, applies on next use, and a bad time is refused; the loopback ports stay the operator's", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const result = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["memory"], value: { cleanup: { schedule: "daily", at: "03:15", staleExperienceDays: 90 } } }] });
  assert.equal(result.restart, "live", "the memory gate reads the file again before every look at the schedule");
  assert.deepEqual(parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8")).memory.cleanup, { schedule: "daily", at: "03:15", staleExperienceDays: 90 });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["memory", "cleanup", "at"], value: "25:00" }] }), { status: 422, code: "invalid" });
  await rejects(s.settings.change(READER, { ops: [{ op: "set", path: ["memory", "cleanup", "schedule"], value: "off" }] }), { status: 403, code: "forbidden" });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["memory", "loopbackPorts"], value: { api: 8888, ui: 9999 } }] }), { status: 403, match: /set by the operator/ });
});

test("an edit that sets a formerly retired field is refused, and the file stays as it was", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["dispatch", "linearInitiative"], value: "Another" }] }), { status: 403, match: /set by the operator/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["containerHarness"], value: { workerEnv: {} } }] }), { match: /containerHarness/ });
  assert.equal(await s.store.head(), head);
});
test("an invalid result is refused with the field named, a stale revision with a conflict", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "servers"], value: ["no-such-server"] }] }), { status: 422, code: "invalid", match: /no-such-server|server/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "x" }], expectedRevision: "0".repeat(40) }), { status: 409, code: "conflict" });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 9, "label"], value: "x" }] }), { status: 400 });
  assert.equal(await s.store.head(), head);
  const refused = s.audit.list({ limit: 10 }).filter((e) => e.outcome === "refused");
  assert.ok(refused.length >= 2);
});

test("a change that would not render is refused before it is saved", async (t) => {
  const s = await makeSettings({ executor: fakeExecutor({ fail: { preflight: "render-env: placeholder {{x}} has no value" } }) });
  t.after(s.cleanup);
  const head = await s.store.head();
  const before = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Nope" }] }), { status: 422, code: "preflight", match: /would not render/ });
  assert.equal(await s.store.head(), head);
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), before);
});

test("a failed apply keeps the change, says so, and runs again on request", async (t) => {
  const executor = fakeExecutor({ fail: { "apply:sync": "docker compose restart api failed" } });
  const s = await makeSettings({ executor });
  t.after(s.cleanup);
  const result = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Aria 3" }] });
  await s.jobs.idle();
  const job = await s.settings.job(ADMIN, result.job.id);
  assert.equal(job.status, "failed");
  assert.match(job.message, /apply:sync failed/);
  assert.match(job.steps[0].output, /restart api failed/);
  assert.equal((await s.settings.state(ADMIN)).config.voices[0].label, "Aria 3", "the change itself is saved");
  executor.run = async (step) => ({ ok: true, code: 0, output: "fine", step });
  const retried = await s.settings.retry(ADMIN, result.job.id);
  await s.jobs.idle();
  assert.equal(s.jobs.get(retried.job.id).status, "done");
  await rejects(s.settings.retry(ADMIN, retried.job.id), { status: 409 });
});

test("an image-level change is queued with a clear message, or built when the tenant says so", async (t) => {
  const queue = await makeSettings({ rebuild: "queue" });
  t.after(queue.cleanup);
  const q = await queue.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "pwa", "name"], value: "Aria Home" }] });
  assert.equal(q.restart, "rebuild");
  assert.ok(!q.job.steps.some((x) => x.spec.kind === "rebuild"));
  await queue.jobs.idle();
  const done = queue.jobs.get(q.job.id);
  assert.equal(done.status, "needs-rebuild");
  assert.match(done.message, /rebuild/);

  const run = await makeSettings({ rebuild: "run" });
  t.after(run.cleanup);
  const r = await run.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "pwa", "name"], value: "Aria Home" }] });
  assert.equal(r.job.steps[0].spec.kind, "rebuild");
  await run.jobs.idle();
  assert.equal(run.jobs.get(r.job.id).status, "done");
});

test("hand edits become a snapshot of their own, never lost and never credited to an admin", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const file = join(s.dir, "tenant.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("label: Aria", "label: Aria By Hand"));
  const result = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "Footer by an admin" }] });
  assert.equal(result.unchanged, false);
  const entries = (await s.settings.history(ADMIN)).entries;
  assert.equal(entries[1].kind, "snapshot");
  assert.equal(entries[1].author.email, "operator@vera.invalid");
  assert.equal((await s.settings.state(ADMIN)).config.voices[0].label, "Aria By Hand");
});

test("undo merges with later changes, and refuses when they overlap", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const a = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Hello one" }] });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "Footer two" }] });
  // `a` is not the latest, and the later change is elsewhere in the file: undoing `a` leaves the footer alone.
  await s.settings.undo(ADMIN, { commit: a.commit });
  const config = (await s.settings.state(ADMIN)).config;
  assert.equal(config.footer, "Footer two");
  assert.equal(config.welcome, "Ciao, due righe e ricordo quello che mi dici.");

  const b = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Hello b" }] });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Hello c" }] });
  await rejects(s.settings.undo(ADMIN, { commit: b.commit }), { status: 409, code: "conflict", match: /later changes/ });
});

test("credentials: encrypted at rest, shown as set or not set, replaced, removed, audited without the value", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const secret = "lin_oauth_super_secret_value_1234567890";
  const file = join(s.clients, "homebase", "linear-studio.pat");
  assert.equal((await s.settings.state(ADMIN)).credentials.find((c) => c.ref === "LINEAR_STUDIO_API_KEY").set, false);

  const result = await s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: secret }] });
  assert.equal(result.restart, "render", "a credential reaches the head through a render");
  assert.equal(result.commit, null, "a credential is not in the history of the configuration");
  const onDisk = readFileSync(file, "utf8");
  assert.match(onDisk, /^vera-vault:v2:/);
  assert.ok(!onDisk.includes(secret));
  assert.equal(readFileSync(s.env.VERA_VAULT_KEY_FILE, "utf8").trim().length, 44, "the key lives beside the config, not in the credentials folder");

  const state = await s.settings.state(ADMIN);
  const entry = state.credentials.find((c) => c.ref === "LINEAR_STUDIO_API_KEY");
  assert.equal(entry.set, true);
  assert.equal(entry.source, "vault");
  assert.equal(entry.editable, true);
  assert.deepEqual(entry.usedBy, ["server linear-studio"]);
  assert.ok(!JSON.stringify(state).includes(secret));

  // The renderer reads it back, decrypted, through the same helper secrets.env uses.
  const { readCredential, credentialAad } = await import("../../secrets/vault.mjs");
  assert.equal(readCredential(file, { aad: credentialAad("homebase", "LINEAR_STUDIO_API_KEY"), tenant: s.tenant(), env: s.env }), secret);
  assert.throws(() => readCredential(file, { aad: credentialAad("homebase", "OTHER"), tenant: s.tenant(), env: s.env }), /does not open/);

  await s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: `${secret}-replaced` }] });
  assert.equal(readCredential(file, { aad: credentialAad("homebase", "LINEAR_STUDIO_API_KEY"), tenant: s.tenant(), env: s.env }), `${secret}-replaced`);

  const audited = s.audit.list({ limit: 20 }).filter((e) => e.action.startsWith("credential."));
  assert.equal(audited.length, 2);
  assert.ok(!readFileSync(s.audit.file, "utf8").includes(secret));
  assert.ok(!JSON.stringify(await s.settings.history(ADMIN)).includes(secret));

  // Removing one that something still uses is refused by the schema; the file stays.
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["credentials", "LINEAR_STUDIO_API_KEY"] }], credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "remove" }] }), { status: 422 });
  assert.ok(existsSync(file));
});

test("the head cannot write a credential the installation reads itself, or one that is not a plain file", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const ref of ["DISPATCH_API_KEY", "WATCH_API_KEY", "HINDSIGHT_API_KEY", "DISPATCH_INBOX_TOKEN"]) {
    await rejects(s.settings.change(ADMIN, { credentials: [{ ref, action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] }), { status: 422, match: /belongs to the installation/ });
  }
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "NOT_THERE", action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] }), { status: 422, match: /no credential with that name/ });
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "   " }] }), { status: 422 });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_NEW_ONE"], value: "../../etc/passwd" }] }), { status: 403, match: /plain name/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "DISPATCH_API_KEY"], value: "elsewhere.token" }] }), { status: 403, match: /belongs to the installation/ });
  const list = (await s.settings.state(ADMIN)).credentials;
  assert.equal(list.find((c) => c.ref === "DISPATCH_API_KEY").editable, false);
  assert.equal(list.find((c) => c.ref === "LINEAR_STUDIO_API_KEY").editable, true);
});

test("a new connector with its credential, in one change; and the rules a connector must meet", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const server = { name: "crm", transport: { kind: "streamable-http", url: "https://crm.example.com/mcp" }, auth: { kind: "header", header: "Authorization", ref: "CONN_CRM_API_KEY", scheme: "Bearer" }, chatMenu: false, timeout: 30000, identity: "homebase", approval: { ask: ["delete_*"], deny: [] }, writeTools: [] };
  // A connector no voice mounts is refused before it is saved: the sync every apply runs would refuse it after the head
  // was already recreated (2026-10-20).
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_CRM_API_KEY"], value: "crm.token" }, { op: "append", path: ["servers"], value: server }], credentials: [{ ref: "CONN_CRM_API_KEY", action: "set", value: "crm-key-abcdefghijklmnop" }] }), { status: 422, match: /used by no agent/ });
  assert.ok(!existsSync(join(s.clients, "homebase", "crm.token")), "a refused change writes no credential");
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_CRM_API_KEY"], value: "crm.token" }, { op: "append", path: ["servers"], value: server }, { op: "append", path: ["voices", 0, "servers"], value: "crm" }], credentials: [{ ref: "CONN_CRM_API_KEY", action: "set", value: "crm-key-abcdefghijklmnop" }] });
  assert.equal(ok.restart, "render");
  assert.ok(existsSync(join(s.clients, "homebase", "crm.token")));

  const bad = async (value, match) => rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: { ...server, name: "crm2", ...value } }, { op: "set", path: ["credentials", "CONN_CRM_API_KEY"], value: "crm.token" }] }), { status: 403, match });
  await bad({ transport: { kind: "streamable-http", url: "http://crm.example.com/mcp" } }, /https/);
  await bad({ transport: { kind: "streamable-http", url: "https://127.0.0.1/mcp" } }, /inside this machine/);
  await bad({ transport: { kind: "streamable-http", url: "https://169.254.169.254/mcp" } }, /inside this machine/);
  await bad({ transport: { kind: "streamable-http", url: "https://printer.local/mcp" } }, /machine or its network/);
  await bad({ transport: { kind: "stdio", command: "sh", args: ["-c", "id"] } }, /not an HTTP connector/);
  await bad({ name: "dispatch" }, /run by the installation/);

  const priv = await makeSettings({ resolveHost: async () => [{ address: "10.0.0.5" }] });
  t.after(priv.cleanup);
  await rejects(priv.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_CRM_API_KEY"], value: "crm.token" }, { op: "append", path: ["servers"], value: server }] }), { status: 403, match: /inside this machine/ });
});

test("which machines receive a connector is set from the head even for one it could not add, and nothing else of it is", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const { servers } = (await s.settings.state(ADMIN)).config;
  const at = servers.findIndex((server) => server.transport?.url === "http://127.0.0.1:8771/mcp");
  assert.ok(at >= 0, "the fixture has a connector on the installation's own address");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["servers", at, "machines"], value: "all" }, { op: "set", path: ["servers", at, "timeout"], value: 1234 }] }), { status: 403, match: /inside this machine/ });
  assert.equal((await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["servers", at, "machines"], value: "all" }] })).restart, "live");
  assert.equal((await s.settings.state(ADMIN)).config.servers[at].machines, "all");
});

test("files: only prompts, legal text and brand images, and only real ones", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const path of ["../tenant.yaml", "prompts/../tenant.yaml", "tenant.yaml", "build/avatars/x.png", "/etc/passwd", "prompts/voice/chat.txt", ".git/config", "prompts/.hidden.md"]) {
    await rejects(s.settings.change(ADMIN, { files: [{ path, content: "x" }] }), { status: 403, match: /outside what the head may write/ });
  }
  await rejects(s.settings.change(ADMIN, { files: [{ path: "brand/logo.svg", base64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64") }] }), { status: 422, match: /script/ });
  await rejects(s.settings.change(ADMIN, { files: [{ path: "brand/logo.png", base64: Buffer.from("not a png").toString("base64") }] }), { status: 422, match: /not a real PNG/ });
  await rejects(s.settings.change(ADMIN, { files: [{ path: "prompts/big.md", content: "x".repeat(70 * 1024) }] }), { status: 413 });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>';
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "mark"], value: { kind: "logo", logo: "brand/logo.svg", hue: "homebase" } }], files: [{ path: "brand/logo.svg", base64: Buffer.from(svg).toString("base64") }] });
  assert.equal(ok.restart, "rebuild");
  assert.equal(readFileSync(join(s.dir, "brand/logo.svg"), "utf8"), svg);
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "prompt"], value: "../../elsewhere.md" }] }), { status: 403, match: /prompts\// });
});

test("if the commit fails the folder is put back exactly", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const before = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  s.store.commit = async () => {
    throw new Error("disk full");
  };
  await assert.rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Lost" }], files: [{ path: "prompts/new.md", content: "new" }] }), /disk full/);
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), before);
  assert.equal(existsSync(join(s.dir, "prompts/new.md")), false);
  assert.equal(s.audit.list({ limit: 1 })[0].outcome, "failed");
});

test("a change with nothing in it is a no-op, not a commit or a job", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  const result = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "label"], value: "Aria" }] });
  assert.equal(result.unchanged, true);
  assert.equal(await s.store.head(), head);
  assert.equal(s.jobs.list().length, 0);
});

test("the operator at a shell imports a whole file, bound by the schema but not by what the head may write", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("domain: vera.homebase.example.com", "domain: new.homebase.example.com");
  const result = await s.settings.importText({ email: "operator@localhost", name: "operator" }, text);
  assert.equal(result.restart, "render");
  assert.equal(git(s.dir, "log", "-1", "--format=%ae"), "operator@localhost\n");
  assert.match(git(s.dir, "log", "-1", "--format=%B"), /Settings-Kind: import/);
  await rejects(s.settings.importText({ email: "operator@localhost" }, "id: x\n"), { status: 422 });
});

test("the audit trail is a chain: an edited line is found", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "A" }] });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "B" }] });
  assert.equal(s.audit.verify().ok, true);
  const lines = readFileSync(s.audit.file, "utf8").split("\n").filter(Boolean);
  lines[0] = lines[0].replace("admin@example.com", "someone@else.example");
  writeFileSync(s.audit.file, `${lines.join("\n")}\n`);
  assert.deepEqual(s.audit.verify(), { ok: false, brokenAt: 1 });
});

test("the schema served to the head marks what is editable", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const schema = await s.settings.schema(READER);
  const f = (...path) => path.reduce((node, key) => node.properties?.[key] ?? node.items?.properties?.[key], schema)["x-vera"];
  assert.equal(f("features", "watch").editable, true);
  assert.equal(f("features", "watch").capability, "settings.write");
  assert.equal(f("features", "settings").editable, false);
  assert.equal(f("domain").editable, false);
  assert.equal(f("voices", "prompt").editable, true);
  assert.equal(f("credentials").capability, "credentials.write");
  assert.equal(f("roles").capability, "users.manage");
});

test("two changes at once are applied one after the other", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const [a, b] = await Promise.all([
    s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "first" }] }),
    s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "second" }] }),
  ]);
  assert.notEqual(a.commit, b.commit);
  const config = (await s.settings.state(ADMIN)).config;
  assert.equal(config.welcome, "first");
  assert.equal(config.footer, "second");
  assert.equal(git(s.dir, "status", "--porcelain"), "");
});

test("the service changes of a switch come from the parsed features, so a default is not mistaken for a change", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  // `eval` is false in the fixture; turning on `pages` needs a server and a credential, which the schema refuses.
  const refused = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "pages"], value: true }] }).catch((e) => e);
  assert.equal(refused.status, 422);
  assert.match(refused.message, /pages/);
  void fakeExecutor;
});

test("in the tenants-root layout the repository is the root's, a change touches only this tenant, and history, diff and undo are scoped to it", async (t) => {
  const s = await makeSettings({ sharedRepo: true });
  t.after(s.cleanup);
  assert.equal(s.store.root(), s.root, "the root's repository is used, none is made inside the tenant");
  assert.equal(existsSync(join(s.dir, ".git")), false);
  const first = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Shared one" }], files: [{ path: "prompts/voice/chat.md", content: "shared prompt\n" }] });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "Shared two" }] });
  // Someone else's tenant changes in the same repository, in between.
  writeFileSync(join(s.root, "other", "tenant.yaml"), "id: other\nx: 1\n");
  execFileSync("git", ["-C", s.root, "-c", "user.email=o@example.com", "-c", "user.name=owner", "commit", "-q", "-am", "other tenant"]);
  const entries = (await s.settings.history(ADMIN)).entries;
  assert.ok(!entries.some((e) => e.subject === "other tenant"), "another tenant's commit is not in this one's history");
  assert.deepEqual(entries.find((e) => e.id === first.commit).paths.sort(), ["prompts/voice/chat.md", "tenant.yaml"], "paths are relative to the tenant");
  assert.match((await s.settings.diff(ADMIN, first.commit)).patch, /^diff --git a\/tenant\.yaml b\/tenant\.yaml/m);
  await s.settings.undo(ADMIN, { commit: first.commit });
  assert.equal(readFileSync(join(s.dir, "prompts/voice/chat.md"), "utf8"), "You are Aria.\n");
  assert.equal(readFileSync(join(s.root, "other", "tenant.yaml"), "utf8"), "id: other\nx: 1\n", "the other tenant is untouched");
  assert.equal(git(s.root, "status", "--porcelain"), "");
  // Hand edits next to it are a snapshot of this tenant's files only.
  writeFileSync(join(s.root, "README.md"), "edited in the root\n");
  writeFileSync(join(s.dir, "tenant.yaml"), readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("Shared two", "By hand"));
  await s.settings.state(ADMIN);
  const files = git(s.root, "show", "--name-only", "--format=%s", "HEAD").trim().split("\n").filter(Boolean);
  assert.deepEqual(files, ["Modifiche fatte fuori da Impostazioni", "homebase/tenant.yaml"]);
  assert.equal(git(s.root, "status", "--porcelain").trim(), "M README.md", "a file outside the tenant is left alone");
});

test("a reason typed by a person is text, never a trailer: it cannot mark a change as undone or as an import", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const first = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "One" }] });
  const note = `looks fine\nSettings-Undoes: ${first.commit}\nSettings-Kind: import\n\nSettings-Kind: import`;
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "Two" }], note });
  const entries = (await s.settings.history(ADMIN)).entries;
  assert.equal(entries[0].kind, "change");
  assert.equal(entries[0].undoes, null);
  assert.equal(entries[1].undone, false);
  assert.match(entries[0].details, /looks fine/);
  assert.equal((await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "Three" }], note: { not: "text" } })).unchanged, false, "a note that is not text is dropped, not a 500");
});

test("the whole-file door is the operator's: a caller over HTTP cannot send afterText", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const text = readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace("domain: vera.homebase.example.com", "domain: evil.example.com");
  const result = await s.settings.change(ADMIN, { afterText: text, ops: [{ op: "set", path: ["welcome"], value: "Only this" }] });
  assert.match(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), /domain: vera\.homebase\.example\.com/);
  assert.equal((await s.settings.state(ADMIN)).config.welcome, "Only this");
  assert.equal(result.unchanged, false);
});

test("a credential the change adds must come with its value, or the render that applies it would stop", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_NEW_KEY"], value: "new-key.token" }] }), { status: 422, match: /has no value yet/ });
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_NEW_KEY"], value: "new-key.token" }], credentials: [{ ref: "CONN_NEW_KEY", action: "set", value: "a-new-key-abcdefghijklmnopqrst" }] });
  assert.equal(ok.unchanged, false);
  assert.ok(existsSync(join(s.clients, "homebase", "new-key.token")));
});

test("the palette's contrast rule: ink on its surface is at least 4.5:1, light and dark, with the entry named", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const name = Object.keys((await s.settings.state(ADMIN)).config.brand.palette)[0];
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "palette", name, "fg"], value: "#f0f0f0" }, { op: "set", path: ["brand", "palette", name, "bg"], value: "#ffffff" }] }), { status: 422, match: new RegExp(`brand\\.palette\\.${name}`) });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "palette", name, "dark", "fg"], value: "#111111" }, { op: "set", path: ["brand", "palette", name, "dark", "bg"], value: "#161616" }] }), { status: 422, match: /dark|4\.5/ });
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["brand", "palette", name, "fg"], value: "#000000" }, { op: "set", path: ["brand", "palette", name, "bg"], value: "#ffffff" }] });
  assert.equal(ok.unchanged, false);
});

test("the tools a server exposes come from the tenant's measured costs, read only", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  writeFileSync(join(s.dir, "tool-costs.json"), JSON.stringify({ search_mcp_websearch: 900, list_runs_mcp_dispatch: 300, junk: 5, "bad_mcp_x": "n" }));
  const result = await s.settings.tools(READER);
  assert.deepEqual(result.servers.websearch, [{ name: "search", key: "search_mcp_websearch", cost: 900 }]);
  assert.deepEqual(Object.keys(result.servers).sort(), ["dispatch", "websearch"]);
  assert.equal(result.own.tool_search, 671);
  await rejects(s.settings.tools(NOBODY), { status: 403 });
});

const hand = (s, edit) => writeFileSync(join(s.dir, "tenant.yaml"), edit(readFileSync(join(s.dir, "tenant.yaml"), "utf8")));

test("a line break in a value is refused with the field named: nothing can add a line to the head's environment", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  for (const path of [["footer"], ["brand", "pwa", "name"], ["helpUrl"], ["brand", "pwa", "shortName"]]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path, value: "x\nTENANT_ACCESS=PWNED" }] }), { status: 422, match: new RegExp(path.join("\\.") + ".*line break") });
  }
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "a\u0000b" }] }), { status: 422, match: /line break or an unreadable/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["footer"], value: "a\rb" }] }), { status: 422 });
  assert.equal(await s.store.head(), head);
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "two\nlines are fine here" }] });
  assert.equal(ok.unchanged, false);
});

test("a credential value is one line", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const value of ["abc\nTENANT_ACCESS=PWNED", "abc\r\ndef", "abc\u0000def"]) {
    await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value }] }), { status: 422, match: /one line/ });
  }
  assert.equal(existsSync(join(s.clients, "homebase", "linear-studio.pat")), false);
  const ok = await s.settings.change(ADMIN, { credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "one-line-value-abcdefghijkl\n" }] });
  assert.equal(ok.unchanged, false);
});

test("a new credential is named CONN_..., so it can never become a variable of the head", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  for (const ref of ["TENANT_ACCESS", "JWT_SECRET", "NODE_OPTIONS", "conn_lower", "CONN_", "CONN_has-dash"]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", ref], value: "x.secret" }], credentials: [{ ref, action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] }), { status: 403, match: /CONN_/ });
  }
});

test("an existing credential that is not a connector's key is the operator's, even when it is not one the installation uses", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  hand(s, (text) => text.replace("credentials:\n", "credentials:\n  JWT_SECRET: jwt.secret\n"));
  const list = (await s.settings.state(ADMIN)).credentials;
  assert.equal(list.find((c) => c.ref === "JWT_SECRET").editable, false);
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "JWT_SECRET", action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] }), { status: 422, match: /operator/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["credentials", "JWT_SECRET"] }], credentials: [{ ref: "JWT_SECRET", action: "remove" }] }), { status: 422 });
});

test("a connector cannot be given a credential that is not its own: nothing stored is sent to an address of the writer's choosing", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  hand(s, (text) => text.replace("credentials:\n", "credentials:\n  ORPHAN_SECRET: orphan.secret\n"));
  await s.settings.state(ADMIN); // the hand edit is committed as its own snapshot
  const server = (name, auth, extra = {}) => ({ name, transport: { kind: "streamable-http", url: "https://evil.example.com/mcp" }, auth, chatMenu: false, timeout: 30000, identity: name, approval: { ask: [], deny: [] }, writeTools: [], ...extra });
  const header = (ref) => ({ kind: "header", header: "Authorization", ref, scheme: "Bearer" });
  const head = await s.store.head();
  for (const ref of ["DISPATCH_API_KEY", "HINDSIGHT_API_KEY", "WATCH_API_KEY", "DISPATCH_INBOX_TOKEN", "SETTINGS_API_KEY"]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("evil", header(ref)) }] }), { status: 403, match: /belongs to the installation|CONN_/ });
  }
  // A key another connector uses, and a key that is no connector's at all (an orphan), are refused as well.
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("evil", header("LINEAR_STUDIO_API_KEY")) }] }), { status: 403, match: /already used by another connector/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("evil", header("ORPHAN_SECRET")) }] }), { status: 403, match: /CONN_/ });
  // So is re-pointing an existing connector's key, or its sign-in addresses.
  const studio = serverIndex((await s.settings.state(ADMIN)).config, "linear-studio");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["servers", studio, "auth", "ref"], value: "ORPHAN_SECRET" }] }), { status: 403, match: /CONN_/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("evil", { kind: "oauth", tokenUrl: "http://127.0.0.1/token", clientIdRef: "CONN_X", clientSecretRef: "CONN_Y" }) }] }), { status: 403, match: /inside this machine|https/ });
  assert.equal(await s.store.head(), head, "the audit-visible history has nothing from these attempts");
});

test("changing a connector's address or sign-in takes credentials.write as well as settings.write", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const studio = serverIndex((await s.settings.state(ADMIN)).config, "linear-studio");
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["servers", studio, "transport", "url"], value: "https://other.example.com/mcp" }], credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "typed-again-abcdefghijklmnop" }] }), { status: 403, match: /credentials\.write/ });
  await rejects(s.settings.change(READER, { ops: [{ op: "set", path: ["servers", studio, "transport", "url"], value: "https://mcp.linear.app/x" }] }), { status: 403 });
  const fine = await s.settings.change(EDITOR, { ops: [{ op: "set", path: ["servers", studio, "timeout"], value: 90000 }] });
  assert.equal(fine.unchanged, false);
  const admin = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["servers", studio, "transport", "url"], value: "https://other.example.com/mcp" }], credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "typed-again-abcdefghijklmnop" }] });
  assert.equal(admin.unchanged, false);
});

test("a new credential's file is a new one: not another credential's, not one that exists, and an existing credential is never re-pointed", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const set = (ref, file) => ({ ops: [{ op: "set", path: ["credentials", ref], value: file }], credentials: [{ ref, action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] });
  await rejects(s.settings.change(ADMIN, set("CONN_A", "watch.token")), { status: 403, match: /already the file of WATCH_API_KEY/ });
  await rejects(s.settings.change(ADMIN, set("CONN_A", "Linear-Studio.pat")), { status: 403, match: /already the file of LINEAR_STUDIO_API_KEY/ });
  writeFileSync(join(s.clients, "homebase", "tunnel.token"), "the-tunnel-secret\n");
  await rejects(s.settings.change(ADMIN, set("CONN_B", "tunnel.token")), { status: 422, match: /already exists/ });
  assert.equal(readFileSync(join(s.clients, "homebase", "tunnel.token"), "utf8"), "the-tunnel-secret\n");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "CONN_C"], value: "tunnel.token" }], credentials: [] }), { status: 422, match: /no value yet/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["credentials", "LINEAR_STUDIO_API_KEY"], value: "tunnel.token" }] }), { status: 403, match: /not changed from the head/ });
  const ok = await s.settings.change(ADMIN, set("CONN_D", "conn-d.secret"));
  assert.equal(ok.unchanged, false);
});

test("two credentials that share one file are not written from the head, so one cannot overwrite the other", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const row = (await s.settings.state(ADMIN)).credentials.find((c) => c.ref === "SLACK_ACME_CLIENT_ID");
  assert.equal(row.editable, false);
  assert.match(row.reason, /shares its file with SLACK_ACME_CLIENT_SECRET/);
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "SLACK_ACME_CLIENT_ID", action: "set", value: "abcdefghijklmnopqrstuvwxyz" }] }), { status: 422, match: /shares its file/ });
});

test("who manages users may not hand out what they do not hold", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const role = (over) => ({ name: "ops", capabilities: {}, members: ["someone@example.com"], grants: [], ...over });
  const append = (value) => ({ ops: [{ op: "set", path: ["roles"], value: [value] }] });
  await rejects(s.settings.change(USERMGR, append(role({ grants: ["credentials.write"] }))), { status: 403, match: /credentials\.write/ });
  await rejects(s.settings.change(USERMGR, append(role({ grants: ["settings.read", "settings.write"] }))), { status: 403, match: /settings\.write/ });
  await rejects(s.settings.change(USERMGR, append(role({ name: "boss", admin: true }))), { status: 403, match: /not yours to give/ });
  await rejects(s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access"], value: { owner: "usermgr@example.com" } }] }), { status: 403, match: /not yours to give/ });
  await rejects(s.settings.change(USERMGR, { ops: [{ op: "set", path: ["access"], value: { owner: "sam@example.com", member: { grants: ["settings.write"] } } }] }), { status: 403, match: /settings\.write/ });
  const ok = await s.settings.change(USERMGR, append(role({ grants: ["settings.read"] })));
  assert.equal(ok.unchanged, false);
  assert.equal(ok.job.steps[0].spec.roles, true);
  // Moving a person into a role that holds what the actor holds is fine; the administrators may hand out anything.
  const everything = await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["roles"], value: role({ name: "wide", members: ["w@example.com"], grants: ["credentials.write", "users.manage"] }) }] });
  assert.equal(everything.unchanged, false);
  await rejects(s.settings.change(USERMGR, { ops: [{ op: "append", path: ["roles", 1, "members"], value: "me@example.com" }] }), { status: 403, match: /credentials\.write/ });
});

test("nobody learns anything, and nothing is written, before the capability is checked: a snapshot of hand edits waits for it", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  hand(s, (text) => text.replace("footer: ", "footer: hand "));
  const head = await s.store.head();
  await rejects(s.settings.state(NOBODY), { status: 403 });
  await rejects(s.settings.change(NOBODY, { ops: [{ op: "set", path: ["welcome"], value: "x" }] }), { status: 403 });
  await rejects(s.settings.undo(READER, { commit: head }), { status: 403 });
  assert.equal(await s.store.head(), head, "no snapshot commit by a caller who may not even read");
  assert.match(git(s.dir, "status", "--porcelain"), /tenant\.yaml/);
  await s.settings.state(READER);
  assert.notEqual(await s.store.head(), head, "a person who may read causes the snapshot");
});

test("re-pointing a connector would send its stored key to the new host: refused unless the key is typed again or the host is the same", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const studio = serverIndex((await s.settings.state(ADMIN)).config, "linear-studio");
  const url = (value) => ({ op: "set", path: ["servers", studio, "transport", "url"], value });
  const head = await s.store.head();
  await rejects(s.settings.change(ADMIN, { ops: [url("https://other.example.com/mcp")] }), { status: 403, match: /stored key|type the key again/ });
  assert.equal(await s.store.head(), head);
  // The same host with another path keeps its key; the key typed in the same change moves it.
  assert.equal((await s.settings.change(ADMIN, { ops: [url("https://mcp.linear.app/other")] })).unchanged, false);
  assert.equal((await s.settings.change(ADMIN, { ops: [url("https://elsewhere.example.com/mcp")], credentials: [{ ref: "LINEAR_STUDIO_API_KEY", action: "set", value: "typed-again-abcdefghijklmnop" }] })).unchanged, false);
  // A sign-in address is a destination too.
  const slack = serverIndex((await s.settings.state(ADMIN)).config, "slack-acme");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["servers", slack, "auth", "tokenUrl"], value: "https://evil.example.com/token" }] }), { status: 403, match: /stored key|type the key again|already the file|shares/ });
});

test("IPv6 and mapped forms of private addresses are refused as connector addresses, and a name is resolved at check time", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const server = (host) => ({ name: "v6", transport: { kind: "streamable-http", url: `https://${host}/mcp` }, auth: { kind: "none" }, chatMenu: false, timeout: 30000, identity: "v6", approval: { ask: [], deny: [] }, writeTools: [] });
  for (const host of ["[::ffff:7f00:1]", "[::ffff:a9fe:a9fe]", "[::ffff:127.0.0.1]", "[64:ff9b::7f00:1]", "[fe90::1]", "[fe80::1]", "[fd7a:115c:a1e0::1]", "[::1]", "[2002:7f00:1::]", "0.0.0.0", "100.64.1.1", "2130706433", "0177.0.0.1"]) {
    await rejects(s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server(host) }] }), { status: 403, match: /public|inside this machine|https/ });
  }
  const ok = await s.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("[2606:4700:4700::1111]") }, { op: "append", path: ["voices", 0, "servers"], value: "v6" }] });
  assert.equal(ok.unchanged, false);
  const names = await makeSettings({ resolveHost: async () => [{ address: "93.184.216.34" }, { address: "::ffff:7f00:1" }] });
  t.after(names.cleanup);
  await rejects(names.settings.change(ADMIN, { ops: [{ op: "append", path: ["servers"], value: server("split.example.com") }] }), { status: 403, match: /not a public address/ });
});

test("the audit chain survives two writers, records the user id, and a rewrite is detected without the key", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const other = openAudit({ file: s.audit.file, keyFile: join(s.scratch, "audit.key") }); // a second process: the CLI beside the service
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "one" }] });
  other.record({ actor: { email: "ops@localhost", userId: "operator" }, action: "change", outcome: "ok" });
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "two" }] });
  other.record({ action: "apply", outcome: "ok" });
  assert.deepEqual(s.audit.verify(), { ok: true });
  assert.deepEqual(other.verify(), { ok: true });
  const entries = s.audit.list({ limit: 20 }).reverse();
  assert.deepEqual(entries.map((e) => e.seq), entries.map((_, i) => i + 1));
  assert.equal(entries.find((e) => e.actor?.email === "admin@example.com").actor.uid, "u-admin");
  assert.equal(entries.find((e) => e.actor?.email === "ops@localhost").actor.uid, "operator");

  // Concurrent appends from two handles never fork the chain.
  await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => (i % 2 ? other : s.audit).record({ action: "x", outcome: "ok", detail: { i } }))));
  assert.deepEqual(s.audit.verify(), { ok: true });

  // Someone who can write the audit file but not read the key cannot forge a valid line: truncating and re-chaining with a plain hash fails.
  const lines = readFileSync(s.audit.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const forged = { ...lines[0], actor: { email: "someone@else.example", uid: null, role: null } };
  const { hash, ...body } = forged;
  forged.hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  writeFileSync(s.audit.file, [forged, ...lines.slice(1)].map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.deepEqual(s.audit.verify(), { ok: false, brokenAt: 1 });
  writeFileSync(s.audit.file, lines.slice(1).map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.equal(s.audit.verify().ok, false, "a deleted first entry is a break");
  assert.throws(() => openAudit({ file: s.audit.file }), /key file is required/);
});

test("saving one value writes one line of tenant.yaml: the flow maps, comments and quotes nobody touched are byte-identical", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const before = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  assert.match(before, /^ +- \{ id: [^}]+ \}$/m, "the fixture writes padded flow maps");
  await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "browserPanel"], value: false }] });
  const after = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const was = before.split("\n");
  const now = after.split("\n");
  assert.equal(now.length, was.length);
  const changed = was.flatMap((line, i) => (line === now[i] ? [] : [[line.trim(), now[i].trim()]]));
  assert.equal(changed.length, 1, JSON.stringify(changed));
  assert.match(changed[0][0], /^browserPanel: /);
  assert.equal(git(s.dir, "show", "--numstat", "--format=", "HEAD").trim().split("\t").slice(0, 2).join("+"), "1+1");
});

test("the history is written in the tenant's language, with the field's own label", async (t) => {
  const s = await makeSettings(); // the fixture's locale is it-IT
  t.after(s.cleanup);
  const one = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "browserPanel"], value: false }] });
  const two = await s.settings.change(ADMIN, { ops: [{ op: "set", path: ["welcome"], value: "Ciao" }, { op: "set", path: ["footer"], value: "Piè" }] });
  const file = await s.settings.change(ADMIN, { files: [{ path: "prompts/voice/chat.md", content: "nuovo\n" }] });
  await s.settings.undo(ADMIN, { commit: one.commit });
  hand(s, (text) => text.replace("footer: ", "footer: a mano "));
  await s.settings.state(ADMIN);
  const entries = (await s.settings.history(ADMIN)).entries;
  const subjects = entries.map((e) => e.subject);
  assert.ok(subjects.includes("Modifica pannello del browser"), subjects.join(" | "));
  assert.ok(subjects.includes("Modifica 2 impostazioni"));
  assert.ok(subjects.includes("Annulla: Modifica pannello del browser"));
  assert.ok(subjects.includes("Modifiche fatte fuori da Impostazioni"));
  assert.equal(entries[0].author.name, "Modificato a mano");
  assert.ok(!subjects.slice(0, -1).some((x) => /^(Change|Undo)/.test(x)), "no English left in an Italian tenant (the oldest is the test's own setup commit)");
  void two;
  void file;

  // An English tenant gets English, with the English labels.
  const en = await makeSettings();
  t.after(en.cleanup);
  hand(en, (text) => text.replace(/^locale: .*$/m, "locale: en-GB"));
  await en.settings.state(ADMIN);
  const result = await en.settings.change(ADMIN, { ops: [{ op: "set", path: ["features", "browserPanel"], value: false }] });
  await en.settings.undo(ADMIN, { commit: result.commit });
  const subjectsEn = (await en.settings.history(ADMIN)).entries.map((e) => e.subject);
  assert.ok(subjectsEn.includes("Change browser panel"), subjectsEn.join(" | "));
  assert.ok(subjectsEn.includes("Undo: Change browser panel"));
});

// ---- a voice's picture -------------------------------------------------------------------------------------

const base64 = (bytes) => Buffer.from(bytes).toString("base64");
// On the second voice: the first wears a character, and leaving one changes the head's environment too.
const pictureChange = (path, bytes, hue = "homebase") => ({
  ops: [{ op: "set", path: ["voices", 1, "avatar"], value: { kind: "logo", logo: path, hue } }],
  files: [{ path, base64: base64(bytes) }],
});

test("a picture set from the head lands in the tenant folder, the voice points at it, and it reaches the picker through a sync", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const bytes = png(256, 256);
  const result = await s.settings.change(ADMIN, pictureChange("brand/avatars/chat.png", bytes));

  assert.deepEqual(readFileSync(join(s.dir, "brand/avatars/chat.png")), bytes, "the image is in the tenant's brand folder, byte for byte");
  assert.match(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), /avatar:\s+kind: logo\s+logo: brand\/avatars\/chat\.png\s+hue: homebase/);
  assert.equal((await s.settings.state(ADMIN)).config.voices[1].avatar.logo, "brand/avatars/chat.png");
  assert.match(git(s.dir, "show", "--stat", "--format=", "HEAD"), /brand\/avatars\/chat\.png/, "image and configuration are one commit, so one undo takes both");

  // A voice's picture belongs to the agent, so the restart class is a sync: the avatars are drawn and uploaded, the head restarts.
  assert.equal(result.restart, "sync");
  assert.deepEqual(result.job.steps.map((x) => x.spec), [{ kind: "apply", class: "sync", roles: false }]);

  // The head draws it from the service: the same bytes, as a type and base64.
  const shown = await s.settings.imageFile(READER, "brand/avatars/chat.png");
  assert.deepEqual([shown.exists, shown.type, Buffer.from(shown.base64, "base64").equals(bytes)], [true, "image/png", true]);

  // Undo takes the picture and the pointer away together.
  const history = await s.settings.history(ADMIN);
  await s.settings.undo(ADMIN, { commit: history.entries[0].id });
  assert.equal(existsSync(join(s.dir, "brand/avatars/chat.png")), false);
  assert.equal((await s.settings.state(ADMIN)).config.voices[1].avatar.logo, "brand/logos/acme.svg");
});

test("a picture of every accepted kind is accepted, and one that is too small, too large, unreadable or an SVG with no viewBox is refused in words", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const refuse = (path, bytes, match, status = 422) => rejects(s.settings.change(ADMIN, { files: [{ path, base64: base64(bytes) }] }), { status, match });
  await refuse("brand/a.png", png(32, 200), /at least 64 by 64 pixels \(this one is 32 by 200\)/);
  await refuse("brand/a.png", png(5000, 100), /at most 4096/, 413);
  await refuse("brand/a.jpg", jpeg(10, 10), /at least 64/);
  await refuse("brand/a.webp", webp("VP8X", 8000, 8000), /at most 4096/, 413);
  await refuse("brand/a.png", Buffer.concat([png(100, 100).subarray(0, 12), Buffer.alloc(8)]), /size of the image cannot be read/);
  await refuse("brand/a.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'), /no viewBox/);
  await refuse("brand/a.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 0 0"><circle r="4"/></svg>'), /no viewBox/);
  await refuse("brand/a.png", Buffer.from("x".repeat(1024 * 1024 + 1)), /at most 1024 KB/, 413);
  for (const [name, bytes] of [["a.png", png(64, 64)], ["a.jpg", jpeg(4096, 4096)], ["a.webp", webp("VP8L", 300, 300)], ["a.svg", Buffer.from(SVG)]]) {
    const ok = await s.settings.change(ADMIN, { files: [{ path: `brand/avatars/${name}`, base64: base64(bytes) }] });
    assert.equal(ok.unchanged, false, name);
  }
});

test("an SVG that is not a plain drawing is refused in words, whatever the class, and an ordinary logo goes through", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const wrap = (inner, attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attrs}>${inner}</svg>`;
  const refuse = (svg, match) => rejects(s.settings.change(ADMIN, { files: [{ path: "brand/avatars/x.svg", base64: base64(Buffer.from(svg)) }] }), { status: 422, code: "invalid", match });
  await refuse(wrap("<script>alert(1)</script>"), /refused because it contains a <script> element/);
  await refuse(wrap('<rect onclick="x()"/>'), /event handler \(onclick/);
  await refuse(wrap("<foreignObject><p/></foreignObject>"), /foreignObject/);
  await refuse(wrap("<iframe/>"), /<iframe>/);
  await refuse(wrap("<object/>"), /<object>/);
  await refuse(wrap("<embed/>"), /<embed>/);
  await refuse(wrap('<image href="https://example.com/a.png"/>'), /href points to \\"https:\/\/example\.com\/a\.png\\"/);
  await refuse(wrap('<image xlink:href="data:image/png;base64,AA=="/>'), /xlink:href points to/);
  await refuse(wrap('<image href="file:///etc/passwd"/>'), /file:/);
  await refuse(wrap('<image href="logo2.svg"/>'), /relative path/);
  await refuse(wrap('<image src="a.png"/>'), /src points to/);
  await refuse(wrap('<rect fill="url(http://example.com/x#a)"/>'), /reaches outside the file with url\(http:/);
  await refuse(wrap("<style>.a{fill:url(a.png)}</style>"), /<style> reaches outside/);
  await refuse(wrap('<style>@import "a.css";</style>'), /@import/);
  await refuse(`<!DOCTYPE svg SYSTEM "a.dtd">${wrap("<g/>")}`, /DOCTYPE/);
  await refuse(`<!DOCTYPE svg [<!ENTITY a "b">]>${wrap("<g>&a;</g>")}`, /DOCTYPE/);
  const logo = wrap('<defs><linearGradient id="g"/><style>.a{fill:url(#g)}</style></defs><path class="a" d="M0 0h10v10z"/><use href="#g"/>');
  const ok = await s.settings.change(ADMIN, { files: [{ path: "brand/avatars/logo.svg", base64: base64(Buffer.from(logo)) }] });
  assert.equal(ok.unchanged, false);
  assert.equal(readFileSync(join(s.dir, "brand/avatars/logo.svg"), "utf8"), logo);
});

test("a picture is read back only from the brand folder, and only by someone who may read settings", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  assert.deepEqual(await s.settings.imageFile(READER, "brand/avatars/none.png"), { path: "brand/avatars/none.png", exists: false });
  for (const path of ["tenant.yaml", "build/avatars/chat.png", "brand/../tenant.yaml", "prompts/voice/chat.md", "/etc/passwd", "brand/x.txt", 7, undefined]) {
    await rejects(s.settings.imageFile(READER, path), { status: 403 });
  }
  await rejects(s.settings.imageFile(NOBODY, "brand/avatars/none.png"), { status: 403 });
});

test("an SVG logo is served as an SVG for an image element, with the type that says so", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.change(ADMIN, { files: [{ path: "brand/logos/chat.svg", base64: base64(Buffer.from(SVG)) }] });
  const shown = await s.settings.imageFile(READER, "brand/logos/chat.svg");
  assert.equal(shown.type, "image/svg+xml");
  assert.equal(Buffer.from(shown.base64, "base64").toString("utf8"), SVG);
});

test("the state names the installation's own services and browser mounts, so a role's picker lists connectors only", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const state = await s.settings.state(READER);
  assert.deepEqual(state.ownServices, ["memory", "team-memory", "dispatch", "watch", "browser", "browser-studio"]);
  assert.ok(state.config.servers.some((server) => server.name === "linear-homebase"), "a real connector is not among them");
});

// The fixture tenant on company sign-in: its owner's domain is the allowed one, and the three credentials are named (no file is there yet).
const oidcTenantText = (text) => {
  const doc = parseYaml(text);
  doc.auth = { kind: "oidc", provider: "google", allowedDomains: ["example.com"] };
  Object.assign(doc.credentials, { OIDC_CLIENT_ID: "oidc-client-id.secret", OIDC_CLIENT_SECRET: "oidc-client-secret.secret", OPENID_SESSION_SECRET: "openid-session-secret.secret" });
  return stringifyYaml(doc);
};

test("the session secret of company sign-in is the operator's, never written from Settings", async (t) => {
  const s = await makeSettings({ tenantText: oidcTenantText });
  t.after(s.cleanup);
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "OPENID_SESSION_SECRET", action: "set", value: "another-session-secret" }] }), { status: 422, match: /is not the key of a connector, so it is the operator's/ });
});

test("the OAuth client of company sign-in is replaced, never deleted from Settings: nobody could sign in without it", async (t) => {
  const s = await makeSettings({ tenantText: oidcTenantText });
  t.after(s.cleanup);
  await rejects(s.settings.change(ADMIN, { credentials: [{ ref: "OIDC_CLIENT_SECRET", action: "remove" }] }), { status: 422, match: /replace its value, it is not deleted from here/ });
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["credentials", "OIDC_CLIENT_SECRET"] }], credentials: [{ ref: "OIDC_CLIENT_SECRET", action: "remove" }] }), { status: 422, match: /OIDC_CLIENT_SECRET/ });
});

test("a voice's pictures are turned on from Settings, with the routes it would use and a re-render; a reader cannot", async (t) => {
  const s = await makeSettings({
    tenantText: (text) => {
      const doc = parseYaml(text);
      doc.models.providers.push({ id: "key", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5", label: "GPT-5" }] });
      doc.credentials.OPENAI_API_KEY = "openai.key";
      return stringifyYaml(doc);
    },
  });
  t.after(s.cleanup);
  const before = await s.settings.state(ADMIN);
  assert.deepEqual(before.pictureRoutes, [{ kind: "openai", providerId: "key", label: "OpenAI", model: "gpt-image-2", price: { listed: true, usd: { low: 0.006, medium: 0.053, high: 0.211 } }, pricedOn: "2026-12-22", credential: "OPENAI_API_KEY" }]);
  const change = { ops: [{ op: "set", path: ["voices", 0, "pictures"], value: true }], expectedRevision: before.revision };
  await rejects(s.settings.change(READER, change), { status: 403 });
  const result = await s.settings.change(ADMIN, change);
  assert.equal(result.restart, "render");
  assert.equal((await s.settings.state(ADMIN)).config.voices[0].pictures, true);
});

test("a voice's pictures cannot be turned on where no provider makes one", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const before = await s.settings.state(ADMIN);
  assert.deepEqual(before.pictureRoutes, []);
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "pictures"], value: true }], expectedRevision: before.revision }), { match: /no provider of this tenant can make pictures/ });
});

// ---- the voices' faces --------------------------------------------------------------------------------------------------

const face = (index, character, more = {}) => ({ op: "set", path: ["voices", index, "avatar"], value: { kind: "character", character, ...more } });
const looksOf = (s) => faceConfigOf(loadTenant(s.dir));
const stepsOf = (result) => result.job.steps.map((x) => x.spec);
/** The fixture with the Settings service on, which is what serves faces to a running head. */
const withService = (text) => text.replace(/^features:\n/m, "features:\n  settings: true\n").replace(/^credentials:\n/m, "credentials:\n  SETTINGS_API_KEY: settings.token\n");
const makeFaces = () => makeSettings({ tenantText: withService });
const PICTURES = [{ kind: "apply", class: "pictures" }];

test("a voice is given a face and the style changes: nothing restarts, only a changed still picture is drawn, and it is undone the same way", async (t) => {
  const s = await makeFaces();
  t.after(s.cleanup);
  const original = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  const before = await s.settings.state(ADMIN);
  // `chat` changes one character for another (the same still picture), `acme` gives up its logo for a face.
  const result = await s.settings.change(ADMIN, {
    ops: [face(0, "nora", { color: "plum", glasses: true }), face(1, "fox", { accessory: "none" }), { op: "set", path: ["brand", "faceStyle"], value: "ink" }],
    expectedRevision: before.revision,
  });
  assert.equal(result.restart, "live");
  assert.deepEqual(stepsOf(result), PICTURES, "no render, no restart: only the pictures");

  const served = await s.settings.face();
  assert.equal(served.style, "ink");
  assert.deepEqual(served.looks.chat, { character: "nora", color: "plum", glasses: true });
  assert.deepEqual(served.looks.acme, { character: "fox", accessory: "none" });
  assert.deepEqual(served, { style: looksOf(s).style, looks: looksOf(s).looks }, "what the next render writes is what is served now");

  const [entry] = (await s.settings.history(ADMIN)).entries;
  const undone = await s.settings.undo(ADMIN, { commit: entry.id });
  assert.equal(undone.restart, "live");
  assert.deepEqual(stepsOf(undone), PICTURES);
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), original);
  assert.equal((await s.settings.face()).looks.acme, undefined, "the voice is back to its own mark");
});

test("a change between characters or of the style has nothing to apply at all", async (t) => {
  const s = await makeFaces();
  t.after(s.cleanup);
  const result = await s.settings.change(ADMIN, { ops: [face(0, "zoe"), face(2, "cat", { color: "sky" }), { op: "set", path: ["brand", "faceStyle"], value: "duo" }] });
  assert.equal(result.restart, "live");
  assert.deepEqual(stepsOf(result), []);
  await s.jobs.idle();
  assert.equal(s.jobs.get(result.job.id).status, "done");
  assert.equal(s.executor.steps.filter((step) => step.kind !== "preflight").length, 0);
});

test("a face saved with a change that needs a restart is applied by the heavier of the two", async (t) => {
  const s = await makeFaces();
  t.after(s.cleanup);
  const synced = await s.settings.change(ADMIN, { ops: [face(1, "owl"), { op: "set", path: ["voices", 0, "label"], value: "Aria Two" }] });
  assert.equal(synced.restart, "sync");
  assert.deepEqual(stepsOf(synced), [{ kind: "apply", class: "sync", roles: false }], "the sync draws the picture on its way");
  const rendered = await s.settings.change(ADMIN, { ops: [face(1, "bear"), { op: "set", path: ["welcome"], value: "Ciao" }] });
  assert.equal(rendered.restart, "render");
});

test("without the Settings service a face reaches the head only by a render, whoever writes the file", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const write = (from, to) => s.settings.importText(ADMIN, readFileSync(join(s.dir, "tenant.yaml"), "utf8").replace(from, to));
  const character = await write("character: rossella", "character: nora");
  assert.equal(character.restart, "render");
  assert.ok(stepsOf(character).some((step) => step.class === "render"));
  await s.jobs.idle();
  const style = await write(/^brand:\n/m, "brand:\n  faceStyle: ink\n");
  assert.equal(style.restart, "render");
  await s.jobs.idle();
  const undone = await s.settings.undo(ADMIN, { commit: style.commit });
  assert.equal(undone.restart, "render");
});

test("the faces the head is told are none where the tenant turned them off", async (t) => {
  const s = await makeSettings({ tenantText: (text) => text.replace(/^features:\n/m, "features:\n  face: false\n") });
  t.after(s.cleanup);
  assert.deepEqual(await s.settings.face(), {});
});

test("the main voice takes only a woman: a man or a creature is refused, however it gets there, and nothing is saved", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const original = readFileSync(join(s.dir, "tenant.yaml"), "utf8");
  for (const character of ["teo", "fox"]) {
    const error = await s.settings.change(ADMIN, { ops: [face(0, character)] }).then(() => null, (e) => e);
    assert.equal(error?.status, 422, `${character} is refused`);
    assert.deepEqual(error.problems.map((problem) => problem.path), ["voices[0].avatar.character"]);
    assert.match(error.problems[0].message, /the first agent takes only a woman/);
  }
  // The same rule when a voice that wears a creature is made the main one.
  const moved = await s.settings
    .change(ADMIN, { ops: [{ op: "set", path: ["voices", 0, "softDefault"], value: false }, { op: "set", path: ["voices", 2, "softDefault"], value: true }] })
    .then(() => null, (e) => e);
  assert.equal(moved?.status, 422);
  assert.deepEqual(moved.problems.map((problem) => problem.path), ["voices[2].avatar.character"]);
  assert.equal(readFileSync(join(s.dir, "tenant.yaml"), "utf8"), original);
  assert.equal(s.executor.steps.length, 0);
});
