import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { DEFAULT_IMAGES, composeProfileLines, dropForeignEmpty, profilesFor, renderComposeProfile, sandboxImageOf } from "./render-compose.mjs";
import { credentialFilesOf, serviceSpec, serviceValues } from "./service-spec.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

const valuesOf = (tenant) => serviceValues(tenant, WHERE);
/** A standard tenant with its memory taken out, servers and mounts too (the loader refuses a mount of a server whose feature is off). */
const withoutMemory = (t) => {
  t.features.memory = false;
  t.servers = t.servers.filter((s) => !s.memory);
  for (const voice of t.voices) { voice.servers = voice.servers.filter((n) => !["memory", "team-memory"].includes(n)); voice.keep = {}; }
};

test("the profiles are one per enabled service plus the ingress service the tenant asks for", () => {
  const standard = composeTenant({ features: "standard" });
  assert.deepEqual(profilesFor(standard, valuesOf(standard)), ["escalation", "websearch", "activator", "self-monitor", "routine-notify", "watch", "pages", "artifacts", "settings", "secrets-broker", "memory-gate", "hindsight", "hindsight-relay", "proxy"]);
  const minimal = composeTenant({ features: "minimal", ingress: { kind: "none" } });
  assert.deepEqual(profilesFor(minimal, valuesOf(minimal)), ["websearch", "activator"], "ingress kind none runs no proxy");
  const internal = composeTenant({ features: "minimal", ingress: { kind: "internal" } });
  assert.deepEqual(profilesFor(internal, valuesOf(internal)), ["websearch", "activator", "proxy"]);
});

test("no coding agents' services are started", () => {
  const off = composeTenant({ features: "standard" });
  const profiles = profilesFor(off, valuesOf(off));
  for (const name of ["dispatch", "reap", "docker-guard-agents", "agents-probe"]) assert.ok(!profiles.includes(name), name);
});

test("the full preset brings the browser broker, the panel's reader and the timers", () => {
  const full = composeTenant({ features: "full", browserEgress: ["example.com"] });
  const profiles = profilesFor(full, valuesOf(full));
  for (const name of ["browser-broker", "browser-live"]) assert.ok(profiles.includes(name), name);
  assert.ok(!profiles.includes("budget-guard"), "the guard has windows to measure only with a subscription or a per-user allowance");
});

