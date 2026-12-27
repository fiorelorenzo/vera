// The servers an install hosts. What the tenant file may say about them, what `veractl render` writes for them, and that `deploy/compose/compose.yml` and the
// service table (`HOSTED_CONTAINERS` in service-spec.mjs) say the same about each container.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { GWS_IMAGE, HOSTED_PROFILES, HOSTED_SERVICES, OPENWA_PORT, TELEGRAM_PORT, hostedProfiles, hostedServices, telegramAccounts } from "../tenant/hosted-servers.mjs";
import { composeEnvContent } from "../cli/lib/render.mjs";
import { expectedServices } from "./doctor-compose.mjs";
import { composeProfileLines, gwsAccountsDigest, renderComposeProfile, renderServiceCredentials, sidecarDigest, telegramGateDigest } from "./render-compose.mjs";
import { credentialAad, writeVaultCredential } from "../secrets/vault.mjs";
import { gwsAccountsConfig, openwaEnv, renderHosted, telegramAccountsConfig, telegramCaddyfile, telegramEnv } from "./render-hosted.mjs";
import { HOSTED_CONTAINERS, SERVICES, credentialFilesOf, serviceValues } from "./service-spec.mjs";
import { WHERE, composeTenant } from "./fixture.mjs";

// Fake credentials, built at run time so the secret scan does not read them as keys (AGENTS.md, "A secret-shaped literal").
const API_HASH = Array.from({ length: 32 }, (_, i) => (i % 16).toString(16)).join("");
const GATE_BEARER = ["tg", "bearer"].join("-");

const header = (ref) => ({ kind: "header", header: "Authorization", ref, scheme: "Bearer" });
const server = (name, url, extra = {}) => ({ name, transport: { kind: "streamable-http", url }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: name, ...extra });

const account = (name, port, file = `google-oauth-${name}.pat`, extra = {}) => server(name, `http://127.0.0.1:${port}/mcp`, { hosted: { kind: "google-workspace", clientFile: file, ...extra } });
const SAM = "sam@example.test";
const ANN = "ann@example.test";
const openwa = (name = "openwa", owner = SAM, account = "sam", ref = "OPENWA_API_KEY") => server(name, `http://127.0.0.1:${OPENWA_PORT}/mcp`, { owner, auth: header(ref), hosted: { kind: "openwa", account, adminKeyFile: "openwa-admin.key" } });
const telegram = (extra = {}, name = "telegram", owner = SAM, account = "sam", ref = "TELEGRAM_MCP_TOKEN") => server(name, `http://127.0.0.1:${TELEGRAM_PORT}/mcp`, { owner, auth: header(ref), hosted: { kind: "telegram", account, apiIdFile: "telegram-api-id.secret", apiHashFile: "telegram-api-hash.secret", expectedUsername: "an_owner", ...extra } });

/** A loaded compose tenant that hosts two Google accounts, WhatsApp and Telegram. */
const hostedTenant = (edit = () => {}, answers = { features: "standard" }) =>
  composeTenant(answers, (t) => {
    t.servers.push(account("gws-personal", 8771, "google-oauth-personal.pat"), account("gws-work", 8772, "google-oauth-work.pat", { email: "work@example.test" }), openwa(), telegram());
    Object.assign(t.credentials, { OPENWA_API_KEY: "openwa-api-key.secret", TELEGRAM_MCP_TOKEN: "telegram-mcp-token.secret" });
    edit(t);
  });

test("a tenant hosts Google accounts, OpenWA and Telegram on the addresses their containers publish", () => {
  const tenant = hostedTenant();
  assert.deepEqual(hostedProfiles(tenant), ["gws-accounts", "openwa", "telegram"]);
  assert.deepEqual(hostedServices(tenant), ["gws-accounts", "openwa", "telegram-mcp", "telegram-gate", "telegram-login"]);
  assert.deepEqual(gwsAccountsConfig(tenant).accounts, [
    { name: "gws-personal", port: 8771, clientFile: "google-oauth-personal.pat", email: null },
    { name: "gws-work", port: 8772, clientFile: "google-oauth-work.pat", email: "work@example.test" },
  ]);
});

