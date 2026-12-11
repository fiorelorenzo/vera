import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { realExec } from "./cli.mjs";
import { PRODUCT_PARTS, installEnvText, layoutFor, runInstall, setAdmin, startVoiceBrowsers } from "./install.mjs";
import { PLACEHOLDER_USER_ID, buildTenant } from "./scaffold.mjs";

test("everything of a box is under its root, home included, so a mount of the administrator's home carries it, and the services' home holds none of it", () => {
  const L = layoutFor("/srv/assistant", "vera");
  assert.equal(L.home, "/srv/assistant/admin");
  assert.equal(L.svcHome, "/srv/assistant/home", "the services' home is not the administrator's");
  for (const key of ["installEnv", "tenantsRoot", "tenantDir", "clientsDir", "credentialDir", "vapidFile", "state"]) assert.ok(L[key].startsWith(`${L.home}/`), `${key}: ${L[key]}`);
  assert.equal(L.tenantDir, "/srv/assistant/admin/.config/assistant/tenants/vera");
  assert.equal(L.credentialDir, "/srv/assistant/admin/.config/assistant/credentials/vera");
  assert.equal(L.state, "/srv/assistant/admin/.local/state/assistant/vera");
  assert.equal(L.product, "/srv/assistant/product", "the product copy is read-only for the services, so it sits beside the homes, not in one");
  for (const key of ["installEnv", "tenantsRoot", "tenantDir", "clientsDir", "credentialDir", "vapidFile", "state"]) assert.ok(!L[key].startsWith(`${L.svcHome}/`), `${key} is not under the services' home`);
});