test("hindsight.env is written for a tenant with memory, 0600, with Hindsight's own key and the memory model's provider key, and goes when memory does", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-hindsight-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } });
    const creds = join(dir, "creds", tenant.id);
    mkdirSync(creds, { recursive: true });
    writeFileSync(join(creds, "hindsight.token"), "hs-token-value\n");
    writeFileSync(join(creds, "anthropic-api-key.secret"), "sk-ant-value\n");
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    const wrote = renderComposeProfile(tenant, where);
    const file = join(where.outDir, "hindsight.env");
    assert.ok(wrote.includes(file));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, "utf8");
    assert.match(text, /^HINDSIGHT_API_TENANT_API_KEY=hs-token-value$/m);
    assert.match(text, /^HINDSIGHT_API_LLM_API_KEY=sk-ant-value$/m);
    assert.match(text, /^HINDSIGHT_API_LLM_MODEL=claude-sonnet-5$/m, "the memory model of the tenant: the cheaper model the installer chose for titles and memory");
    // A key that is not there stops the render with its name, not a Hindsight that starts on nothing.
    rmSync(join(creds, "hindsight.token"));
    assert.throws(() => renderComposeProfile(tenant, where), /credential HINDSIGHT_API_KEY for Hindsight cannot be read/);
    // No memory, no file with the keys.
    const off = composeTenant({ features: "standard", ingress: { kind: "none" } }, withoutMemory);
    renderComposeProfile(off, where);
    assert.ok(!existsSync(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an outside memory database is rendered with its URL and written down, and a render that would move a live memory to one writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-database-"));
  try {
    const bundled = composeTenant({ features: "standard", ingress: { kind: "none" } });
    const outside = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => {
      t.memory = { database: { url: "MEMORY_DB_URL" } };
      t.credentials.MEMORY_DB_URL = "memory-db.secret";
    });
    const creds = join(dir, "creds", bundled.id);
    mkdirSync(creds, { recursive: true });
    writeFileSync(join(creds, "hindsight.token"), "hs-token-value\n");
    writeFileSync(join(creds, "anthropic-api-key.secret"), "sk-ant-value\n");
    writeFileSync(join(creds, "memory-db.secret"), "postgresql://app@db.example.test/memory?sslmode=require\n");
    const where = (name) => ({ outDir: join(dir, name), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") });

    const fresh = where("fresh");
    renderComposeProfile(outside, fresh);
    assert.match(readFileSync(join(fresh.outDir, "hindsight.env"), "utf8"), /^HINDSIGHT_API_DATABASE_URL=postgresql:\/\/app@db\.example\.test\/memory\?sslmode=require$/m);
    assert.match(readFileSync(join(fresh.outDir, "update", "hindsight-database.json"), "utf8"), /db\.example\.test:5432\/memory/);
    const map = join(fresh.outDir, "memory-map.env");
    assert.equal(readFileSync(map, "utf8"), "HINDSIGHT_API_DATABASE_URL=postgresql://app@db.example.test/memory?sslmode=require\n", "the map is given the URL and nothing else of Hindsight's");
    assert.equal(statSync(map).mode & 0o777, 0o600);

    // Half put back by an update: only the updater, which is loading it, renders.
    writeFileSync(join(fresh.outDir, "update", "data-copies.json"), JSON.stringify({ copies: [{ copy: "/x/dump", dump: true, phase: "restoring" }] }));
    assert.throws(() => renderComposeProfile(outside, fresh), /half put back from \/x\/dump.*`veractl update` finishes that/);
    renderComposeProfile(outside, { ...fresh, env: { VERA_UPDATER_RENDER: "1" } });

    // Not while another command moves or restores the memory, nor over one that did not finish.
    rmSync(join(fresh.outDir, "update", "data-copies.json"));
    writeFileSync(join(fresh.outDir, "memory-moving.json"), JSON.stringify({ pid: 1, heartbeat: new Date().toISOString() }));
    assert.throws(() => renderComposeProfile(outside, fresh), /a move or a restore of the memory is running/);
    rmSync(join(fresh.outDir, "memory-moving.json"));
    const stamp = join(fresh.outDir, "update", "hindsight-database.json");
    writeFileSync(stamp, JSON.stringify({ ...JSON.parse(readFileSync(stamp, "utf8")), state: "loading", by: "restore" }));
    assert.throws(() => renderComposeProfile(outside, fresh), /a restore did not finish loading the memory/);

    const live = where("live");
    renderComposeProfile(bundled, live);
    assert.ok(!existsSync(join(live.outDir, "update", "hindsight-database.json")) && !existsSync(join(live.outDir, "memory-map.env")), "the bundled database leaves nothing new in the state");
    const before = readFileSync(join(live.outDir, "hindsight.env"), "utf8");
    assert.throws(() => renderComposeProfile(outside, live), /does not move a memory/);
    assert.equal(readFileSync(join(live.outDir, "hindsight.env"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a render refuses a model other than the one Hindsight's vectors belong to, unless it is the update's own, and a render that is refused writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-stamp-"));
  const saved = process.env.VERA_ALLOW_EMBEDDING_MOVE;
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } });
    const creds = join(dir, "creds", tenant.id);
    mkdirSync(creds, { recursive: true });
    writeFileSync(join(creds, "hindsight.token"), "hs-token-value\n");
    writeFileSync(join(creds, "anthropic-api-key.secret"), "sk-ant-value\n");
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    const stamp = join(where.outDir, "update", "hindsight-embedding.json");
    const file = join(where.outDir, "hindsight.env");
    delete process.env.VERA_ALLOW_EMBEDDING_MOVE;
    renderComposeProfile(tenant, where);
    assert.match(readFileSync(stamp, "utf8"), /"model": "onnx:intfloat\/multilingual-e5-small:onnx\/model_qint8_avx512_vnni\.onnx"/, "a first render writes down the model its vectors will be made with");
    // An installation whose vectors are the image's own: stamp and file say so, as an installation from before this release does once it has been looked at.
    writeFileSync(stamp, JSON.stringify({ model: "local:default" }));
    writeFileSync(file, "HINDSIGHT_API_EMBEDDINGS_PROVIDER=local\n");
    assert.throws(() => renderComposeProfile(tenant, where), /made by local:default and this release configures onnx.*veractl update/s);
    assert.equal(readFileSync(file, "utf8"), "HINDSIGHT_API_EMBEDDINGS_PROVIDER=local\n", "the file the running Hindsight reads is as it was");
    process.env.VERA_ALLOW_EMBEDDING_MOVE = "1";
    renderComposeProfile(tenant, where);
    assert.match(readFileSync(file, "utf8"), /EMBEDDINGS_PROVIDER=onnx/);
    assert.match(readFileSync(stamp, "utf8"), /local:default/, "the render does not move the stamp: the re-embed does, when it has finished");
  } finally {
    if (saved === undefined) delete process.env.VERA_ALLOW_EMBEDDING_MOVE;
    else process.env.VERA_ALLOW_EMBEDDING_MOVE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a preflight render makes none of the box's directories, a real one still makes the services'", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-preflight-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, withoutMemory);
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    renderComposeProfile(tenant, { ...where, preflight: true });
    for (const path of [where.svcHome, where.data, where.pushState]) assert.ok(!existsSync(path), `${path} was not made`);
    renderComposeProfile(tenant, where);
    assert.ok(existsSync(join(where.svcHome, ".local", "state")), "a real render makes the services' state folder");
    assert.ok(!existsSync(join(where.svcHome, "projects")), "and no repository folder: nothing clones repositories any more");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hindsight is a profile of its own, with the gate and only on the compose profile with memory, and gets no credentials directory of a service", () => {
  const standard = composeTenant({ features: "standard" });
  const { profiles, services } = composeProfileLines(standard, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: valuesOf(standard) });
  assert.ok(profiles.includes("memory-gate") && profiles.includes("hindsight"));
  assert.ok(services.includes("memory-gate") && !services.includes("hindsight"), "it is a third party's container: it reads hindsight.env and nothing from the credentials directory");
  const minimal = composeTenant({ features: "minimal" });
  assert.ok(!profilesFor(minimal, valuesOf(minimal)).includes("hindsight"));
  const noGate = composeTenant({ features: "standard" }, withoutMemory);
  assert.ok(!profilesFor(noGate, valuesOf(noGate)).some((p) => p === "hindsight" || p === "memory-gate"));
});

test("compose.env gets the box's paths, the images (from install.env or the defaults) and the Docker group only when known", () => {
  const tenant = composeTenant({ features: "minimal" });
  const { lines } = composeProfileLines(tenant, { home: "/srv/vera/home", tenantDir: "/t", clientsDir: "/c", env: { VERA_SERVICES_IMAGE: "svc:2", DOCKER_GID: "998" }, values: valuesOf(tenant) });
  assert.ok(lines.includes("VERA_HOME=/srv/vera/home"));
  assert.ok(lines.includes("VERA_TENANT_DIR=/t"));
  assert.ok(lines.includes("VERA_CLIENTS_DIR=/c"));
  assert.ok(lines.includes("VERA_SERVICES_IMAGE=svc:2"));
  assert.ok(!lines.some((l) => l.startsWith("VERA_WORKER_IMAGE")), "no worker image is named: there is none");
  assert.ok(lines.includes("DOCKER_GID=998"));
  const bare = composeProfileLines(tenant, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: valuesOf(tenant) });
  assert.ok(!bare.lines.some((l) => l.startsWith("DOCKER_GID")));
});

