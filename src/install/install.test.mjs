import { createHash } from "node:crypto";
import { embeddingIsLocal } from "../services/memory-gate/embedding-model.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, statSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadTenant } from "../tenant/tenant.mjs";
import { stubAws } from "../providers/aws.fixture.mjs";
import { realExec } from "./cli.mjs";
import { PRODUCT_PARTS, installEnvText, layoutFor, runInstall, setAdmin, startVoiceBrowsers } from "./install.mjs";
import { PLACEHOLDER_USER_ID, buildTenant } from "./scaffold.mjs";

test("everything of a box is under its root, home included, so a mount of the administrator's home carries it, and the services' home holds none of it", () => {
  const L = layoutFor("/srv/vera", "vera");
  assert.equal(L.home, "/srv/vera/admin");
  assert.equal(L.svcHome, "/srv/vera/home", "the services' home is not the administrator's");
  for (const key of ["installEnv", "tenantsRoot", "tenantDir", "clientsDir", "credentialDir", "vapidFile", "state"]) assert.ok(L[key].startsWith(`${L.home}/`), `${key}: ${L[key]}`);
  assert.equal(L.tenantDir, "/srv/vera/admin/.config/vera/tenants/vera");
  assert.equal(L.credentialDir, "/srv/vera/admin/.config/vera/credentials/vera");
  assert.equal(L.state, "/srv/vera/admin/.local/state/vera/vera");
  assert.equal(L.product, "/srv/vera/product", "the product copy is read-only for the services, so it sits beside the homes, not in one");
  for (const key of ["installEnv", "tenantsRoot", "tenantDir", "clientsDir", "credentialDir", "vapidFile", "state"]) assert.ok(!L[key].startsWith(`${L.svcHome}/`), `${key} is not under the services' home`);
});