test("install.env keeps what the box has, takes what this run gave, and never writes an empty value", () => {
  const text = installEnvText({ ASSISTANT_REGISTRY: "r.example/team", DOCKER_GID: "999" }, { ASSISTANT_SERVICES_IMAGE: "s:1", DOCKER_GID: "998", ASSISTANT_WORKER_IMAGE: undefined, ASSISTANT_PROXY_IMAGE: "" });
  assert.match(text, /^# Written by/);
  assert.deepEqual(text.split("\n").filter((l) => l && !l.startsWith("#")), ["ASSISTANT_REGISTRY=r.example/team", "ASSISTANT_SERVICES_IMAGE=s:1", "DOCKER_GID=998"]);
  assert.ok(!/~|\$HOME/.test(text), "no home shorthand: systemd and docker env files do not expand it");
});

test("the admin's id replaces the inbox placeholder only, and the admin becomes the owner, keeping the rest of the file as it was", () => {
  const yaml = `# a comment that must survive\ninbox:\n  senders:\n    - name: dispatch\n      tokenRef: T\n      userId: "${PLACEHOLDER_USER_ID}"\n    - name: other\n      tokenRef: U\n      userId: "65f000000000000000000002"\nid: x\n`;
  const out = setAdmin(yaml, { email: "Ada@Example.test", userId: "65f0000000000000000000aa" });
  assert.match(out, /# a comment that must survive/);
  assert.match(out, /userId: "?65f0000000000000000000aa"?/);
  assert.match(out, /65f000000000000000000002/, "another sender's user is not touched");
  assert.match(out, /access:\n  owner: ada@example\.test\n  ownerUserId: "?65f0000000000000000000aa"?/);
  assert.equal(setAdmin(out, { email: "x@example.test", userId: "65f0000000000000000000bb" }), null, "an owner already written and no placeholder left: nothing to change");
  const owned = "access:\n  owner: boss@example.test\n";
  assert.match(setAdmin(owned, { email: "ada@example.test", userId: "u1" }), /owner: boss@example\.test\n  ownerUserId: u1/, "an existing owner is kept");
});

/** A fake machine: `docker`, `node` and the head are scripted; `git` is real, in the temp directory. */
function machine({ imageBuilt = false } = {}) {
  const calls = [];
  const accounts = {};
  // The installation's own Hindsight (LOR-763): the banks made in it, the key each request carried, and the policy each bank holds.
  const hindsight = { banks: {}, keys: new Set(), calls: [] };
  let headUp = false;
  const exec = async (cmd, args, opts = {}) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "git") return realExec(cmd, args, opts);
    if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") return { code: args[2].includes("browser") ? 1 : 0, stdout: "", stderr: "" };
    if (cmd === "docker" && args[0] === "build") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "docker" && args[0] === "compose" && args.includes("up")) { headUp = true; return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "docker" && args[0] === "exec") {
      accounts[args[8]] = { password: opts.input.trim(), id: Object.keys(accounts).length === 0 ? "65f0000000000000000000cc" : "65f0000000000000000000dd", role: Object.keys(accounts).length === 0 ? "ADMIN" : "USER" };
      return { code: 0, stdout: "User created successfully!", stderr: "" };
    }
    if (cmd.endsWith("node") || cmd === "node") {
      writeFileSync(join(opts.env.ASSISTANT_OVERLAY_WORKDIR, "..", "image"), "assistant-librechat:test-assistant.1\n");
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetch = async (url, init = {}) => {
    if (url.startsWith("http://172.30.6.10:8888")) {
      const path = url.slice("http://172.30.6.10:8888".length);
      hindsight.calls.push(`${init.method ?? "GET"} ${path}`);
      if (path === "/health") return { ok: true, status: 200 };
      hindsight.keys.add(init.headers?.authorization);
      const bank = path.match(/^\/v1\/default\/banks\/([^/]+)/)?.[1];
      if (init.method === "PUT") { hindsight.banks[bank] ??= {}; return { ok: true, status: 200, text: async () => "", json: async () => ({}) }; }
      if (init.method === "PATCH") { hindsight.banks[bank] = JSON.parse(init.body).updates; return { ok: true, status: 200, text: async () => "", json: async () => ({ config: hindsight.banks[bank] }) }; }
      return { ok: true, status: 200, text: async () => "", json: async () => ({ config: hindsight.banks[bank] }) };
    }
    if (url.endsWith("/health")) return { ok: headUp, status: headUp ? 200 : 503 };
    if (url.endsWith("/api/auth/login")) {
      const { email, password } = JSON.parse(init.body);
      return accounts[email]?.password === password ? { ok: true, status: 200, json: async () => ({ token: `t-${accounts[email].id}`, user: { id: accounts[email].id } }) } : { ok: false, status: 401 };
    }
    const who = Object.values(accounts).find((a) => `Bearer t-${a.id}` === init.headers?.authorization);
    return { ok: true, status: 200, json: async () => ({ role: who?.role ?? "ADMIN" }) };
  };
  return { calls, exec, fetch, accounts, hindsight };
}

function fakeImageRepo(dir) {
  for (const part of PRODUCT_PARTS) {
    mkdirSync(join(dir, part), { recursive: true });
    writeFileSync(join(dir, part, "marker"), part);
  }
  mkdirSync(join(dir, "deploy/overlay"), { recursive: true });
  mkdirSync(join(dir, "deploy/browser-container"), { recursive: true });
}

test("a full install, in order: layout, tenant, credentials, image, head, first admin, then every service", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "assistant-root");
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  const order = [];
  const log = [];
  try {
    const result = await runInstall({
      parsed: {
        answers: { domain: "assistant.example.test", features: "full", ingress: { kind: "internal" }, browserEgress: ["example.com"] },
        secrets: { anthropicKey: "sk-test" },
        admin: { email: "ada@example.test", name: "Ada" },
        headImage: "head-base:1",
      },
      opts: {
        root, imageRepo, env: { ASSISTANT_SERVICES_IMAGE: "svc:1", ASSISTANT_WORKER_IMAGE: "wrk:1", DOCKER_GID: "999" },
        runRender: async (a) => { order.push(`render ${a.target}`); assert.equal(a.repoRoot, join(root, "product")); },
        runUp: async (a) => { order.push("up"); assert.deepEqual(Object.keys(m.hindsight.banks).sort(), ["assistant-owner", "assistant-team"], "the sync inside `up` reads the memory servers through the head: Hindsight answers and its banks exist before it runs"); writeFileSync(join(root, "admin/.local/state/assistant/assistant/agents.json"), JSON.stringify({ chat: "agent_abc" })); assert.equal(a.compose, join(root, "product/deploy/compose/compose.yml")); return { exitCode: 0 }; },
      },
      io: { log: (l) => log.push(l), exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });

    const L = result.layout;
    // The product copy is what the compose project mounts from the host.
    for (const part of PRODUCT_PARTS) assert.equal(readFileSync(join(L.product, part, "marker"), "utf8"), part);
    assert.match(readFileSync(L.installEnv, "utf8"), /ASSISTANT_SERVICES_IMAGE=svc:1/);

    // The Settings service's audit key is made by the installer, on the administrator's side only.
    assert.equal(statSync(join(L.configHome, "audit", "assistant.key")).mode & 0o777, 0o600);
    assert.match(readFileSync(join(L.configHome, "audit", "assistant.key"), "utf8").trim(), /^[0-9a-f]{64}$/);
    // The services' home exists and holds no configuration or state of the administrator.
    assert.ok(existsSync(join(L.svcHome, "projects")) && existsSync(join(L.svcHome, ".cache/tmp")));
    assert.ok(!existsSync(join(L.svcHome, ".config")) && !existsSync(join(L.svcHome, ".local/state/assistant")));
    // The tenant loads with the real schema, and the admin's id is in its inbox.
    const tenant = loadTenant(L.tenantDir);
    assert.equal(tenant.deploy.profile, "compose");
    assert.equal(tenant.inbox.senders[0].userId, "65f0000000000000000000cc");
    assert.notEqual(tenant.inbox.senders[0].userId, PLACEHOLDER_USER_ID);
    assert.equal(tenant.access.owner, "ada@example.test");
    assert.equal(tenant.access.ownerUserId, "65f0000000000000000000cc", "the creator is the owner, with their head id, in the same step as the inbox");
    assert.ok(existsSync(join(L.tenantsRoot, ".git")), "the tenants root is a git repository");
    const gitLog = (await realExec("git", ["log", "--format=%s"], { cwd: L.tenantsRoot })).stdout.trim().split("\n");
    assert.deepEqual(gitLog, ["install: the first admin is the owner and the inbox delivers to them", "install: tenant assistant"]);

    // Credentials: made, private, and the typed key is the one in the file.
    assert.equal(readFileSync(join(L.credentialDir, "anthropic-api-key.secret"), "utf8").trim(), "sk-test");
    assert.equal(statSync(join(L.credentialDir, "anthropic-api-key.secret")).mode & 0o777, 0o600);
    assert.equal(statSync(L.credentialDir).mode & 0o777, 0o700);
    assert.match(readFileSync(join(L.credentialDir, "librechat-login"), "utf8"), /^email: ada@example\.test\npass: .{20}\n$/);
    assert.equal(result.adminPassword.length, 20, "generated, and handed back once to be printed");
    assert.ok(JSON.parse(readFileSync(L.vapidFile, "utf8")).privateKeyJwk.d);

    // The order of the machine: image, browser image, the head alone, the admin, then the stack.
    const calls = m.calls.filter((c) => !c.startsWith("git "));
    const at = (needle) => calls.findIndex((c) => c.includes(needle));
    assert.ok(at("image inspect head-base:1") < at("overlay/build.mjs") || at("overlay/build.mjs") > -1);
    assert.ok(at("build.mjs --tenant assistant --base head-base:1") > -1, calls.join("\n"));
    assert.ok(at("build -t assistant-browser:") > at("build.mjs"), "the browser image is built after the head's");
    assert.ok(at("up -d api mongodb") > at("build -t assistant-browser:"));
    assert.ok(at("exec -i assistant-librechat npm run --silent create-user") > at("up -d api mongodb"), "the admin is made once the head answers");
    assert.deepEqual(order, ["render all", "up"]);
    assert.ok(at("up -d hindsight memory-gate") > at("exec -i assistant-librechat npm run --silent create-user"), "Hindsight starts after the head and the admin, before the stack's sync");

    // Memory (LOR-763): the owner's archive and the group's are made in the installation's own Hindsight, with its own key, and Memory Defense on, after the stack is up.
    assert.deepEqual(Object.keys(m.hindsight.banks).sort(), ["assistant-owner", "assistant-team"]);
    for (const bank of Object.values(m.hindsight.banks)) assert.deepEqual(bank.memory_defense, { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] });
    assert.deepEqual([...m.hindsight.keys], [`Bearer ${readFileSync(join(L.credentialDir, "hindsight.token"), "utf8").trim()}`], "Hindsight's own key, never the head's or the gate's");
    assert.match(readFileSync(join(L.credentialDir, "hindsight.token"), "utf8"), /^[0-9a-f]{64}\n$/);
    assert.ok(log.includes("memory banks ready, Memory Defense on: assistant-owner, assistant-team"));
    assert.equal(result.url, "https://assistant.example.test");
    assert.match(result.caCert, /docker cp assistant-proxy:/);
    assert.deepEqual(result.unset, []);

    // Run it again: the same tenant, the same credentials, the same admin, nothing created twice.
    const again = machine();
    const pw = readFileSync(join(L.credentialDir, "librechat-login"), "utf8");
    again.accounts["ada@example.test"] = { password: pw.match(/pass: (.*)/)[1], id: "65f0000000000000000000cc", role: "ADMIN" };
    const second = await runInstall({
      parsed: { answers: { domain: "assistant.example.test", features: "full" }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root, imageRepo, env: {}, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: again.exec, fetch: again.fetch, sleep: async () => {} },
    });
    assert.equal(second.adminPassword, undefined, "no new password");
    assert.deepEqual(second.created, []);
    assert.ok(!again.calls.some((c) => c.includes("create-user")), "no second admin");
    assert.ok(!again.calls.some((c) => c.includes("build.mjs")), "the head image is kept");
    assert.equal(readFileSync(join(L.credentialDir, "librechat-login"), "utf8"), pw);
    assert.deepEqual(Object.keys(again.hindsight.banks).sort(), ["assistant-owner", "assistant-team"], "the banks are made again, idempotently: a PUT of a bank that exists keeps it");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a credential the person did not provide is written as an unset marker and reported, never invented", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  try {
    const result = await runInstall({
      parsed: { answers: { domain: "assistant.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: {}, skipUp: true, runRender: async () => {}, runUp: async () => { throw new Error("skipped"); } },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
    assert.ok(!m.calls.some((c) => c.startsWith("docker compose")), "--skip-up starts nothing");
    assert.deepEqual(result.unset, ["ANTHROPIC_API_KEY"]);
    assert.match(readFileSync(join(result.layout.credentialDir, "anthropic-api-key.secret"), "utf8"), /unset-add-it-in-settings/);
    assert.ok(!m.calls.some((c) => c.includes("assistant-browser")), "a tenant with no browser builds no browser image");
    assert.deepEqual(m.hindsight.calls, [], "no memory, no Hindsight to ask");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("without a head image the install stops before touching Docker, naming the setting", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  try {
    await assert.rejects(
      runInstall({ parsed: { answers: { domain: "assistant.example.test", features: "minimal" }, secrets: {}, admin: { email: "a@example.test" } }, opts: { root: join(base, "r"), imageRepo, env: {}, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) }, io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} } }),
      /no head image: pass --head-image/,
    );
    assert.ok(!m.calls.some((c) => c.startsWith("docker compose")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("--dry-run changes nothing", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const m = machine();
  try {
    await runInstall({ parsed: { answers: { domain: "assistant.example.test" }, secrets: {}, admin: {} }, opts: { root: join(base, "r"), dryRun: true, env: {}, imageRepo: base }, io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} } });
    assert.ok(!existsSync(join(base, "r")));
    assert.deepEqual(m.calls, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a second install with a new head image builds the head again; with the same one it keeps it", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "r");
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  try {
    const run = async (headImage, m = machine()) => {
      await runInstall({
        parsed: { answers: { domain: "assistant.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage },
        opts: { root, imageRepo, env: {}, skipUp: true, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
        io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
      });
      return m;
    };
    const first = await run("head-base:1");
    assert.ok(first.calls.some((c) => c.includes("build.mjs") && c.includes("--base head-base:1")));
    const same = await run("head-base:1");
    assert.ok(!same.calls.some((c) => c.includes("build.mjs")), "the same base: kept");
    const next = await run("head-base:2");
    assert.ok(next.calls.some((c) => c.includes("build.mjs") && c.includes("--base head-base:2")), "a new base: the head is built on it");
    assert.equal(readFileSync(join(root, "admin/.local/state/assistant/assistant/image.base"), "utf8").trim(), "head-base:2");
    // A reference under the registry is pulled every time, so a tag that moved is the one that is used.
    const m = machine();
    await runInstall({
      parsed: { answers: { domain: "assistant.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "r.example/team/librechat:9" },
      opts: { root, imageRepo, env: { ASSISTANT_REGISTRY: "r.example/team" }, skipUp: true, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
    assert.ok(m.calls.includes("docker pull r.example/team/librechat:9"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the browser voices are asked for after the services are up and before anything reads their tools, each by name, and a tenant with no container browser starts nothing (LOR-768)", async () => {
  const events = [];
  const asked = new Map();
  const io = {
    log: (l) => events.push(`log ${l}`),
    exec: async (cmd, args) => { events.push(`${cmd} ${args.slice(-2).join(" ")}`); return { code: 0, stdout: "", stderr: "" }; },
    // The first answer of each browser is "not yet": the broker is still starting it.
    fetch: async (url, init) => {
      const profile = JSON.parse(init.body).profile;
      asked.set(profile, (asked.get(profile) ?? 0) + 1);
      events.push(`ensure ${profile}`);
      return { ok: asked.get(profile) > 1 };
    },
    sleep: async () => {},
  };
  await startVoiceBrowsers({ io, tenant: { containerBrowser: { voices: { chat: {}, work: {} } } }, composeArgs: ["compose", "-f", "c.yml"], log: io.log });
  assert.deepEqual(events.filter((e) => !e.startsWith("log")), ["docker up -d", "ensure chat", "ensure chat", "ensure work", "ensure work"], "the services first, then one browser at a time until it answers");
  assert.deepEqual(events.filter((e) => e.startsWith("log")), ["log browser chat is up", "log browser work is up"]);
  events.length = 0;
  await startVoiceBrowsers({ io, tenant: {}, composeArgs: [], log: io.log });
  assert.deepEqual(events, [], "no container browser: nothing is started");
});