test("how long a request-only service may idle is the install's setting: compose.env carries it when install.env names it, 0 included, and a value that is not a whole number of minutes is refused", () => {
  const tenant = composeTenant({ features: "minimal" });
  const lines = (env) => composeProfileLines(tenant, { home: "/h", tenantDir: "/t", clientsDir: "/c", env, values: valuesOf(tenant) }).lines;
  assert.ok(lines({ VERA_LAZY_IDLE_MINUTES: "5" }).includes("VERA_LAZY_IDLE_MINUTES=5"));
  assert.ok(lines({ VERA_LAZY_IDLE_MINUTES: "0" }).includes("VERA_LAZY_IDLE_MINUTES=0"), "0 keeps them running");
  assert.ok(lines({ VERA_OWNER_REPORT: "true" }).includes("VERA_HEAD_OWNER_REPORT=/app/api/logs/owner-report.jsonl"), "the report is kept with the logs");
  assert.ok(!lines({ VERA_OWNER_REPORT: "false" }).some((line) => line.startsWith("VERA_HEAD_OWNER_REPORT")), "off writes nothing");
  assert.throws(() => lines({ VERA_OWNER_REPORT: "yes" }), /true or false/);
  const refusing = lines({ VERA_OWNER_REFUSE: "true", VERA_OWNER_REPORT: "false" });
  assert.ok(refusing.includes("VERA_HEAD_OWNER_REFUSE=true") && refusing.includes("VERA_HEAD_OWNER_REPORT=/app/api/logs/owner-report.jsonl"), "what is refused is reported");
  assert.ok(!lines({ VERA_OWNER_REFUSE: "false" }).some((line) => line.startsWith("VERA_HEAD_OWNER_")), "off again");
  assert.throws(() => lines({ VERA_OWNER_REFUSE: "1" }), /true or false/);
  assert.ok(!lines({}).some((l) => l.startsWith("VERA_LAZY_IDLE_MINUTES")), "unset: compose.yml's 15");
  assert.ok(!lines({ VERA_LAZY_IDLE_MINUTES: "" }).some((l) => l.startsWith("VERA_LAZY_IDLE_MINUTES")));
  for (const bad of ["-1", "1.5", "ten", "15m", "999999"]) assert.throws(() => lines({ VERA_LAZY_IDLE_MINUTES: bad }), /whole number of minutes/, bad);
});