test("what a hosted server may not say is refused when the tenant loads, naming the server", () => {
  const refused = (edit, pattern) => assert.throws(() => hostedTenant(edit), pattern);
  refused((t) => t.servers.find((s) => s.name === "openwa").transport.url = "http://127.0.0.1:2790/mcp", /server "openwa" is hosted by OpenWA, which publishes 127\.0\.0\.1:2785/);
  refused((t) => t.servers.find((s) => s.name === "telegram").transport.url = "http://127.0.0.1:8765/mcp", /server "telegram" is hosted by the Telegram gate/);
  refused((t) => t.servers.push(account("gws-clash", 8771)), /server "gws-clash" is a hosted Google account on port 8771, which "gws-personal" already uses/);
  refused((t) => t.servers.push(account("gws-as", 8780)), /server "gws-as".*already the install's/);
  refused((t) => t.servers.push(account("gws-low", 80)), /server "gws-low".*below 1024/);
  refused((t) => t.servers.push(openwa("openwa-two", SAM, "sam-2", "OPENWA_API_KEY")), /servers "openwa" and "openwa-two" are both openwa accounts of sam@example\.test: a person has one account of each/);
  refused((t) => t.servers.push(telegram({}, "telegram-two", SAM, "sam-2", "TELEGRAM_MCP_TOKEN")), /both telegram accounts of sam@example\.test/);
  refused((t) => t.servers.push(openwa("openwa-ann", ANN, "sam", "OPENWA_API_KEY")), /both the openwa account "sam": each person's account is a session and a directory of its own/);
  refused((t) => delete t.servers.find((s) => s.name === "openwa").owner, /server "openwa" is hosted by openwa, which is a person's own account: name their email as its owner/);
  refused((t) => delete t.servers.find((s) => s.name === "telegram").owner, /server "telegram" is hosted by telegram, which is a person's own account/);
  refused((t) => { const ann = openwa("openwa-ann", ANN, "ann", "OPENWA_API_KEY"); ann.hosted.adminKeyFile = "other-admin.key"; t.servers.push(ann); }, /names adminKeyFile other-admin\.key and "openwa" names openwa-admin\.key: the installation has one openwa container, started once/);
  refused((t) => { const ann = telegram({ apiHashFile: "other-hash.secret" }, "telegram-ann", ANN, "ann", "TELEGRAM_MCP_TOKEN"); t.servers.push(ann); }, /names apiHashFile other-hash\.secret/);
  refused((t) => { t.servers.find((s) => s.name === "openwa").hosted.account = "Sam"; }, /an account is a lowercase name/);
  refused((t) => t.servers.find((s) => s.name === "gws-work").transport.url = "http://10.0.0.5:8772/mcp", /server "gws-work" is hosted \(google-workspace\).*http:\/\/127\.0\.0\.1:<port>\/mcp/);
  refused((t) => t.servers.find((s) => s.name === "gws-work").auth = header("OPENWA_API_KEY"), /server "gws-work" is a hosted Google account.*auth is `none`/);
  refused((t) => t.servers.find((s) => s.name === "openwa").auth = { kind: "none" }, /server "openwa" is hosted by openwa: its door is a bearer/);
  refused((t) => t.servers.push({ name: "gws-stdio", transport: { kind: "stdio", command: "node", args: ["x.mjs"] }, auth: { kind: "none" }, chatMenu: false, timeout: 1000, identity: "x", hosted: { kind: "google-workspace", clientFile: "c.pat" } }), /server "gws-stdio" is hosted \(google-workspace\) and so is reached over streamable-http/);
});

test("a credential file of a hosted server is a name under the credential root, never a path of the box", () => {
  for (const file of ["../escape.pat", "/etc/shadow", "~/.config/x.pat", "dir/file.pat", ".hidden"]) {
    assert.throws(() => hostedTenant((t) => { t.servers.find((s) => s.name === "gws-work").hosted.clientFile = file; }), /file name under the credential root/, file);
  }
});

test("the accounts file names ports and client files and holds no secret; the stores' root is made for the container's user; the client files are copied for the container alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-hosted-"));
  try {
    const tenant = hostedTenant();
    const clients = join(dir, "creds");
    const root = join(clients, tenant.id);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "google-oauth-personal.pat"), JSON.stringify({ installed: { client_id: "id-a", client_secret: "secret-a" } }));
    writeFileSync(join(root, "google-oauth-work.pat"), JSON.stringify({ web: { client_id: "id-b", client_secret: "secret-b" } }));
    for (const [file, value] of [["openwa-api-key.secret", "ow-key"], ["telegram-mcp-token.secret", GATE_BEARER], ["telegram-api-id.secret", "12345"], ["telegram-api-hash.secret", API_HASH]]) writeFileSync(join(root, file), `${value}\n`);
    const where = { outDir: join(dir, "state"), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: clients };
    const wrote = renderHosted(tenant, where);
    renderServiceCredentials(tenant, { outDir: where.outDir, clientsDir: clients, services: ["gws-accounts"] });
    const accounts = join(where.outDir, "gws-accounts.json");
    assert.ok(wrote.includes(accounts));
    assert.ok(!/secret-a|secret-b|client_secret/.test(readFileSync(accounts, "utf8")), "no secret in the file a container mounts read-only");
    assert.ok(existsSync(join(where.data, "gws-accounts")), "docker would make it root-owned");
    const copy = join(where.outDir, "svc", "gws-accounts", "credentials", tenant.id);
    assert.deepEqual(readdirSync(copy).sort(), ["google-oauth-personal.pat", "google-oauth-work.pat"], "exactly the client files, nothing of the head's credentials");
    assert.equal(statSync(join(copy, "google-oauth-work.pat")).mode & 0o777, 0o600);
    assert.deepEqual(credentialFilesOf("gws-accounts", tenant), ["google-oauth-personal.pat", "google-oauth-work.pat"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenWA's file carries the first-start key only when the tenant names one and the file is there, and refuses one too short to be a key", () => {
  const tenant = hostedTenant();
  const text = openwaEnv(tenant, { readFile: (name) => (name === "openwa-admin.key" ? "a".repeat(64) : null) });
  assert.match(text, /^API_MASTER_KEY=a{64}$/m);
  assert.match(text, /^PORT=2785$/m);
  assert.match(text, /^MCP_READONLY=false$/m, "the write tier is mounted: the click is approval.ask on the server, not this flag");
  assert.match(text, /^MCP_MAX_RESULT_BYTES=0$/m, "a photo from MessageHistory is larger than OpenWA's default 100 KB cut");
  assert.doesNotMatch(openwaEnv(tenant, { readFile: () => null }), /API_MASTER_KEY/, "a volume carried over already has its keys");
  assert.throws(() => openwaEnv(tenant, { readFile: () => "short" }), /shorter than the 32 characters/);
  const noKey = hostedTenant((t) => { delete t.servers.find((s) => s.name === "openwa").hosted.adminKeyFile; });
  assert.doesNotMatch(openwaEnv(noKey, { readFile: () => "b".repeat(64) }), /API_MASTER_KEY/);
});

test("Telegram's file takes the installation's API application and each person's bearer, and the gate sends each bearer to that person's process alone", () => {
  const tenant = hostedTenant();
  const files = { "telegram-api-id.secret": "12345", "telegram-api-hash.secret": API_HASH };
  const deps = { read: () => GATE_BEARER, readFile: (name) => files[name] ?? null };
  const text = telegramEnv(tenant, deps);
  for (const line of ["TELEGRAM_API_ID=12345", `TELEGRAM_API_HASH=${API_HASH}`, `TELEGRAM_MCP_TOKEN_SAM=${GATE_BEARER}`, "TELEGRAM_TRANSCRIBE=off"]) assert.ok(text.split("\n").includes(line), line);
  assert.doesNotMatch(text, /TELEGRAM_EXPECTED_USERNAME/, "the username a session must belong to is one process's, in the accounts file");
  assert.match(text, /^TELEGRAM_EXPOSED_TOOLS=read-only\+send_message,reply_to_message,forward_message,send_reaction$/m, "nothing upstream marks destructive is registered");
  assert.throws(() => telegramEnv(tenant, { ...deps, read: () => "" }), /bearer TELEGRAM_MCP_TOKEN of the Telegram gate is empty/, "an empty one would let a bare Bearer through");
  assert.throws(() => telegramEnv(tenant, { ...deps, readFile: () => null }), /telegram-api-id\.secret is missing or empty/);
  assert.throws(() => telegramEnv(tenant, { ...deps, readFile: (n) => (n === "telegram-api-hash.secret" ? "nope" : "12345") }), /API hash.*32 hexadecimal/);
  assert.throws(() => telegramEnv(tenant, { ...deps, read: () => "two\nlines" }), /line break/);
  const gate = telegramCaddyfile(telegramAccounts(tenant));
  assert.match(gate, new RegExp(`:${TELEGRAM_PORT} \\{`));
  assert.match(gate, /Bearer \{\$TELEGRAM_MCP_TOKEN_SAM\}/);
  assert.match(gate, /reverse_proxy telegram-mcp:8801/);
  assert.match(gate, /respond "unauthorized" 401/);
  assert.doesNotMatch(gate, /tg-bearer/, "the bearer is read from the environment of the gate, never written into its config");
});

test("two people each have their own Telegram: a process, a port, a directory of the volume and a bearer each, and a bearer is never shared", () => {
  const tenant = hostedTenant((t) => {
    t.servers.push(telegram({ expectedUsername: undefined }, "telegram-ann", ANN, "ann", "TELEGRAM_MCP_TOKEN_ANN"), openwa("openwa-ann", ANN, "ann", "OPENWA_API_KEY_ANN"));
    Object.assign(t.credentials, { TELEGRAM_MCP_TOKEN_ANN: "telegram-mcp-token-ann.secret", OPENWA_API_KEY_ANN: "openwa-api-key-ann.secret" });
  });
  assert.deepEqual(hostedServices(tenant), ["gws-accounts", "openwa", "telegram-mcp", "telegram-gate", "telegram-login"], "one container of each, whoever has an account in it");
  assert.deepEqual(telegramAccounts(tenant).map(({ owner, account, port, tokenVar }) => [owner, account, port, tokenVar]), [[SAM, "sam", 8801, "TELEGRAM_MCP_TOKEN_SAM"], [ANN, "ann", 8802, "TELEGRAM_MCP_TOKEN_ANN"]]);
  const files = { "telegram-api-id.secret": "12345", "telegram-api-hash.secret": API_HASH };
  const bearers = { TELEGRAM_MCP_TOKEN: GATE_BEARER, TELEGRAM_MCP_TOKEN_ANN: `${GATE_BEARER}-ann` };
  const deps = { read: (ref) => bearers[ref], readFile: (name) => files[name] ?? null };
  const env = telegramEnv(tenant, deps).split("\n");
  assert.ok(env.includes(`TELEGRAM_MCP_TOKEN_SAM=${GATE_BEARER}`) && env.includes(`TELEGRAM_MCP_TOKEN_ANN=${GATE_BEARER}-ann`));
  assert.equal(env.filter((l) => l.startsWith("TELEGRAM_API_ID=")).length, 1, "one Telegram application for the installation");
  assert.throws(() => telegramEnv(tenant, { ...deps, read: () => GATE_BEARER }), /bearers of "telegram" and "telegram-ann" are the same value/);
  const gate = telegramCaddyfile(telegramAccounts(tenant));
  assert.match(gate, /@account0 \{\n\t\theader Authorization "Bearer \{\$TELEGRAM_MCP_TOKEN_SAM\}"\n\t\}\n\thandle @account0 \{\n\t\treverse_proxy telegram-mcp:8801\n\t\}/);
  assert.match(gate, /@account1 \{\n\t\theader Authorization "Bearer \{\$TELEGRAM_MCP_TOKEN_ANN\}"\n\t\}\n\thandle @account1 \{\n\t\treverse_proxy telegram-mcp:8802\n\t\}/);
  assert.ok(gate.indexOf("handle @account1") < gate.indexOf('respond "unauthorized" 401'), "anything else is a 401, after every person's route");
  assert.deepEqual(telegramAccountsConfig(tenant), { dataDir: "/app/data", accounts: [{ account: "sam", port: 8801, expectedUsername: "an_owner" }, { account: "ann", port: 8802, expectedUsername: null }] });
  // The gate carries what it routes: a person added or removed moves the digest, a rotated bearer does not (it is read from the environment).
  const alone = hostedTenant();
  assert.notEqual(telegramGateDigest(tenant), telegramGateDigest(alone));
  assert.equal(telegramGateDigest(tenant), telegramGateDigest(tenant));
  assert.match(telegramGateDigest(tenant), /^[0-9a-f]{16}$/);
});

test("render writes the hosted files 0600 where they hold a key, and takes them away with the server", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-hosted-"));
  try {
    const tenant = hostedTenant();
    const clients = join(dir, "creds");
    const root = join(clients, tenant.id);
    mkdirSync(root, { recursive: true });
    for (const [file, value] of [["google-oauth-personal.pat", "{}"], ["google-oauth-work.pat", "{}"], ["openwa-api-key.secret", "ow-key"], ["openwa-admin.key", "c".repeat(40)], ["telegram-mcp-token.secret", GATE_BEARER], ["telegram-api-id.secret", "12345"], ["telegram-api-hash.secret", API_HASH]]) writeFileSync(join(root, file), `${value}\n`);
    const where = { outDir: join(dir, "state"), data: join(dir, "data"), clientsDir: clients };
    const wrote = renderHosted(tenant, where);
    for (const name of ["openwa.env", "telegram.env"]) assert.equal(statSync(join(where.outDir, name)).mode & 0o777, 0o600, name);
    assert.ok(wrote.includes(join(where.outDir, "telegram", "Caddyfile")));
    // The same install with no hosted server keeps none of the files: a login's keys go with the container they served.
    const bare = composeTenant({ features: "standard" });
    renderHosted(bare, where);
    for (const name of ["gws-accounts.json", "openwa.env", "telegram.env", "telegram/Caddyfile", "telegram/accounts.json"]) assert.ok(!existsSync(join(where.outDir, name)), name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the compose profile gives the accounts' container its client files and no other service's, and expects every hosted container running", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-hosted-"));
  try {
    const tenant = hostedTenant(() => {}, { features: "minimal" });
    const clients = join(dir, "creds");
    mkdirSync(join(clients, tenant.id), { recursive: true });
    writeFileSync(join(clients, tenant.id, "google-oauth-personal.pat"), "{}\n");
    writeFileSync(join(clients, tenant.id, "google-oauth-work.pat"), "{}\n");
    renderComposeProfile(tenant, { outDir: join(dir, "state"), home: join(dir, "home"), data: join(dir, "data"), pushState: join(dir, "push"), clientsDir: clients, services: ["gws-accounts"] });
    assert.deepEqual(readdirSync(join(dir, "state", "svc", "gws-accounts", "credentials", tenant.id)).sort(), ["google-oauth-personal.pat", "google-oauth-work.pat"]);
    const expected = expectedServices(tenant, { clientsDir: WHERE.clientsDir });
    for (const name of ["gws-accounts", "openwa", "telegram-mcp", "telegram-gate", "telegram-login"]) assert.ok(expected.includes(name), name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hosted server turns its container's profile on, and a tenant with none turns none on", () => {
  const lines = (tenant) => composeEnvContent(tenant, { outDir: "/state", repoRoot: "/repo", image: "img", data: "/data", pushState: "/push" }).split("\n");
  const profiles = (tenant) => lines(tenant).find((l) => l.startsWith("COMPOSE_PROFILES="));
  assert.equal(profiles(hostedTenant()), "COMPOSE_PROFILES=gws-accounts,openwa,telegram");
  assert.equal(profiles(composeTenant({ features: "minimal" })), undefined);
  const only = hostedTenant((t) => { t.servers = t.servers.filter((s) => s.name !== "openwa" && s.name !== "telegram"); });
  assert.equal(profiles(only), "COMPOSE_PROFILES=gws-accounts");
});

// --- the table and the compose file ------------------------------------------------------------------------------------------------

const compose = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
const withDefault = (name, image) => (name ? `\${${name}:-${image}}` : image);

test("every container of the service table is in compose.yml with the profile, image, published address and state the table says, and nothing hosted is in compose.yml but the table", () => {
  const hostedInCompose = Object.entries(compose.services).filter(([, s]) => (s.profiles ?? []).some((p) => Object.values(HOSTED_PROFILES).includes(p))).map(([name]) => name).sort();
  assert.deepEqual(hostedInCompose, Object.keys(HOSTED_CONTAINERS).sort());
  for (const [name, def] of Object.entries(HOSTED_CONTAINERS)) {
    const service = compose.services[name];
    assert.deepEqual(service.profiles, [def.profile], `${name}: profile`);
    assert.equal(service.image, withDefault(def.imageVar, def.image), `${name}: image`);
    assert.deepEqual(service.ports ?? [], def.publishes, `${name}: what it publishes`);
    assert.equal(service.network_mode, def.network, `${name}: network mode`);
    assert.equal(service.restart, "${COMPOSE_RESTART_POLICY:-unless-stopped}", name);
    assert.ok(service.healthcheck?.test, `${name}: a health the doctor can read`);
    assert.deepEqual(service.cap_drop, ["ALL"], `${name}: capabilities`);
    assert.ok(service.security_opt.includes("no-new-privileges:true"), name);
    assert.equal(service.read_only, true, name);
    assert.notEqual(service.privileged, true, name);
    assert.ok(service.pids_limit > 0 && service.mem_limit, `${name}: a ceiling`);
    if (def.state) assert.ok(service.volumes.map(String).some((v) => v.endsWith(`:${def.state}`)), `${name}: state at ${def.state}`);
    for (const p of service.ports ?? []) assert.match(p, /^127\.0\.0\.1:/, `${name}: loopback only`);
    assert.ok(!(name in SERVICES), `${name}: a third party's image has no run-service entry`);
  }
  // Which compose services each kind has is what doctor expects running.
  for (const [kind, names] of Object.entries(HOSTED_SERVICES)) assert.deepEqual(names, Object.entries(HOSTED_CONTAINERS).filter(([, d]) => d.kind === kind).map(([n]) => n), kind);
});

test("the accounts' container runs the image `gws` runs, mounts the product's guard and nothing of the host's home, and holds no Google client of the head's", () => {
  const service = compose.services["gws-accounts"];
  assert.equal(service.image, GWS_IMAGE);
  assert.equal(service.image, compose.services.gws.image, "one pin for both: the tag and the digest move together");
  const volumes = service.volumes.map(String);
  assert.ok(volumes.some((v) => v.endsWith("/sidecars/gws:/opt/gws:ro")));
  assert.ok(volumes.some((v) => v.endsWith("/svc/gws-accounts/credentials:/run/vera/credentials:ro")));
  assert.ok(!volumes.some((v) => /VERA_HOME|VERA_CLIENTS_DIR|VERA_CONFIG_HOME|docker\.sock/.test(v)), volumes.join(" "));
  assert.ok(!(service.env_file ?? []).length, "no secrets.env: the OAuth client files are its own copy");
  assert.equal(service.user, "1000:1000");
});

test("the Telegram server is on a network of its own and publishes nothing: the gate is its one door, and does not wait for a session that is not there yet", () => {
  assert.equal(compose.services["telegram-mcp"].ports, undefined);
  assert.deepEqual(compose.services["telegram-mcp"].networks, ["telegram"]);
  assert.deepEqual(compose.services["telegram-gate"].networks, ["telegram"]);
  // With no account signed in yet (a person signs in from Connections after adding it) telegram-mcp has no process to run: a gate waiting for it healthy would fail every `up -d`.
  assert.equal(compose.services["telegram-gate"].depends_on["telegram-mcp"].condition, "service_started");
  // telegram-mcp is the supervisor of each person's process, from the product's copy, over the rendered accounts and the volume; the gate is recreated when its routes change.
  const mcp = compose.services["telegram-mcp"];
  assert.deepEqual(mcp.entrypoint, ["python", "/opt/telegram/accounts.py"]);
  assert.ok(mcp.volumes.map(String).some((v) => v.endsWith("/sidecars/telegram:/opt/telegram:ro")));
  assert.ok(mcp.volumes.map(String).some((v) => v.endsWith("/telegram/accounts.json:/etc/telegram/accounts.json:ro")));
  assert.ok(mcp.volumes.includes("telegram-data:/app/data"));
  assert.ok(!(mcp.environment ?? []).some((v) => /^TELEGRAM_SESSION_NAME=|^MCP_PORT=/.test(v)), "the session and the port are each account's, set by the supervisor");
  assert.equal(compose.services["telegram-gate"].labels["com.vera.telegram-gate"], "${VERA_TELEGRAM_GATE_DIGEST:-none}");
  // The sign-in container: the server's own network, image, volume and user, idle, naming the person's session on each command and holding no bearer of its own.
  const login = compose.services["telegram-login"];
  assert.deepEqual(login.networks, ["telegram"]);
  assert.equal(login.image, compose.services["telegram-mcp"].image);
  assert.deepEqual(login.volumes, ["telegram-data:/app/data"]);
  assert.ok(!(login.environment ?? []).some((v) => /^TELEGRAM_SESSION_NAME=/.test(v)), "the session is the person's, named on the command that runs the sign-in");
  assert.equal(login.ports, undefined);
  assert.notEqual(compose.networks.telegram?.internal, true, "the server calls Telegram's data centres");
  assert.ok("openwa-data" in compose.volumes && "telegram-data" in compose.volumes, "the two logins are named volumes of the project");
});

test("the head runs the browser guard from its image: compose.yml mounts nothing of the host's checkout into it", () => {
  const volumes = compose.services.api.volumes.map(String);
  assert.ok(!volumes.some((v) => v.includes("browser-guard")), volumes.join("\n"));
  assert.ok(!volumes.some((v) => v.includes("/packages/")), "the head runs from its image, not from a checkout");
});

test("a Telegram server that names a second bearer file lets that bearer through the gate to the same person's process too, each rotated alone, and refuses the same value twice", () => {
  const SECOND = "u".repeat(40);
  const tenant = hostedTenant((t) => { t.servers.find((s) => s.name === "telegram").hosted.userTokenFile = "telegram-user.token"; });
  const files = { "telegram-api-id.secret": "12345", "telegram-api-hash.secret": API_HASH, "telegram-user.token": SECOND };
  const deps = { read: () => GATE_BEARER, readFile: (name) => files[name] ?? null };
  const env = telegramEnv(tenant, deps).split("\n");
  assert.ok(env.includes(`TELEGRAM_MCP_TOKEN_SAM=${GATE_BEARER}`) && env.includes(`TELEGRAM_MCP_USER_TOKEN_SAM=${SECOND}`));
  const gate = telegramCaddyfile(telegramAccounts(tenant));
  assert.match(gate, /@account0 \{\n\t\theader Authorization "Bearer \{\$TELEGRAM_MCP_TOKEN_SAM\}"\n\t\theader Authorization "Bearer \{\$TELEGRAM_MCP_USER_TOKEN_SAM\}"\n\t\}\n\thandle @account0 \{\n\t\treverse_proxy telegram-mcp:8801/);
  assert.doesNotMatch(gate, new RegExp(SECOND), "read from the gate's environment, never written into its config");
  // Without the setting there is one bearer, as before.
  assert.ok(!telegramEnv(hostedTenant(), { ...deps, readFile: (n) => files[n] ?? null }).includes("TELEGRAM_MCP_USER_TOKEN"));
  assert.doesNotMatch(telegramCaddyfile(telegramAccounts(hostedTenant())), /USER_TOKEN/);
  assert.throws(() => telegramEnv(tenant, { ...deps, readFile: (n) => (n === "telegram-user.token" ? GATE_BEARER : files[n] ?? null) }), /are the same value/);
  assert.throws(() => telegramEnv(tenant, { ...deps, readFile: (n) => (n === "telegram-user.token" ? null : files[n] ?? null) }), /telegram-user\.token is missing or empty/);
  // render writes the two-token gate only for that tenant.
  const dir = mkdtempSync(join(tmpdir(), "render-hosted-user-"));
  try {
    const root = join(dir, "creds", tenant.id);
    mkdirSync(root, { recursive: true });
    for (const [f, v] of [["google-oauth-personal.pat", "{}"], ["google-oauth-work.pat", "{}"], ["openwa-api-key.secret", "ow-key"], ["openwa-admin.key", "c".repeat(40)], ["telegram-mcp-token.secret", GATE_BEARER], ...Object.entries(files)]) writeFileSync(join(root, f), `${v}\n`);
    const where = { outDir: join(dir, "state"), data: join(dir, "data"), clientsDir: join(dir, "creds") };
    renderHosted(tenant, where);
    assert.match(readFileSync(join(where.outDir, "telegram", "Caddyfile"), "utf8"), /TELEGRAM_MCP_USER_TOKEN_SAM/);
    assert.deepEqual(JSON.parse(readFileSync(join(where.outDir, "telegram", "accounts.json"), "utf8")).accounts, [{ account: "sam", port: 8801, expectedUsername: "an_owner" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a client file made from Settings is sealed under its own name and opened for the container's copy alone, and the container's digest moves with the accounts and their files", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-hosted-vault-"));
  const was = process.env.VERA_VAULT_KEY_FILE;
  process.env.VERA_VAULT_KEY_FILE = join(dir, "vault.key");
  try {
    const file = "google-client-gws-work.secret";
    const tenant = hostedTenant((t) => { t.servers.find((s) => s.name === "gws-work").hosted.clientFile = file; });
    const clients = join(dir, "creds");
    const root = join(clients, tenant.id);
    mkdirSync(root, { recursive: true });
    const secret = `client-secret-${Array.from({ length: 12 }, (_, i) => (i * 7 % 16).toString(16)).join("")}`;
    const content = JSON.stringify({ installed: { client_id: "id-w", client_secret: secret } });
    writeFileSync(join(root, "google-oauth-personal.pat"), JSON.stringify({ installed: { client_id: "id-a", client_secret: "secret-a" } }));
    writeVaultCredential(join(root, file), content, { aad: credentialAad(tenant.id, file), tenant });
    assert.ok(!readFileSync(join(root, file), "utf8").includes(secret), "what is stored is the vault's envelope");
    for (const [name, value] of [["openwa-api-key.secret", "ow-key"], ["telegram-mcp-token.secret", GATE_BEARER], ["telegram-api-id.secret", "12345"], ["telegram-api-hash.secret", API_HASH]]) writeFileSync(join(root, name), `${value}\n`);
    const where = { outDir: join(dir, "state"), data: join(dir, "data"), clientsDir: clients };
    renderHosted(tenant, where);
    renderServiceCredentials(tenant, { outDir: where.outDir, clientsDir: clients, services: ["gws-accounts"] });
    const copy = join(where.outDir, "svc", "gws-accounts", "credentials", tenant.id, file);
    assert.equal(readFileSync(copy, "utf8").trim(), content, "the container is given the plain file it has always read");

    const digest = () => gwsAccountsDigest(tenant, { clientsDir: clients });
    const first = digest();
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(digest(), first, "the same accounts and files, the same digest");
    assert.ok(!first.includes(secret) && !readFileSync(copy, "utf8").includes(first));
    writeVaultCredential(join(root, file), JSON.stringify({ installed: { client_id: "id-w", client_secret: `${secret}-new` } }), { aad: credentialAad(tenant.id, file), tenant });
    const replaced = digest();
    assert.notEqual(replaced, first, "a client file replaced: the container is started again on it");
    tenant.servers.push(account("gws-third", 8773, "google-client-gws-third.secret"));
    const added = digest();
    assert.notEqual(added, replaced, "an account added moves the digest, though its file is not there yet");
    const lines = composeProfileLines(tenant, { home: join(dir, "home"), tenantDir: join(dir, "tenant"), clientsDir: clients, env: {}, values: serviceValues(tenant, { repo: dir, home: join(dir, "home"), tenantDir: join(dir, "tenant"), clientsDir: clients, installEnv: join(dir, "install.env") }) }).lines;
    assert.ok(lines.includes(`VERA_GWS_ACCOUNTS_DIGEST=${added}`));
    const composeFile = readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8");
    assert.match(composeFile, /com\.vera\.gws-accounts: \$\{VERA_GWS_ACCOUNTS_DIGEST:-none\}/, "compose.yml labels the container with it, so `up -d` recreates it");
  } finally {
    if (was === undefined) delete process.env.VERA_VAULT_KEY_FILE;
    else process.env.VERA_VAULT_KEY_FILE = was;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a container that runs a sidecar's code from a mount is made again when that code changes, and no other is", () => {
  const dir = mkdtempSync(join(tmpdir(), "sidecar-"));
  try {
    writeFileSync(join(dir, "accounts.py"), "print(1)\n");
    writeFileSync(join(dir, "accounts.test.mjs"), "a\n");
    const first = sidecarDigest("gws", dir);
    writeFileSync(join(dir, "accounts.test.mjs"), "b\n");
    assert.equal(sidecarDigest("gws", dir), first, "a test is no part of what runs");
    writeFileSync(join(dir, "accounts.py"), "print(2)\n");
    assert.notEqual(sidecarDigest("gws", dir), first);
    writeFileSync(join(dir, "guard.py"), "");
    assert.notEqual(sidecarDigest("gws", dir), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.notEqual(sidecarDigest("gws"), sidecarDigest("telegram"));
  // Every container that runs one from the mount, by its entrypoint, carries the digest of its own folder.
  const { services } = parse(readFileSync(new URL("../../deploy/compose/compose.yml", import.meta.url), "utf8"), { merge: true });
  const labelled = Object.entries(services).flatMap(([name, { entrypoint, volumes = [], labels }]) => {
    const mount = volumes.find((v) => /\/sidecars\/(gws|telegram):/.test(v));
    if (!mount || !(entrypoint ?? []).some((part) => part.startsWith("/opt/"))) return [];
    assert.equal(labels?.["com.vera.sidecar"], `\${VERA_${/sidecars\/(\w+)/.exec(mount)[1].toUpperCase()}_CODE_DIGEST:-none}`, name);
    return [name];
  });
  assert.deepEqual(labelled.sort(), ["gws", "gws-accounts", "telegram-mcp"]);
});
