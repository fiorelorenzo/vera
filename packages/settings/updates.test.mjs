import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updaterCreateProblem } from "../install/update/helper.mjs";
import { digest, fakeRegistry, releaseOf } from "../install/update/registry-fixture.mjs";
import { updatePaths, readJson } from "../install/update/state.mjs";
import { createUpdates } from "./updates.mjs";

const ADMIN = { email: "admin@example.test" };
const MEMBER = { email: "member@example.test" };
const images = (c) => ({ head: `r/librechat@${digest(c)}`, services: `r/assistant-services@${digest(c)}`, worker: `r/assistant-worker@${digest(c)}` });

async function installation({ running = "1.0.0", published = ["1.0.0", "1.1.0"], previous = null, pending = null, compose = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "settings-updates-"));
  const state = join(root, "admin/.local/state/assistant/t");
  const config = join(root, "admin/.config/assistant");
  const registry = await fakeRegistry({ releases: published.map((v, i) => releaseOf(v, String(i + 1))) });
  for (const dir of [state, config, join(config, "credentials/t")]) mkdirSync(dir, { recursive: true });
  if (compose) {
    writeFileSync(join(state, "compose.env"), [`ASSISTANT_HOME=${root}/admin`, `ASSISTANT_ROOT=${root}`, `ASSISTANT_CONFIG_HOME=${config}`, "ASSISTANT_TENANT_ID=t", `ASSISTANT_CLIENTS_DIR=${config}/credentials`, "ASSISTANT_SERVICES_IMAGE=r/assistant-services@sha256:" + "1".repeat(64), "DOCKER_GID=998"].join("\n") + "\n");
  }
  writeFileSync(join(config, "install.env"), `ASSISTANT_REGISTRY=127.0.0.1:${registry.port}/own\n`);
  const p = updatePaths(state);
  mkdirSync(p.dir, { recursive: true });
  if (running) writeFileSync(p.release, JSON.stringify({ version: running, images: images("1"), overlay: "o", installedAt: "2026-01-01T00:00:00Z", ...(pending ? { pending } : {}) }));
  if (previous) {
    mkdirSync(p.previousDir, { recursive: true });
    writeFileSync(p.previousRelease, JSON.stringify({ version: previous, images: images("1") }));
  }
  const ran = [];
  const audited = [];
  let answer = { code: 0, stdout: "abc\n", stderr: "" };
  const updates = createUpdates({
    stateDir: state,
    audit: { record: (e) => audited.push(e) },
    can: (tenant, email, capability) => email === ADMIN.email && capability === "settings.write",
    tenantNow: async () => ({ id: "t" }),
    env: {},
    run: async (args) => { ran.push(args); return answer; },
  });
  return { root, state, p, registry, updates, ran, audited, setAnswer: (a) => { answer = a; }, cleanup: async () => { updates.close(); await registry.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("only an administrator sees or changes the updates, and a refusal is audited", async () => {
  const w = await installation();
  try {
    for (const call of [() => w.updates.state(MEMBER), () => w.updates.check(MEMBER), () => w.updates.run(MEMBER, {}), () => w.updates.rollback(MEMBER)]) {
      await assert.rejects(call(), (err) => err.status === 403);
    }
    assert.equal(w.ran.length, 0);
    assert.ok(w.audited.some((a) => a.outcome === "denied"));
  } finally {
    await w.cleanup();
  }
});

test("the state says what runs, what a rollback returns to, and, after a look at the registry, whether a newer release exists", async () => {
  const w = await installation({ previous: "0.9.0" });
  try {
    const first = await w.updates.state(ADMIN);
    assert.equal(first.running.version, "1.0.0");
    assert.deepEqual(first.previous, { version: "0.9.0" });
    assert.equal(first.newer, false, "it has not looked yet");
    const checked = await w.updates.check(ADMIN);
    assert.deepEqual(checked.newest, { version: "1.1.0" });
    assert.equal(checked.newer, true);
    assert.equal(checked.checkError, null);
    assert.match(checked.checkedAt, /^20\d\d-/);
    // What it saw is kept: the next page does not ask the registry.
    await w.registry.close();
    assert.equal((await w.updates.state(ADMIN)).newer, true);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("a registry that cannot be reached is a sentence on the page, and the running version is still shown", async () => {
  const w = await installation();
  try {
    await w.registry.close();
    const checked = await w.updates.check(ADMIN);
    assert.equal(checked.newer, false);
    assert.ok(checked.checkError && checked.checkError.length > 0);
    assert.equal(checked.running.version, "1.0.0");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("an installation the installer did not make says so, and starts nothing", async () => {
  const w = await installation({ compose: false });
  try {
    const state = await w.updates.state(ADMIN);
    assert.equal(state.supported, false);
    assert.match(state.reason, /not one made by the installer/);
    await assert.rejects(w.updates.run(ADMIN, {}), (err) => err.status === 409 && err.code === "unsupported");
    assert.equal(w.ran.length, 0);
  } finally {
    await w.cleanup();
  }
});

test("an update starts one updater container, the one shape the guard accepts, and says it has started before the updater has written anything", async () => {
  const w = await installation();
  try {
    await w.updates.check(ADMIN);
    const started = await w.updates.run(ADMIN, {});
    assert.equal(started.ok, true);
    assert.equal(w.ran.length, 1);
    const args = w.ran[0];
    assert.deepEqual(args.slice(args.indexOf("r/assistant-services@sha256:" + "1".repeat(64)) + 1), ["node", "packages/cli/bin/assistant.mjs", "update", "--from-settings", "--root", w.root, "--tenant", "t", "--to", "1.1.0"]);
    // The body the docker CLI makes of those arguments is what the guard accepts (the guard's own test replays the real CLI's; this holds the two definitions together).
    const body = {
      Image: "r/assistant-services@sha256:" + "1".repeat(64), User: "1000:1000", Labels: { "com.assistant.update": "true" },
      Env: [`HOME=${w.root}/admin`, `ASSISTANT_SVC_HOME=${w.root}/home`, `ASSISTANT_ROOT=${w.root}`, `ASSISTANT_REPO_ROOT=${w.root}/product`, "DOCKER_GID=998"],
      Cmd: args.slice(args.indexOf("r/assistant-services@sha256:" + "1".repeat(64)) + 1),
      HostConfig: { Binds: [`${w.root}:${w.root}`, "/var/run/docker.sock:/var/run/docker.sock"], NetworkMode: "host", AutoRemove: true, GroupAdd: ["998"] },
    };
    assert.equal(updaterCreateProblem({ body, image: body.Image, root: w.root, tenant: "t" }), null);
    const status = readJson(w.p.status);
    assert.equal(status.outcome, "running");
    assert.equal(status.launching, true, "the updater, when it starts, knows this status is its own");
    const shown = (await w.updates.state(ADMIN)).update;
    assert.equal(shown.outcome, "running");
    assert.equal(shown.to, "1.1.0");
  } finally {
    await w.cleanup();
  }
});

test("an update that cannot run is refused in the answer to the request, not as a failure a moment later", async () => {
  const w = await installation({ running: "1.1.0", published: ["1.0.0", "1.1.0"] });
  try {
    await assert.rejects(w.updates.run(ADMIN, { to: "1.1.0" }), (err) => err.status === 400 && /already runs 1\.1\.0/.test(err.message));
    await assert.rejects(w.updates.run(ADMIN, { to: "1.0.0" }), (err) => err.status === 400 && /older than 1\.1\.0/.test(err.message));
    await assert.rejects(w.updates.run(ADMIN, { to: "9.9.9" }), (err) => err.status === 400 && /there is no release 9\.9\.9/.test(err.message));
    await assert.rejects(w.updates.run(ADMIN, { to: "1.2.3; rm -rf /" }), (err) => err.status === 400 && /not a release version/.test(err.message));
    assert.equal(w.ran.length, 0, "no container was asked for");
  } finally {
    await w.cleanup();
  }
});

test("one at a time: while an updater is alive a second is refused, and a dead one's status is a failure that frees the next", async () => {
  const w = await installation();
  try {
    await w.updates.check(ADMIN);
    await w.updates.run(ADMIN, {});
    await assert.rejects(w.updates.run(ADMIN, {}), (err) => err.status === 409 && err.code === "busy");
    await assert.rejects(w.updates.rollback(ADMIN), (err) => err.status === 409);
    writeFileSync(w.p.status, JSON.stringify({ id: "x", kind: "update", to: "1.1.0", outcome: "running", phase: "head", heartbeat: new Date(Date.now() - 10 * 60_000).toISOString(), startedAt: "2026-11-01T00:00:00Z" }));
    const shown = (await w.updates.state(ADMIN)).update;
    assert.equal(shown.outcome, "failed");
    assert.match(shown.message, /stopped answering/);
    await w.updates.run(ADMIN, {});
    assert.equal(w.ran.length, 2);
  } finally {
    await w.cleanup();
  }
});

test("the guard refusing the updater, or the engine failing, is a failed update with the reason, and the next one can start", async () => {
  const w = await installation();
  try {
    await w.updates.check(ADMIN);
    w.setAnswer({ code: 1, stdout: "", stderr: "Error response from daemon: docker-guard: refused: this guard was given no update image\n" });
    await assert.rejects(w.updates.run(ADMIN, {}), (err) => err.status === 502 && /no update image/.test(err.message));
    const status = readJson(w.p.status);
    assert.equal(status.outcome, "failed");
    assert.match(status.message, /could not be started/);
    w.setAnswer({ code: 0, stdout: "id\n", stderr: "" });
    await w.updates.run(ADMIN, {});
    assert.equal(w.ran.length, 2);
  } finally {
    await w.cleanup();
  }
});

test("a rollback needs an earlier release, and asks for exactly the rollback command", async () => {
  const none = await installation();
  try {
    await assert.rejects(none.updates.rollback(ADMIN), (err) => err.status === 409 && /no earlier release/.test(err.message));
  } finally {
    await none.cleanup();
  }
  const w = await installation({ running: "1.1.0", previous: "1.0.0" });
  try {
    await w.updates.rollback(ADMIN);
    const args = w.ran[0];
    assert.deepEqual(args.slice(args.indexOf("node")), ["node", "packages/cli/bin/assistant.mjs", "rollback", "--from-settings", "--root", w.root, "--tenant", "t"]);
  } finally {
    await w.cleanup();
  }
});

test("an update that stopped at the agent service is finished by asking again, without the registry", async () => {
  const w = await installation({ running: "1.1.0", pending: ["agents"], published: [] });
  try {
    await w.registry.close();
    await w.updates.run(ADMIN, {});
    const args = w.ran[0];
    assert.deepEqual(args.slice(args.indexOf("update")), ["update", "--from-settings", "--root", w.root, "--tenant", "t", "--to", "1.1.0"]);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});