test("the sandbox image of compose.env is the tenant's own, else the release's (the Chrome variant when asked), and only where the workspace runs", () => {
  const SANDBOX = "ghcr.io/o/vera-sandbox@sha256:" + "a".repeat(64);
  const CHROME = "ghcr.io/o/vera-sandbox-chrome@sha256:" + "b".repeat(64);
  const state = mkdtempSync(join(tmpdir(), "render-sandbox-"));
  try {
    mkdirSync(join(state, "update"), { recursive: true });
    writeFileSync(join(state, "update", "release.json"), JSON.stringify({ version: "1.4.0", images: { sandbox: SANDBOX, "sandbox-chrome": CHROME }, overlay: null, installedAt: "" }));
    const tenant = composeTenant({ features: "full", browserEgress: ["example.com"] });
    assert.equal(tenant.features.workspace, true);
    const linesFor = (t, env = {}, outDir = state) => composeProfileLines(t, { home: "/h", tenantDir: "/t", clientsDir: "/c", env, values: valuesOf(t), outDir }).lines.filter((l) => l.startsWith("VERA_SANDBOX_IMAGE="));
    assert.deepEqual(linesFor(tenant), [`VERA_SANDBOX_IMAGE=${SANDBOX}`], "the release record names it");
    assert.deepEqual(linesFor({ ...tenant, sandbox: { chrome: true } }), [`VERA_SANDBOX_IMAGE=${CHROME}`]);
    assert.deepEqual(linesFor({ ...tenant, sandbox: { chrome: true, image: "mine:1" } }), ["VERA_SANDBOX_IMAGE=mine:1"], "the administrator's own wins, Chrome or not");
    assert.deepEqual(linesFor(tenant, { VERA_SANDBOX_IMAGE_REF: "ghcr.io/o/vera-sandbox@sha256:" + "c".repeat(64) }), ["VERA_SANDBOX_IMAGE=ghcr.io/o/vera-sandbox@sha256:" + "c".repeat(64)], "an update names the release it is putting in place before the record says so");
    assert.deepEqual(linesFor(tenant, {}, join(state, "none")), [], "a release that names none leaves it out: the workspace then refuses a run and says why");
    const off = composeTenant({ features: "minimal" });
    assert.deepEqual(linesFor(off), []);
    assert.equal(sandboxImageOf(tenant, { env: {}, outDir: undefined }), "");
    // An install from loaded images has no release: the installer writes the image it found in install.env, and every later render reads it there.
    const config = join(state, "config");
    mkdirSync(config);
    writeFileSync(join(config, "install.env"), "VERA_LOADED_SANDBOX_IMAGE=vera-sandbox:1.4.0\n");
    const loaded = { VERA_CONFIG_HOME: config };
    assert.deepEqual(linesFor(tenant, loaded, join(state, "none")), ["VERA_SANDBOX_IMAGE=vera-sandbox:1.4.0"]);
    assert.deepEqual(linesFor(tenant, loaded), [`VERA_SANDBOX_IMAGE=${SANDBOX}`], "a release that names one wins over it");
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("the desktop image of compose.env is the one the environment or install.env names, and only where desktops are on", () => {
  const config = mkdtempSync(join(tmpdir(), "render-desktop-"));
  try {
    const tenant = composeTenant({ features: "full", browserEgress: ["example.com"] });
    const linesFor = (t, env) => composeProfileLines(t, { home: "/h", tenantDir: "/t", clientsDir: "/c", env, values: valuesOf(t) }).lines.filter((l) => l.startsWith("VERA_DESKTOP_IMAGE="));
    const on = { ...tenant, features: { ...tenant.features, desktop: true } };
    assert.deepEqual(linesFor(on, { VERA_CONFIG_HOME: config, VERA_DESKTOP_IMAGE_REF: "vera-desktop:1" }), ["VERA_DESKTOP_IMAGE=vera-desktop:1"]);
    assert.deepEqual(linesFor(tenant, { VERA_CONFIG_HOME: config, VERA_DESKTOP_IMAGE_REF: "vera-desktop:1" }), []);
    assert.deepEqual(linesFor(on, { VERA_CONFIG_HOME: config }), [], "no image named, none written: no desktop opens");
    writeFileSync(join(config, "install.env"), "VERA_DESKTOP_IMAGE_REF=vera-desktop:2\n");
    assert.deepEqual(linesFor(on, { VERA_CONFIG_HOME: config }), ["VERA_DESKTOP_IMAGE=vera-desktop:2"]);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});

test("rendering writes the Caddyfile for acme, nothing for no proxy, and creates the head's bind sources", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-compose-"));
  try {
    const acme = composeTenant({ features: "minimal", ingress: { kind: "acme", email: "ops@example.test" } });
    const out = join(dir, "state");
    const wrote = renderComposeProfile(acme, { outDir: out, home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: dir });
    assert.deepEqual(wrote, [join(out, "caddy/Caddyfile")]);
    assert.match(readFileSync(wrote[0], "utf8"), /vera\.example\.test \{/);
    for (const sub of ["images", "uploads", "logs", "mongo"]) assert.ok(existsSync(join(dir, "data", sub)), sub);
    assert.ok(existsSync(join(dir, "push")) && existsSync(join(dir, "home/.cache/tmp")));

    // Search runs as the services' user and its folder is mounted: one the daemon had to make would be root's, and search would not start.
    const searching = composeTenant({ features: "minimal", ingress: { kind: "none" } }, (t) => { t.features.meilisearch = true; t.credentials.MEILI_MASTER_KEY = "meili.secret"; });
    renderComposeProfile(searching, { outDir: join(dir, "state4"), home: join(dir, "home"), data: join(dir, "searching"), pushState: join(dir, "push"), clientsDir: dir });
    assert.ok(existsSync(join(dir, "searching", "meilisearch")));

    const none = composeTenant({ features: "minimal", ingress: { kind: "none" } });
    const out3 = join(dir, "state3");
    mkdirSync(out3);
    assert.deepEqual(renderComposeProfile(none, { outDir: out3, home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: dir }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { askKeyFile } from "../secrets/broker-key.mjs";
import { dropAskedCopies, ensureAskKeys, renderServiceCredentials, serviceInputsDigest } from "./render-compose.mjs";
import { askedRefs } from "../secrets/asked-names.mjs";
import { readdirSync } from "node:fs";

test("each enabled service gets its own copy of its credential files, 0600 in 0700 directories, re-synchronised at every render", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-creds-"));
  try {
    const tenant = composeTenant({ features: "standard" });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    for (const file of ["watch.token", "pages.token", "inbox.token", "dispatch.token", "jwt-secret.secret", "settings.token"]) writeFileSync(join(clients, tenant.id, file), `value of ${file}\n`);
    const out = join(dir, "state");
    const report = renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["watch", "pages"] });
    assert.deepEqual(readdirSync(join(out, "svc/watch/credentials", tenant.id)).sort(), ["inbox.token", "watch.token"]);
    assert.deepEqual(readdirSync(join(out, "svc/pages/credentials", tenant.id)), ["pages.token"]);
    assert.equal(statSync(join(out, "svc/pages/credentials", tenant.id, "pages.token")).mode & 0o777, 0o600);
    assert.equal(statSync(join(out, "svc/pages/credentials", tenant.id)).mode & 0o777, 0o700);
    assert.ok(!report.some((r) => r.files.includes("jwt-secret.secret") || r.files.includes("settings.token")), "the head's and the settings keys are in no service's copy");
    // A changed original is rewritten in place; a service no longer enabled keeps nothing; a file it no longer needs is removed.
    writeFileSync(join(clients, tenant.id, "pages.token"), "rotated\n");
    writeFileSync(join(out, "svc/pages/credentials", tenant.id, "stale.token"), "x");
    // A caller with a partial list wipes nothing it was not told to retire: another service's copy (a hosted server's, a name this function does not know) stays.
    mkdirSync(join(out, "svc/openwa/credentials", tenant.id), { recursive: true });
    writeFileSync(join(out, "svc/openwa/credentials", tenant.id, "k"), "x");
    const again = renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["pages"], retire: ["watch"] });
    assert.ok(existsSync(join(out, "svc/openwa/credentials", tenant.id, "k")));
    assert.equal(readFileSync(join(out, "svc/pages/credentials", tenant.id, "pages.token"), "utf8"), "rotated\n");
    assert.deepEqual(readdirSync(join(out, "svc/pages/credentials", tenant.id)), ["pages.token"]);
    assert.ok(!existsSync(join(out, "svc/watch")));
    // A credential whose file is not there is reported, not invented.
    rmSync(join(clients, tenant.id, "pages.token"));
    assert.deepEqual(renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["pages"] })[0].missing, ["pages.token"]);
    assert.equal(again[0].service, "pages");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a `{ path }` credential is copied where the service resolves it, beside the tenant's folder, and removed when the service stops using it", async () => {
  const { resolveCredentialPath } = await import("../render/render-env.mjs");
  const { probedServers } = await import("./service-spec.mjs");
  const dir = mkdtempSync(join(tmpdir(), "svc-path-creds-"));
  try {
    const tenant = composeTenant({ features: "standard" });
    tenant.servers.push({ name: "crm", transport: { kind: "streamable-http", url: "https://crm.example.test/mcp" }, auth: { kind: "header", header: "Authorization", scheme: "Bearer", ref: "CRM_KEY" }, healthcheck: { tool: "ping", args: {} }, readTools: ["ping"], writeTools: [], mounts: [] });
    tenant.credentials.CRM_KEY = { path: "other/crm.pat" };
    assert.ok(probedServers(tenant).some((s) => s.name === "crm"));
    const clients = join(dir, "creds");
    mkdirSync(join(clients, "other"), { recursive: true });
    writeFileSync(join(clients, "other/crm.pat"), "crm-key\n");
    const out = join(dir, "state");
    const [report] = renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["self-monitor"] });
    assert.deepEqual(report.files, ["other/crm.pat"]);
    // The service reads it the way the host does, with its own credentials directory in place of the host's.
    const base = join(out, "svc/self-monitor/credentials");
    assert.equal(readFileSync(resolveCredentialPath(base, tenant, tenant.credentials.CRM_KEY), "utf8"), "crm-key\n");
    assert.equal(statSync(join(base, "other/crm.pat")).mode & 0o777, 0o600);
    assert.equal(statSync(join(base, "other")).mode & 0o777, 0o700);
    // A copy nobody names any more goes, the folder it was in with it; the tenant's own folder stays.
    writeFileSync(join(base, "stray"), "x");
    tenant.servers = tenant.servers.filter((s) => s.name !== "crm");
    renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["self-monitor"] });
    assert.deepEqual(readdirSync(base), [tenant.id]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compose.env names the services' home beside the administrator's, and the config home the push key is read from", () => {
  const tenant = composeTenant({ features: "minimal" });
  const { lines, svcHome } = composeProfileLines(tenant, { home: "/srv/vera/admin", tenantDir: "/t", clientsDir: "/c", env: {}, values: valuesOf(tenant) });
  assert.ok(lines.includes("VERA_HOME=/srv/vera/admin"));
  assert.ok(lines.includes("VERA_SVC_HOME=/srv/vera/home"));
  assert.equal(svcHome, "/srv/vera/home");
  assert.ok(lines.includes(`VERA_TENANT_ID=${tenant.id}`));
  assert.ok(lines.includes("VERA_CONFIG_HOME=/srv/vera/admin/.config/vera"));
  assert.ok(composeProfileLines(tenant, { home: "/h/admin", tenantDir: "/t", clientsDir: "/c", env: { VERA_SVC_HOME: "/elsewhere" }, values: valuesOf(tenant) }).lines.includes("VERA_SVC_HOME=/elsewhere"));
});

test("the proxy image is pinned by digest", () => {
  assert.match(DEFAULT_IMAGES.VERA_PROXY_IMAGE, /@sha256:[0-9a-f]{64}$/);
});

test("a credential an admin typed in the head (a vault envelope) is opened on the administrator's side: the service's copy is the plain value, and the vault key is not given", async () => {
  const { credentialAad, writeVaultCredential } = await import("../secrets/vault.mjs");
  const dir = mkdtempSync(join(tmpdir(), "svc-vault-"));
  try {
    const tenant = composeTenant({ features: "standard" });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    const env = { VERA_VAULT_KEY_FILE: join(dir, "vault.key"), VERA_CONFIG_HOME: dir };
    writeVaultCredential(join(clients, tenant.id, "pages.token"), "typed-in-the-head", { aad: credentialAad(tenant.id, "PAGES_API_KEY"), tenant, env });
    const saved = process.env.VERA_VAULT_KEY_FILE;
    process.env.VERA_VAULT_KEY_FILE = env.VERA_VAULT_KEY_FILE;
    try {
      renderServiceCredentials(tenant, { outDir: join(dir, "state"), clientsDir: clients, services: ["pages"] });
    } finally {
      if (saved === undefined) delete process.env.VERA_VAULT_KEY_FILE; else process.env.VERA_VAULT_KEY_FILE = saved;
    }
    assert.equal(readFileSync(join(dir, "state/svc/pages/credentials", tenant.id, "pages.token"), "utf8"), "typed-in-the-head\n");
    assert.deepEqual(readdirSync(join(dir, "state/svc/pages/credentials", tenant.id)), ["pages.token"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { COMPOSE_OWNED, mongoAuthLines, withoutOwned } from "./render-compose.mjs";
import { mongoUri } from "../shared/mongo-uri.mjs";

test("Mongo authenticates on a new database, remembers it, and leaves an existing unauthenticated one alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "mongo-auth-"));
  try {
    const tenant = composeTenant({ features: "minimal" });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    writeFileSync(join(clients, tenant.id, tenant.credentials.MONGO_PASSWORD), "p@ss/w:rd\n");
    const out = join(dir, "state");
    const data = join(dir, "data");
    // A new database (no data directory, or an empty one): authentication on, the marker written, the URI percent-encoded.
    const lines = mongoAuthLines(tenant, { clientsDir: clients, outDir: out, data });
    assert.deepEqual(lines.slice(0, 3), ["VERA_DB_AUTH_MODE=--auth", "VERA_DB_USER=vera", "VERA_DB_PASSWORD=p@ss/w:rd"]);
    assert.equal(lines[3], "VERA_DB_URI=mongodb://vera:p%40ss%2Fw%3Ard@127.0.0.1:27018/LibreChat?authSource=admin");
    assert.ok(existsSync(join(out, "mongo-auth")));
    // Once the database has data the decision stays: the marker says it was made with authentication.
    mkdirSync(join(data, "mongo"), { recursive: true });
    writeFileSync(join(data, "mongo", "WiredTiger"), "x");
    assert.equal(mongoAuthLines(tenant, { clientsDir: clients, outDir: out, data }).length, 4);
    // An existing database made without it (no marker, data present) keeps --noauth: --auth over it would lock the head out.
    rmSync(join(out, "mongo-auth"));
    assert.deepEqual(mongoAuthLines(tenant, { clientsDir: clients, outDir: out, data }), ["VERA_DB_AUTH_MODE=--noauth", "VERA_DB_URI=mongodb://127.0.0.1:27018/LibreChat"], "said explicitly, not left to a default");
    // A tenant with no database password credential gets nothing.
    assert.deepEqual(mongoAuthLines({ id: "t", credentials: {} }, { clientsDir: clients, outDir: out, data }), ["VERA_DB_AUTH_MODE=--noauth", "VERA_DB_URI=mongodb://127.0.0.1:27018/LibreChat"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a service builds the database address from its password file when it reads the database, and from nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "mongo-uri-"));
  try {
    const file = join(dir, "pw");
    writeFileSync(file, "s3cret value\n");
    assert.equal(mongoUri({}), "mongodb://127.0.0.1:27018/LibreChat", "no password file: unauthenticated loopback");
    assert.equal(mongoUri({ MONGO_PASSWORD_FILE: file }), "mongodb://vera:s3cret%20value@127.0.0.1:27018/LibreChat?authSource=admin");
    assert.equal(mongoUri({ MONGO_PASSWORD_FILE: file, SKILLS_MONGO_URI: "mongodb://elsewhere/x" }), "mongodb://elsewhere/x");
    writeFileSync(file, "\n");
    assert.throws(() => mongoUri({ MONGO_PASSWORD_FILE: file }), /empty/);
    assert.throws(() => mongoUri({ MONGO_PASSWORD_FILE: join(dir, "nope") }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the services that read the database are given its password; the password's file is the copy they were given", () => {
  for (const n of ["skills", "routine-notify", "budget-guard"]) assert.ok(credentialFilesOf(n, composeTenant({ features: "full", browserEgress: ["example.com"] }, (t) => { t.features.skills = true; t.skills = {}; t.credentials.SKILLS_API_KEY = "skills.token"; })).includes("mongo-password.secret"), n);
  const t = composeTenant({ features: "standard" });
  for (const n of ["websearch", "watch", "pages", "artifacts", "escalation", "browser-broker"]) assert.ok(!credentialFilesOf(n, t).includes("mongo-password.secret"), `${n} has no database password`);
  const v = serviceValues(t, WHERE);
  assert.equal(v.mongoPasswordFile, `${WHERE.clientsDir}/${t.id}/mongo-password.secret`);
});

test("a credential that does not open stops the render with its name; a file that is not there is reported; the copies are written atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-fail-"));
  try {
    const tenant = composeTenant({ features: "standard" });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    // A vault envelope that cannot be opened (no key, or the wrong one): loud, naming the credential and the service.
    writeFileSync(join(clients, tenant.id, "pages.token"), "vera-vault:v2:0123456789abcdef:AAAA\n");
    const saved = process.env.VERA_VAULT_KEY_FILE;
    process.env.VERA_VAULT_KEY_FILE = join(dir, "no-such-key");
    try {
      assert.throws(() => renderServiceCredentials(tenant, { outDir: join(dir, "state"), clientsDir: clients, services: ["pages"] }), /credential PAGES_API_KEY for the pages service cannot be read/);
    } finally {
      if (saved === undefined) delete process.env.VERA_VAULT_KEY_FILE; else process.env.VERA_VAULT_KEY_FILE = saved;
    }
    // Absent is a report, not a failure.
    rmSync(join(clients, tenant.id, "pages.token"));
    assert.deepEqual(renderServiceCredentials(tenant, { outDir: join(dir, "state"), clientsDir: clients, services: ["pages"] })[0].missing, ["pages.token"]);
    // No temp file is left behind after a good write.
    writeFileSync(join(clients, tenant.id, "pages.token"), "ok\n");
    renderServiceCredentials(tenant, { outDir: join(dir, "state"), clientsDir: clients, services: ["pages"] });
    assert.deepEqual(readdirSync(join(dir, "state/svc/pages/credentials", tenant.id)), ["pages.token"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the database's settings are names of this product's own, rendered explicitly, and dropped from the environment of whoever runs compose for the project", () => {
  const yml = readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8");
  assert.ok(!/\$\{MONGO_/.test(yml), "no MONGO_* interpolation: a shell's MONGO_URI would outrank compose.env");
  for (const name of COMPOSE_OWNED) assert.ok(yml.includes("${" + name), name);
  const env = withoutOwned({ PATH: "/bin", VERA_DB_URI: "mongodb://elsewhere", VERA_DB_AUTH_MODE: "--noauth", VERA_DB_PASSWORD: "x", VERA_DB_USER: "u", MONGO_URI: "kept: not ours" });
  assert.deepEqual(env, { PATH: "/bin", MONGO_URI: "kept: not ours" });
});

test("a process that read the old release's image names at its start cannot hold compose on them: they are dropped like the database's settings", () => {
  const env = withoutOwned({ PATH: "/bin", VERA_SERVICES_IMAGE: "services@old", VERA_PROXY_IMAGE: "proxy@old", VERA_HEAD_IMAGE: "kept: compose does not read it" });
  assert.deepEqual(env, { PATH: "/bin", VERA_HEAD_IMAGE: "kept: compose does not read it" });
  assert.deepEqual(Object.keys(DEFAULT_IMAGES).filter((name) => name in env), []);
});

test("the skills service reads the map the sync writes: one file, made before the first up, never overwritten, and named by the service's environment", async () => {
  const { parse } = await import("yaml");
  const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  const skills = compose.services.skills;
  const mount = skills.volumes.find((v) => v.endsWith(":/run/vera/agents.json:ro"));
  assert.ok(mount?.startsWith("${VERA_STATE:-/nonexistent}/agents.json:"), "the file the sync writes in the state directory is the one mounted");
  assert.equal(skills.environment.VERA_AGENTS_FILE, "/run/vera/agents.json");
  assert.equal(skills.environment.HOME, compose.services.watch.environment.HOME, "the rest of the service environment is still the shared one");

  const dir = mkdtempSync(join(tmpdir(), "render-agents-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, (t) => { withoutMemory(t); t.features.skills = true; t.skills = {}; t.credentials.SKILLS_API_KEY = "skills.token"; });
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    renderComposeProfile(tenant, { ...where, preflight: true });
    assert.ok(!existsSync(join(where.outDir, "agents.json")), "a preflight makes nothing");
    renderComposeProfile(tenant, where);
    const file = join(where.outDir, "agents.json");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {}, "a file, not a directory the daemon would make");
    writeFileSync(file, `${JSON.stringify({ chat: "agent_1" })}\n`);
    renderComposeProfile(tenant, where);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { chat: "agent_1" }, "a render never forgets what the sync wrote");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the artifacts service is given the operator key when the credential root has one, and only its own copy; without one the render reports it and goes on", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-operator-"));
  try {
    const tenant = composeTenant({ features: "standard" }, (t) => { t.features.artifacts = true; t.credentials.ARTIFACTS_API_KEY = "artifacts.token"; });
    const root = join(dir, "creds", tenant.id);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "artifacts.token"), "head-key\n");
    const out = join(dir, "state");
    const [without] = renderServiceCredentials(tenant, { outDir: out, clientsDir: join(dir, "creds"), services: ["artifacts"] });
    assert.deepEqual(without.files, ["artifacts.token"]);
    assert.deepEqual(without.missing, ["artifacts-operator.token"]);
    writeFileSync(join(root, "artifacts-operator.token"), "operator-key\n", { mode: 0o600 });
    const [withKey] = renderServiceCredentials(tenant, { outDir: out, clientsDir: join(dir, "creds"), services: ["artifacts", "pages"] });
    assert.deepEqual(withKey.files.sort(), ["artifacts-operator.token", "artifacts.token"]);
    assert.equal(readFileSync(join(out, "svc/artifacts/credentials", tenant.id, "artifacts-operator.token"), "utf8"), "operator-key\n");
    assert.ok(!existsSync(join(out, "svc/pages/credentials", tenant.id, "artifacts-operator.token")), "no other service holds it");
    assert.equal(statSync(join(out, "svc/artifacts/credentials", tenant.id, "artifacts-operator.token")).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- the door the head is reached at --------------------------------------------------------------------------

test("compose.env puts the head behind its door: the two head ports, the root, the door's profile, and the next head's image only while an update names one", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-door-"));
  try {
    const tenant = composeTenant({ features: "minimal", ingress: { kind: "none" } });
    const where = { home: join(dir, "admin"), tenantDir: "/t", clientsDir: "/c", env: {}, values: valuesOf(tenant), outDir: join(dir, "state") };
    mkdirSync(where.outDir, { recursive: true });
    const first = composeProfileLines(tenant, where);
    assert.ok(first.lines.includes("VERA_HEAD_PORT=3081") && first.lines.includes("VERA_HEAD_NEXT_PORT=3082"));
    assert.ok(first.lines.includes(`VERA_ROOT=${dir}`), "the root is where the administrator's home sits");
    assert.ok(first.profiles.includes("head-switch"));
    assert.ok(!first.services.includes("head-switch"), "it is no run-service container: no credentials directory of its own");
    assert.ok(!first.lines.some((l) => l.startsWith("LIBRECHAT_IMAGE_NEXT")), "no update in the middle: no next head");
    writeFileSync(join(where.outDir, "image.next"), "vera-librechat:1.2.0-t.1\n");
    assert.ok(composeProfileLines(tenant, where).lines.includes("LIBRECHAT_IMAGE_NEXT=vera-librechat:1.2.0-t.1"));
    assert.ok(composeProfileLines(tenant, { ...where, env: { VERA_ROOT: "/srv/box" } }).lines.includes("VERA_ROOT=/srv/box"), "the installer's own setting wins");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a render writes the door's files, keeps the head the door points at, and a preflight writes none", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-door-files-"));
  try {
    const tenant = composeTenant({ features: "minimal", ingress: { kind: "none" } });
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    renderComposeProfile(tenant, { ...where, preflight: true });
    assert.ok(!existsSync(join(where.outDir, "head-switch")), "a preflight asks whether a change renders and changes nothing");
    renderComposeProfile(tenant, where);
    assert.match(readFileSync(join(where.outDir, "head-switch/Caddyfile"), "utf8"), /reverse_proxy 127\.0\.0\.1:3081/);
    writeFileSync(join(where.outDir, "head-switch/active"), "3082\n");
    renderComposeProfile(tenant, where);
    assert.match(readFileSync(join(where.outDir, "head-switch/Caddyfile"), "utf8"), /reverse_proxy 127\.0\.0\.1:3082/, "an update moved the door: a render in the middle of it does not move it back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the memory gate reads the sync's voice -> agent map to tag a client voice's writes: the same file as the skills service, made before the first up for a tenant with memory only", async () => {
  const { parse } = await import("yaml");
  const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  const gate = compose.services["memory-gate"];
  assert.ok(gate.volumes.includes("${VERA_STATE:-/nonexistent}/agents.json:/run/vera/agents.json:ro"), "the file the sync writes in the state directory is the one mounted");
  assert.equal(gate.environment.VERA_AGENTS_FILE, "/run/vera/agents.json");

  const dir = mkdtempSync(join(tmpdir(), "render-gate-agents-"));
  try {
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds") };
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } });
    assert.equal(tenant.features.memory, true);
    assert.ok(!tenant.features.skills, "the memory alone is what asks for the file");
    const creds = join(dir, "creds", tenant.id);
    mkdirSync(creds, { recursive: true });
    writeFileSync(join(creds, "hindsight.token"), "hs-token-value\n");
    writeFileSync(join(creds, "anthropic-api-key.secret"), "sk-ant-value\n");
    renderComposeProfile(tenant, { ...where, preflight: true });
    assert.ok(!existsSync(join(where.outDir, "agents.json")), "a preflight makes nothing");
    renderComposeProfile(tenant, where);
    const file = join(where.outDir, "agents.json");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {}, "a file, not a directory the daemon would make");
    writeFileSync(file, `${JSON.stringify({ chat: "agent_1" })}\n`);
    renderComposeProfile(tenant, where);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { chat: "agent_1" }, "a render never forgets what the sync wrote");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a real render makes what the secrets broker is mounted with, once and never again: its service key, the vault key and the directory of retired keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-broker-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, withoutMemory);
    const home = join(dir, "home");
    const where = { outDir: join(dir, "state"), home, svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds"), env: { VERA_CONFIG_HOME: join(home, ".config", "vera") } };
    renderComposeProfile(tenant, { ...where, preflight: true });
    assert.ok(!existsSync(join(where.outDir, "broker.key")), "a preflight makes no key");
    renderComposeProfile(tenant, where);
    const key = readFileSync(join(where.outDir, "broker.key"), "utf8");
    assert.match(key, /^[0-9a-f]{64}\n$/);
    const egressKey = readFileSync(join(where.outDir, "sandbox-egress.key"), "utf8");
    assert.match(egressKey, /^[0-9a-f]{64}\n$/, "the broker is mounted with the sandbox egress key too");
    assert.notEqual(egressKey, key, "a key of its own");
    const jobsKey = readFileSync(join(where.outDir, "sandbox-jobs.key"), "utf8");
    assert.match(jobsKey, /^[0-9a-f]{64}\n$/, "and the key the workspace service mints a run's token with");
    assert.ok(jobsKey !== key && jobsKey !== egressKey, "which is a third, of its own");
    assert.equal(statSync(join(where.outDir, "broker.key")).mode & 0o777, 0o600);
    const vault = join(home, ".config", "vera");
    assert.equal(statSync(join(vault, "vault.key")).mode & 0o777, 0o600);
    assert.ok(statSync(join(vault, "vault-keys")).isDirectory());
    const vaultKey = readFileSync(join(vault, "vault.key"), "utf8");
    renderComposeProfile(tenant, where);
    assert.equal(readFileSync(join(where.outDir, "broker.key"), "utf8"), key, "never replaced");
    assert.equal(readFileSync(join(where.outDir, "sandbox-egress.key"), "utf8"), egressKey, "nor the egress key");
    assert.equal(readFileSync(join(where.outDir, "sandbox-jobs.key"), "utf8"), jobsKey, "nor the jobs key");
    assert.equal(readFileSync(join(vault, "vault.key"), "utf8"), vaultKey, "the vault's key is not touched by a second render");
    // No Settings service, no broker, no keys.
    const off = composeTenant({ features: "minimal", ingress: { kind: "none" } });
    const other = join(dir, "other");
    renderComposeProfile(off, { ...where, outDir: join(other, "state"), home: join(other, "home"), env: { VERA_CONFIG_HOME: join(other, "cfg") } });
    assert.ok(!existsSync(join(other, "state", "broker.key")) && !existsSync(join(other, "cfg")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a workspace with no Settings service still has the sandbox egress and jobs keys to mount, and neither the broker's service key nor a vault: the key is made once and never replaced", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-egress-key-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, withoutMemory);
    tenant.features.workspace = true;
    tenant.features.settings = false;
    const home = join(dir, "home");
    const where = { outDir: join(dir, "state"), home, svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds"), env: { VERA_CONFIG_HOME: join(home, ".config", "vera") } };
    renderComposeProfile(tenant, { ...where, preflight: true });
    assert.ok(!existsSync(join(where.outDir, "sandbox-egress.key")), "a preflight makes no key");
    renderComposeProfile(tenant, where);
    const file = join(where.outDir, "sandbox-egress.key");
    const key = readFileSync(file, "utf8");
    assert.match(key, /^[0-9a-f]{64}\n$/, "a file for compose to mount, not a directory it would make as root");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const jobs = join(where.outDir, "sandbox-jobs.key");
    assert.match(readFileSync(jobs, "utf8"), /^[0-9a-f]{64}\n$/, "the workspace service's own key, which it mounts wherever it runs");
    assert.equal(statSync(jobs).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(where.outDir, "broker.key")), "the service key is not made for a service that does not hold it");
    assert.ok(!existsSync(join(home, ".config", "vera", "vault.key")), "no vault is made for a service that opens none");
    renderComposeProfile(tenant, where);
    assert.equal(readFileSync(file, "utf8"), key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with code reading on, the key of the model relay is made once and copied to the code reader and the websearch service alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-relay-key-"));
  try {
    const tenant = composeTenant({ features: "standard", ingress: { kind: "none" } }, withoutMemory);
    tenant.features.codeReader = true;
    tenant.features.settings = true;
    tenant.credentials.CODE_READER_API_KEY = "code-reader.token";
    const home = join(dir, "home");
    const where = { outDir: join(dir, "state"), home, svcHome: join(dir, "services-home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: join(dir, "creds"), services: ["code-reader", "websearch", "skills"], env: { VERA_CONFIG_HOME: join(home, ".config", "vera") } };
    renderComposeProfile(tenant, where);
    const made = readFileSync(join(where.clientsDir, tenant.id, "model-relay.key"), "utf8");
    assert.match(made, /^[0-9a-f]{64}\n$/);
    for (const service of ["code-reader", "websearch"]) assert.equal(readFileSync(join(where.outDir, "svc", service, "credentials", tenant.id, "model-relay.key"), "utf8"), made, service);
    assert.ok(!existsSync(join(where.outDir, "svc", "skills", "credentials", tenant.id, "model-relay.key")));
    renderComposeProfile(tenant, where);
    assert.equal(readFileSync(join(where.clientsDir, tenant.id, "model-relay.key"), "utf8"), made);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vera Code is in the project only with its flag: a profile, its port, the head's key and its tracker app's credentials; off, the render has no trace of it", () => {
  const block = (t) => {
    Object.assign(t.credentials, { LINEAR_ID: "linear.id", LINEAR_SECRET: "linear.secret", LINEAR_HOOK: "linear.hook" });
    t.code = { port: 18329, installations: [{ id: "personal", tracker: "linear", app: { clientId: "LINEAR_ID", clientSecret: "LINEAR_SECRET", webhookSecret: "LINEAR_HOOK" } }] };
  };
  const on = composeTenant({ features: "minimal", ingress: { kind: "none" } }, (t) => { block(t); t.features.code = true; });
  const off = composeTenant({ features: "minimal", ingress: { kind: "none" } }, block);
  const lines = (tenant) => composeProfileLines(tenant, { home: "/h", tenantDir: "/t", clientsDir: "/c", env: {}, values: valuesOf(tenant) }).lines;
  assert.ok(profilesFor(on, valuesOf(on)).includes("code"));
  assert.ok(lines(on).includes("VERA_CODE_PORT=18329"));
  assert.deepEqual(credentialFilesOf("code", on), ["code-service.key", "linear.hook", "linear.id", "linear.secret"]);
  assert.deepEqual(serviceSpec("code", valuesOf(on), WHERE).command.slice(-2), ["--port", "18329"]);
  assert.ok(!profilesFor(off, valuesOf(off)).includes("code"));
  assert.deepEqual(lines(off).filter((line) => /CODE|=code\b|,code\b/.test(line)), []);
});

test("each head writes its logs in the folder the installation keeps, not in one that goes with the container", () => {
  const { services } = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  for (const name of ["api", "api-next"]) {
    const dir = services[name].environment.find((line) => line.startsWith("LIBRECHAT_LOG_DIR="))?.split("=")[1];
    assert.ok(dir && services[name].volumes.some((volume) => volume.endsWith(`/logs:${dir}`)), name);
  }
});

test("a data folder the daemon made as root is made again only when it is empty", () => {
  const root = mkdtempSync(join(tmpdir(), "foreign-"));
  try {
    const [empty, full] = [join(root, "empty"), join(root, "full")];
    mkdirSync(empty);
    mkdirSync(full);
    writeFileSync(join(full, "data.ms"), "kept");
    const somebodyElse = process.getuid() + 1;
    dropForeignEmpty(empty);
    assert.ok(existsSync(empty), "its own is left");
    for (const dir of [empty, full, join(root, "missing")]) dropForeignEmpty(dir, somebodyElse);
    assert.deepEqual([existsSync(empty), existsSync(join(full, "data.ms"))], [false, true]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("what a service asks the broker for is not written for it, stays through an update's render for the service before it, and moves no restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-asked-"));
  try {
    const tenant = composeTenant({ features: "standard" });
    tenant.features.settings = true;
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    const [name] = askedRefs("websearch", tenant);
    const file = tenant.credentials[name];
    for (const each of Object.values(tenant.credentials)) if (typeof each === "string") writeFileSync(join(clients, tenant.id, each), "value\n");
    const out = join(dir, "state");
    const copy = join(out, "svc/websearch/credentials", tenant.id, file);
    const render = (keepAsked) => renderServiceCredentials(tenant, { outDir: out, clientsDir: clients, services: ["websearch"], keepAsked });
    render(true);
    assert.ok(existsSync(copy), "the release before still reads it until the update has finished");
    render(false);
    assert.ok(!existsSync(copy));
    render(true);
    dropAskedCopies(tenant, { outDir: out });
    assert.ok(!existsSync(copy), "a finished update leaves none");

    const digest = () => serviceInputsDigest("websearch", tenant, { clientsDir: clients, outDir: out });
    ensureAskKeys(tenant, { outDir: out });
    const before = digest();
    writeFileSync(join(clients, tenant.id, file), "rotated\n");
    assert.equal(digest(), before, "a new value is the next ask's: nothing is started again for it");
    rmSync(askKeyFile(out, "websearch"));
    ensureAskKeys(tenant, { outDir: out });
    assert.notEqual(digest(), before, "a key to the broker made again is a new file, which only a container started again reads");
    tenant.features.settings = false;
    render(false);
    assert.ok(existsSync(copy), "with no broker the service keeps its copy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