test("install.env keeps what the box has, takes what this run gave, and never writes an empty value", () => {
  const text = installEnvText({ VERA_REGISTRY: "r.example/team", DOCKER_GID: "999" }, { VERA_SERVICES_IMAGE: "s:1", DOCKER_GID: "998", VERA_WORKER_IMAGE: undefined, VERA_PROXY_IMAGE: "" });
  assert.match(text, /^# Written by/);
  assert.deepEqual(text.split("\n").filter((l) => l && !l.startsWith("#")), ["DOCKER_GID=998", "VERA_REGISTRY=r.example/team", "VERA_SERVICES_IMAGE=s:1"]);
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
  // The installation's own Hindsight: the banks made in it, the key each request carried, and the policy each bank holds.
  const hindsight = { banks: {}, keys: new Set(), calls: [] };
  let headUp = false;
  const exec = async (cmd, args, opts = {}) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "git") return realExec(cmd, args, opts);
    if (cmd === "docker" && args[0] === "image" && args[1] === "inspect") return { code: args[2].includes("browser") ? 1 : 0, stdout: "", stderr: "" };
    if (cmd === "docker" && args[0] === "build") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "docker" && args[0] === "compose" && args.includes("up")) { headUp = true; return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "docker" && args[0] === "exec" && args[6] === "oidc-accounts") {
      // The fork's script: the sync account is the one account of an empty head, an ADMIN, made with the password on stdin.
      if (args[8] !== "sync-account") return { code: 1, stdout: "", stderr: `unexpected ${args[8]}` };
      const email = args[9];
      const created = !accounts[email];
      accounts[email] = { password: opts.input.trim(), id: "65f0000000000000000000ee", role: "ADMIN" };
      return { code: 0, stdout: `Warming up the engines...\nVERA_RESULT ${JSON.stringify({ command: "sync-account", created, id: accounts[email].id })}\n`, stderr: "" };
    }
    if (cmd === "docker" && args[0] === "exec") {
      accounts[args[8]] = { password: opts.input.trim(), id: Object.keys(accounts).length === 0 ? "65f0000000000000000000cc" : "65f0000000000000000000dd", role: Object.keys(accounts).length === 0 ? "ADMIN" : "USER" };
      return { code: 0, stdout: "User created successfully!", stderr: "" };
    }
    if (cmd.endsWith("node") || cmd === "node") {
      writeFileSync(join(opts.env.VERA_OVERLAY_WORKDIR, "..", "image"), "vera-librechat:test-vera.1\n");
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
  writeFileSync(join(dir, "deploy/compose/compose.yml"), "services:\n  mongodb: { image: mongo:1 }\n  head-switch: { image: \"${VERA_PROXY_IMAGE:-caddy:1}\" }\n  hindsight: { image: hindsight:1 }\n  meilisearch: { image: meilisearch:1 }\n");
}

test("a full install, in order: layout, tenant, credentials, image, head, first admin, then every service", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "vera-root");
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  const order = [];
  const log = [];
  try {
    const result = await runInstall({
      parsed: {
        answers: { domain: "vera.example.test", features: "full", ingress: { kind: "internal" }, browserEgress: ["example.com"] },
        secrets: { anthropicKey: "sk-test" },
        admin: { email: "ada@example.test", name: "Ada" },
        headImage: "head-base:1",
      },
      opts: {
        root, imageRepo, env: { VERA_SERVICES_IMAGE: "svc:1", VERA_WORKER_IMAGE: "wrk:1", DOCKER_GID: "999" },
        runRender: async (a) => { order.push(`render ${a.target}`); assert.equal(a.repoRoot, join(root, "product")); },
        runUp: async (a) => { order.push("up"); assert.deepEqual(Object.keys(m.hindsight.banks).sort(), ["vera-owner", "vera-team"], "the sync inside `up` reads the memory servers through the head: Hindsight answers and its banks exist before it runs"); writeFileSync(join(root, "admin/.local/state/vera/vera/agents.json"), JSON.stringify({ chat: "agent_abc" })); assert.equal(a.compose, join(root, "product/deploy/compose/compose.yml")); return { exitCode: 0 }; },
      },
      io: { log: (l) => log.push(l), exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });

    const L = result.layout;
    // The product copy is what the compose project mounts from the host.
    for (const part of PRODUCT_PARTS) assert.equal(readFileSync(join(L.product, part, "marker"), "utf8"), part);
    assert.match(readFileSync(L.installEnv, "utf8"), /VERA_SERVICES_IMAGE=svc:1/);

    // The Settings service's audit key is made by the installer, on the administrator's side only.
    assert.equal(statSync(join(L.configHome, "audit", "vera.key")).mode & 0o777, 0o600);
    assert.match(readFileSync(join(L.configHome, "audit", "vera.key"), "utf8").trim(), /^[0-9a-f]{64}$/);
    // The services' home exists and holds no configuration or state of the administrator.
    assert.ok(existsSync(join(L.svcHome, ".cache/tmp")) && !existsSync(join(L.svcHome, "projects")));
    assert.ok(!existsSync(join(L.svcHome, ".config")) && !existsSync(join(L.svcHome, ".local/state/vera")));
    // The tenant loads with the real schema, and the admin's id is in its inbox.
    const tenant = loadTenant(L.tenantDir);
    assert.equal(tenant.inbox.senders[0].userId, "65f0000000000000000000cc");
    assert.notEqual(tenant.inbox.senders[0].userId, PLACEHOLDER_USER_ID);
    assert.equal(tenant.access.owner, "ada@example.test");
    assert.equal(tenant.access.ownerUserId, "65f0000000000000000000cc", "the creator is the owner, with their head id, in the same step as the inbox");
    assert.ok(existsSync(join(L.tenantsRoot, ".git")), "the tenants root is a git repository");
    const gitLog = (await realExec("git", ["log", "--format=%s"], { cwd: L.tenantsRoot })).stdout.trim().split("\n");
    assert.deepEqual(gitLog, ["install: the first admin is the owner and the inbox delivers to them", "install: tenant vera"]);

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
    assert.ok(at("build.mjs --tenant vera --base head-base:1") > -1, calls.join("\n"));
    assert.ok(at("build -t vera-browser:") > at("build.mjs"), "the browser image is built after the head's");
    assert.ok(at("up -d api mongodb") > at("build -t vera-browser:"));
    assert.ok(at("exec -i vera-librechat npm run --silent create-user") > at("up -d api mongodb"), "the admin is made once the head answers");
    assert.deepEqual(order, ["render all", "up"]);
    assert.ok(at("up -d hindsight memory-gate") > at("exec -i vera-librechat npm run --silent create-user"), "Hindsight starts after the head and the admin, before the stack's sync");

    // Memory: the owner's archive and the group's are made in the installation's own Hindsight, with its own key, and Memory Defense on, after the stack is up.
    assert.deepEqual(Object.keys(m.hindsight.banks).sort(), ["vera-owner", "vera-team"]);
    for (const bank of Object.values(m.hindsight.banks)) assert.deepEqual(bank.memory_defense, { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] });
    assert.deepEqual([...m.hindsight.keys], [`Bearer ${readFileSync(join(L.credentialDir, "hindsight.token"), "utf8").trim()}`], "Hindsight's own key, never the head's or the gate's");
    assert.match(readFileSync(join(L.credentialDir, "hindsight.token"), "utf8"), /^[0-9a-f]{64}\n$/);
    assert.ok(log.includes("memory banks ready, Memory Defense on: vera-owner, vera-team"));
    assert.equal(result.url, "https://vera.example.test");
    assert.match(result.caCert, /docker cp vera-proxy:/);
    assert.deepEqual(result.unset, []);

    // Run it again: the same tenant, the same credentials, the same admin, nothing created twice.
    const again = machine();
    const pw = readFileSync(join(L.credentialDir, "librechat-login"), "utf8");
    again.accounts["ada@example.test"] = { password: pw.match(/pass: (.*)/)[1], id: "65f0000000000000000000cc", role: "ADMIN" };
    // The installation had the Cloudflare tunnel on an earlier release: its container still runs and its token is still in the state directory.
    writeFileSync(join(L.state, "tunnel.env"), "TUNNEL_TOKEN=x\n");
    const exec = async (cmd, args, opts) => {
      const answer = await again.exec(cmd, args, opts);
      return args[0] === "ps" && args.includes("label=com.docker.compose.service=tunnel") ? { code: 0, stdout: "c9\n", stderr: "" } : answer;
    };
    const second = await runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "full" }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root, imageRepo, env: {}, runRender: async () => {}, runUp: async () => { again.calls.push("up (doctor)"); return { exitCode: 0 }; } },
      io: { log: () => {}, exec, fetch: again.fetch, sleep: async () => {} },
    });
    assert.ok(again.calls.indexOf("docker rm -f c9") > -1 && again.calls.indexOf("docker rm -f c9") < again.calls.indexOf("up (doctor)"), "the tunnel's container goes before the check asks through the door");
    assert.equal(existsSync(join(L.state, "tunnel.env")), false);
    assert.equal(second.adminPassword, undefined, "no new password");
    assert.deepEqual(second.created, []);
    assert.ok(!again.calls.some((c) => c.includes("create-user")), "no second admin");
    assert.ok(!again.calls.some((c) => c.includes("build.mjs")), "the head image is kept");
    assert.equal(readFileSync(join(L.credentialDir, "librechat-login"), "utf8"), pw);
    assert.deepEqual(Object.keys(again.hindsight.banks).sort(), ["vera-owner", "vera-team"], "the banks are made again, idempotently: a PUT of a bank that exists keeps it");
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
      parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: {}, skipUp: true, runRender: async () => {}, runUp: async () => { throw new Error("skipped"); } },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
    assert.ok(!m.calls.some((c) => c.startsWith("docker compose")), "--skip-up starts nothing");
    assert.deepEqual(result.unset, ["ANTHROPIC_API_KEY"]);
    assert.match(readFileSync(join(result.layout.credentialDir, "anthropic-api-key.secret"), "utf8"), /unset-add-it-in-settings/);
    assert.ok(!m.calls.some((c) => c.includes("vera-browser")), "a tenant with no browser builds no browser image");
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
      runInstall({ parsed: { answers: { domain: "vera.example.test", features: "minimal" }, secrets: {}, admin: { email: "a@example.test" } }, opts: { root: join(base, "r"), imageRepo, env: {}, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) }, io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} } }),
      /no head image: pass --head-image/,
    );
    assert.ok(!m.calls.some((c) => c.startsWith("docker compose")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a 2 GB host with the standard preset is warned in the install's own log and in its result, and the install still goes on", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  const log = [];
  const exec = async (cmd, args, opts) => (cmd === "docker" && args[0] === "info" ? { code: 0, stdout: JSON.stringify({ Architecture: "x86_64", MemTotal: 2 * 2 ** 30, NCPU: 2 }), stderr: "" } : m.exec(cmd, args, opts));
  const reached = [];
  const fetch = async (url, init) => {
    if (init?.method === "HEAD") { reached.push(url); if (url.includes("huggingface")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); return { ok: false, status: 401 }; }
    return m.fetch(url, init);
  };
  try {
    const result = await runInstall({
      parsed: { answers: { domain: "vera.example.test" }, secrets: { anthropicKey: "sk-test" }, admin: { email: "ada@example.test", name: "Ada" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: { VERA_REGISTRY: "ghcr.io/owner", VERA_SERVICES_IMAGE: "svc:1", DOCKER_GID: "999" }, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: (l) => log.push(l), exec, fetch, sleep: async () => {} },
    });
    assert.equal(result.preflight.length, 2);
    assert.match(result.preflight[0], /2\.0 GiB of memory.*memory \(Hindsight\)/);
    assert.match(result.preflight[1], /huggingface\.co cannot be reached from this host \(ENOTFOUND\)/);
    assert.ok(reached.includes("https://ghcr.io/v2/") && reached.includes("https://api.anthropic.com"), "the registry and the model endpoint are asked");
    assert.ok(log.some((l) => l.startsWith("preflight warning: ")), "the warnings are in the log as they are found");
    assert.ok(log.some((l) => /^wrote tenant vera/.test(l)), "and the install went on to write the tenant");
    assert.ok(log.findIndex((l) => l.startsWith("preflight")) < log.findIndex((l) => /^wrote tenant vera/.test(l)), "before it changes anything of the tenant");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("--embedding-model copies the files into Hindsight's volume before Hindsight starts, and no huggingface.co is asked about", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const model = join(base, "e5");
  mkdirSync(model, { recursive: true });
  writeFileSync(join(model, "config.json"), "{}");
  const m = machine();
  const events = [];
  const exec = async (cmd, args, opts) => {
    const result = await m.exec(cmd, args, opts);
    const line = [cmd, ...args].join(" ");
    if (cmd === "docker" && args[0] === "inspect") return { code: 0, stdout: "vera_hindsight-data\n", stderr: "" };
    if (/ create hindsight$| up -d hindsight |^docker run .*:\/model:ro/.test(line)) events.push(line.includes(":/model:ro") ? "seed" : line.includes(" create ") ? "create" : "start");
    return result;
  };
  const reached = [];
  const fetch = async (url, init) => (init?.method === "HEAD" ? (reached.push(url), { ok: true, status: 200 }) : m.fetch(url, init));
  try {
    const result = await runInstall({
      parsed: { answers: { domain: "vera.example.test", ingress: { kind: "none" } }, secrets: { anthropicKey: "sk-test" }, admin: { email: "ada@example.test", name: "Ada" }, headImage: "head-base:1", embeddingModel: model },
      opts: { root: join(base, "r"), imageRepo, env: {}, embeddingFiles: [[createHash("sha256").update("{}").digest("hex"), "config.json"]], runRender: async () => { events.push("render"); }, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec, fetch, sleep: async () => {} },
    });
    assert.deepEqual(events, ["render", "create", "seed", "render", "start"]);
    assert.ok(embeddingIsLocal(result.layout.state), "the render after the copy keeps Hindsight offline");
    assert.ok(!reached.some((url) => url.includes("huggingface")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a wrong model directory stops the install before anything is written", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const m = machine();
  try {
    await assert.rejects(
      runInstall({ parsed: { answers: { domain: "vera.example.test" }, secrets: {}, admin: {}, embeddingModel: join(base, "nothing") }, opts: { root: join(base, "r"), env: {}, imageRepo: base }, io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} } }),
      /config\.json is missing/,
    );
    assert.ok(!existsSync(join(base, "r")));
    assert.deepEqual(m.calls, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("images loaded on a host with no internet: the web search check is left out, and a loaded browser image is not built", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  const exec = async (cmd, args, opts) => (cmd === "docker" && args[0] === "image" && args[1] === "inspect" ? { code: 0, stdout: "", stderr: "" } : m.exec(cmd, args, opts));
  const fetch = async (url, init) => {
    if (init?.method === "HEAD") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "EAI_AGAIN" } });
    return m.fetch(url, init);
  };
  try {
    const result = await runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "full", ingress: { kind: "none" }, browserEgress: ["example.com"] }, secrets: { anthropicKey: "sk-test" }, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: { VERA_IMAGES_PRELOADED: "1" }, skipUp: true, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec, fetch, sleep: async () => {} },
    });
    const tenant = readFileSync(join(result.layout.tenantDir, "tenant.yaml"), "utf8");
    assert.ok(tenant.includes("websearch") && !tenant.includes("web_fetch"));
    assert.ok(!m.calls.some((c) => c.startsWith("docker build") || c.startsWith("docker pull")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("--dry-run changes nothing", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const m = machine();
  try {
    await runInstall({ parsed: { answers: { domain: "vera.example.test" }, secrets: {}, admin: {} }, opts: { root: join(base, "r"), dryRun: true, env: {}, imageRepo: base }, io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} } });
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
        parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage },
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
    assert.equal(readFileSync(join(root, "admin/.local/state/vera/vera/image.base"), "utf8").trim(), "head-base:2");
    // A reference under the registry is pulled every time, so a tag that moved is the one that is used.
    const m = machine();
    await runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "r.example/team/librechat:9" },
      opts: { root, imageRepo, env: { VERA_REGISTRY: "r.example/team" }, skipUp: true, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
    assert.ok(m.calls.includes("docker pull r.example/team/librechat:9"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the browser voices are asked for after the services are up and before anything reads their tools, each by name, and a tenant with no container browser starts nothing", async () => {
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

test("an install with company sign-in makes the syncs' account, never a password admin, and leaves the owner to bind at their first sign-in", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  const run = (secrets = { oidcClientId: "client-id-1", oidcClientSecret: "client-secret-1" }, machineOf = m) =>
    runInstall({
      parsed: {
        answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" }, auth: { kind: "oidc", provider: "google", allowedDomains: ["example.test"] } },
        secrets: { anthropicKey: "sk-test", ...secrets },
        admin: { email: "ada@example.test", name: "Ada" },
        headImage: "head-base:1",
      },
      opts: { root: join(base, "r"), imageRepo, env: {}, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: machineOf.exec, fetch: machineOf.fetch, sleep: async () => {} },
    });
  try {
    const result = await run();
    const L = result.layout;
    const tenant = loadTenant(L.tenantDir);
    assert.equal(tenant.auth.kind, "oidc");
    assert.equal(tenant.access.owner, "ada@example.test");
    assert.equal(tenant.access.ownerUserId, undefined, "nobody has signed in: no id to record");
    assert.equal(tenant.inbox, undefined, "the minimal preset has no inbox; the placeholder is for the presets that do");

    // The credentials: the client the person gave, a session secret made here, all private.
    assert.equal(readFileSync(join(L.credentialDir, "oidc-client-id.secret"), "utf8").trim(), "client-id-1");
    assert.equal(readFileSync(join(L.credentialDir, "oidc-client-secret.secret"), "utf8").trim(), "client-secret-1");
    assert.match(readFileSync(join(L.credentialDir, "openid-session-secret.secret"), "utf8"), /^[0-9a-f]{64}\n$/);
    assert.equal(statSync(join(L.credentialDir, "openid-session-secret.secret")).mode & 0o777, 0o600);
    assert.deepEqual(result.unset, []);

    // The head is given the account its syncs sign in with, once it answers; the owner's password account is never made.
    const exec = m.calls.filter((c) => c.startsWith("docker exec"));
    assert.equal(exec.length, 1);
    assert.match(exec[0], /^docker exec -i vera-librechat npm run --silent oidc-accounts -- sync-account vera-sync@vera\.example\.test Vera sync vera-sync$/);
    assert.ok(!m.calls.some((c) => c.includes("create-user")));
    assert.ok(m.calls.findIndex((c) => c.startsWith("docker exec")) > m.calls.findIndex((c) => c.includes("up -d api mongodb")));
    const login = readFileSync(join(L.credentialDir, "librechat-login"), "utf8");
    assert.match(login, /^email: vera-sync@vera\.example\.test\npass: .{20}\n$/);
    const password = login.match(/pass: (.*)/)[1];
    assert.equal(m.accounts["vera-sync@vera.example.test"].password, password, "the password on the account is the one in the login file, handed over on stdin");
    assert.ok(!m.calls.some((c) => c.includes(password)), "never an argument");
    assert.equal(result.adminPassword, undefined, "no password to print for the owner");
    assert.deepEqual(result.signIn, { kind: "oidc", owner: "ada@example.test" });

    // A second run keeps the account's password: the login file and the account still agree.
    const again = machine();
    await run({}, again);
    assert.equal(readFileSync(join(L.credentialDir, "librechat-login"), "utf8"), login);
    assert.equal(again.accounts["vera-sync@vera.example.test"].password, password);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an install with company sign-in and no OAuth client yet starts, and names the two credentials left to Settings", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const m = machine();
  try {
    const result = await runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" }, auth: { kind: "oidc", provider: "google", allowedDomains: ["example.test"] } }, secrets: { anthropicKey: "sk" }, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: {}, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
    assert.deepEqual(result.unset.sort(), ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("on a host with no internet, a database or door image that was not loaded stops the install before anything is written", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-missing-"));
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const exec = async (cmd, args) => ({ code: cmd === "docker" && args[1] === "inspect" && ["mongo:1", "caddy:1"].includes(args[2]) ? 1 : 0, stdout: "", stderr: "" });
  const run = (fetch) =>
    runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root: join(base, "r"), imageRepo, env: { VERA_IMAGES_PRELOADED: "1", VERA_SERVICES_IMAGE: "vera-services:1.4.0" } },
      io: { log: () => {}, exec, fetch, sleep: async () => {} },
    });
  try {
    await assert.rejects(
      run(async () => { throw new TypeError("fetch failed"); }),
      // Nothing of --features standard would do without them, so it is not offered.
      (error) => /mongo:1, caddy:1 are not on this machine/.test(error.message) && !error.message.includes("--features"),
    );
    assert.ok(!existsSync(join(base, "r")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a full install from loaded images stops before writing anything when an image of the product is not loaded, and names it", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-missing-"));
  const exec = async (cmd, args) => ({ code: cmd === "docker" && args[1] === "inspect" && args[2].startsWith("vera-sandbox") ? 1 : 0, stdout: "", stderr: "" });
  try {
    await assert.rejects(
      runInstall({
        parsed: { answers: { domain: "vera.example.test", features: "full", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
        opts: { root: join(base, "r"), imageRepo: base, env: { VERA_IMAGES_PRELOADED: "1", VERA_SERVICES_IMAGE: "vera-services:1.4.0" } },
        io: { log: () => {}, exec, fetch: async () => ({ ok: true }), sleep: async () => {} },
      }),
      /vera-sandbox:1\.4\.0 is not on this machine/,
    );
    assert.ok(!existsSync(join(base, "r")));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("an install run again with an older release or version than the running one writes nothing", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "r");
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  try {
    const record = join(root, "admin/.local/state/vera/vera/update/release.json");
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, JSON.stringify({ version: "1.4.0" }));
    for (const env of [{ VERA_RELEASE_VERSION: "1.3.0" }, { VERA_SERVICES_IMAGE: "vera-services:1.4.0-rc.1" }]) {
      const m = machine();
      await assert.rejects(runInstall({
        parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
        opts: { root, imageRepo, env, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
        io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
      }), /runs 1\.4\.0 and this command names 1\.(3\.0|4\.0-rc\.1), which is older.*veractl rollback/);
      assert.deepEqual(m.calls, []);
      assert.ok(!existsSync(join(root, "product")));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const EU_SONNET = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
/** The instance role and Bedrock in eu-central-1: nothing answers in another region. */
const awsDouble = () => {
  const aws = stubAws({ role: { name: "vera-host", accessKeyId: "ASIAEXAMPLE", secretAccessKey: "example-secret", sessionToken: "example-token" } });
  return { calls: aws.calls, fetch: (url, init) => (new URL(url).host.startsWith("bedrock-runtime.eu-nowhere-1.") ? Promise.reject(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } })) : aws.fetch(url, init)) };
};
const compatibleDouble = async (url, init) => {
  const { model } = JSON.parse(init.body);
  if (url !== "http://10.0.0.20:8000/v1/chat/completions" || init.headers.authorization !== "Bearer local-key") return new Response("no", { status: 401 });
  if (model !== "my-model") return new Response('{"error":"no such model"}', { status: 404 });
  return new Response(JSON.stringify({ choices: [{ message: { content: "pong" }, finish_reason: "stop" }] }));
};
const startOn = async (provider, { chatModel, modelFetch, secrets = {} }) => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "r");
  fakeImageRepo(join(base, "image"));
  const m = machine();
  const run = () => runInstall({
    parsed: { answers: { domain: "vera.example.test", features: "standard", ingress: { kind: "none" }, provider, chatModel }, secrets, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
    opts: { root, imageRepo: join(base, "image"), env: {}, runRender: async () => {}, runUp: async () => { writeFileSync(join(root, "admin/.local/state/vera/vera/agents.json"), JSON.stringify({ chat: "agent_abc" })); return { exitCode: 0 }; } },
    io: { log: () => {}, exec: m.exec, fetch: m.fetch, modelFetch, sleep: async () => {} },
  });
  return { base, root, m, run };
};

test("an install starts on Bedrock or on a compatible endpoint in one run, each model asked first and the tenant written for it", async () => {
  const aws = awsDouble();
  for (const [provider, options, id] of [
    [{ kind: "bedrock", region: "eu-central-1", residency: "eu" }, { chatModel: EU_SONNET, modelFetch: aws.fetch }, "aws"],
    [{ kind: "openai-compatible", baseURL: "http://10.0.0.20:8000/v1" }, { chatModel: "my-model", modelFetch: compatibleDouble, secrets: { modelKey: "local-key" } }, "models"],
  ]) {
    const { base, root, run } = await startOn(provider, options);
    try {
      const result = await run();
      const tenant = loadTenant(result.layout.tenantDir);
      assert.equal(tenant.models.providers[0].kind, provider.kind);
      assert.equal(tenant.models.routing.chat, `${id}/${options.chatModel}`);
      assert.equal(tenant.models.services.research, undefined);
      assert.equal(tenant.credentials.ANTHROPIC_API_KEY, undefined);
      assert.deepEqual(result.unset, []);
      if (provider.kind === "openai-compatible") assert.equal(readFileSync(join(root, "admin/.config/vera/credentials/vera/model-api-key.secret"), "utf8").trim(), "local-key");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
  assert.equal(aws.calls.bedrock.length, 1, "one model for the chat and the small jobs: asked once");
});

test("a wrong region, address, key or model stops the install with a sentence before anything is written", async () => {
  const bedrock = { kind: "bedrock", region: "eu-nowhere-1" };
  for (const [provider, options, sentence] of [
    [bedrock, { chatModel: EU_SONNET, modelFetch: awsDouble().fetch }, /did not answer, so nothing was written.*"eu-nowhere-1" has no Bedrock endpoint/],
    [{ kind: "openai-compatible", baseURL: "http://10.0.0.21:8000/v1" }, { chatModel: "my-model", modelFetch: compatibleDouble, secrets: { modelKey: "local-key" } }, /did not answer, so nothing was written.*--base-url/],
    [{ kind: "openai-compatible", baseURL: "http://10.0.0.20:8000/v1" }, { chatModel: "other", modelFetch: compatibleDouble, secrets: { modelKey: "local-key" } }, /model other did not answer.*404/],
    [{ kind: "openai-compatible", baseURL: "http://10.0.0.20:8000/v1" }, { chatModel: "my-model", modelFetch: compatibleDouble }, /needs the endpoint's key.*Nothing was written/],
    [{ kind: "openai-compatible", baseURL: "http://127.0.0.1:8000/v1" }, { chatModel: "my-model", modelFetch: compatibleDouble, secrets: { modelKey: "k" } }, /cannot reach 127\.0\.0\.1/],
  ]) {
    const { base, root, m, run } = await startOn(provider, options);
    try {
      await assert.rejects(run(), sentence);
      assert.ok(!existsSync(root), "nothing was written");
      assert.deepEqual(m.calls, []);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("a second run with a newer release rewrites the record, so that an older one is refused against what runs", async () => {
  const base = mkdtempSync(join(tmpdir(), "install-"));
  const root = join(base, "r");
  const imageRepo = join(base, "image");
  fakeImageRepo(imageRepo);
  const record = join(root, "admin/.local/state/vera/vera/update/release.json");
  const run = (env) => {
    const m = machine();
    return runInstall({
      parsed: { answers: { domain: "vera.example.test", features: "minimal", ingress: { kind: "none" } }, secrets: {}, admin: { email: "ada@example.test" }, headImage: "head-base:1" },
      opts: { root, imageRepo, env, skipUp: true, runRender: async () => {}, runUp: async () => ({ exitCode: 0 }) },
      io: { log: () => {}, exec: m.exec, fetch: m.fetch, sleep: async () => {} },
    });
  };
  try {
    await run({ VERA_RELEASE_VERSION: "1.0.0" });
    await run({ VERA_RELEASE_VERSION: "1.2.0" });
    assert.equal(JSON.parse(readFileSync(record, "utf8")).version, "1.2.0");
    await assert.rejects(run({ VERA_RELEASE_VERSION: "1.1.0" }), /runs 1\.2\.0 and this command names 1\.1\.0/);
    await run({ VERA_SERVICES_IMAGE: "vera-services:1.3.0" });
    assert.equal(JSON.parse(readFileSync(record, "utf8")).version, "1.3.0");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
