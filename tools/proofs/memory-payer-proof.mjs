#!/usr/bin/env node
// Who pays for memory work, proven on a throwaway Hindsight of the pinned image (docs/develop/servers/hindsight.md, "Who pays for memory work"). Run it on a
// machine with Docker after a bump of that image, and whenever the request extension, the relay or the payer changes:
//
//   node tools/proofs/memory-payer-proof.mjs
//
// Real: the image, the extension file and the environment compose gives Hindsight (read from `deploy/compose/compose.yml`), the relay over its socket
// and the port forwarder in front of it, the payer, the person jobs, the Settings service's routes and accounts, the memory role's accounts. Doubles:
// the subscription proxy (its management API and the models), the head (who a person is, and the ledger). Two invented people on two providers, a third
// with nothing of their own and a group archive. It touches nothing of an installation on this machine: its own network and containers, no volume,
// removed at the end. It takes about five minutes, most of them waiting for Hindsight to try held work again.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { createPersonJobs } from "../../src/providers/person-jobs.mjs";
import { createJobLedger } from "../../src/providers/job-ledger.mjs";
import { createServiceSubscription } from "../../src/providers/service-subscription.mjs";
import { ensureProxyKeys, MANAGEMENT_KEY_FILE } from "../../src/providers/subscription-proxy.mjs";
import { credentialRootFor } from "../../src/render/render-env.mjs";
import { createHeadPeople, createMemoryPayer, waitingWords } from "../../src/services/memory-gate/payer.mjs";
import { startModelRelay } from "../../src/services/memory-gate/model-relay.mjs";
import { EMBEDDING_KEYS, HINDSIGHT_IMAGE, MEMORY_PAYER_FILE, MEMORY_PAYER_SOURCE, hindsightEnv } from "../../src/services/memory-gate/hindsight-compose.mjs";
import { createServer as createSettings } from "../../src/services/settings/http.mjs";
import { loadAccess } from "../../src/services/settings/access.mjs";
import { ANN, DAN, IDENTITY_KEY, KEYS, OWNER, TENANT, accountPrefixOf, rig, verifier } from "../../src/services/settings/accounts-test-support.mjs";
import { makeTenantDir } from "../../src/services/settings/test-support.mjs";
import { claudeUsage } from "../../src/providers/fake-subscription-proxy.fixture.mjs";

const repo = new URL("../../", import.meta.url).pathname;
const RUN = "vera-payer-proof";
const NET = `${RUN}-net`;
const HINDSIGHT = `${RUN}-hindsight`;
const FORWARDER = `${RUN}-relay`;
// Built at run time so the secret scan does not read a test value as a key.
const HINDSIGHT_KEY = `hindsight-${"h".repeat(32)}`;
const GATE_KEY = `gate-${"g".repeat(32)}`;
const PEOPLE = {
  ada: { userId: "a".repeat(24), email: ANN.email },
  grace: { userId: "b".repeat(24), email: DAN.email },
  eve: { userId: "c".repeat(24), email: "eve@example.com" },
  kim: { userId: "d".repeat(24), email: "kim@example.com" },
};
const BANK = { ada: `vera-${PEOPLE.ada.userId}`, grace: `vera-${PEOPLE.grace.userId}`, eve: `vera-${PEOPLE.eve.userId}`, kim: `vera-${PEOPLE.kim.userId}`, team: "vera-team" };
// The clock of the relay and the payer. It runs late by all but forty seconds of their quarter of an hour, so Hindsight, told to come back then, does in forty seconds;
// and it is put forward a quarter of an hour where a step needs their holds to be over.
const QUARTER_MS = 15 * 60_000;
let skew = -(QUARTER_MS - 40_000);
const soon = () => Date.now() + skew;

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
});
const bodyOf = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null")));
});
const reply = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
let failed = 0;
const check = (ok, what) => {
  process.stdout.write(`${ok ? "  ok  " : "  FAIL"} ${what}\n`);
  if (!ok) failed += 1;
};

/** A value of `schema`, with every property, one item in a list: enough for Hindsight to parse an answer. */
function generate(schema, defs, name = "") {
  if (schema.$ref) return generate(defs[schema.$ref.split("/").pop()], defs, name);
  const any = schema.anyOf ?? schema.oneOf;
  if (any) return generate(any.find((entry) => entry.type !== "null") ?? any[0], defs, name);
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== "null") : schema.type;
  if (type === "object" || schema.properties) return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, generate(value, defs, key)]));
  if (type === "array") return ["deletes", "existing", "operations", "causal_relations", "entities", "labels"].includes(name) || name.endsWith("_ids") ? [] : [generate(schema.items ?? {}, defs, name)];
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return false;
  return "Alpha project stores its data in PostgreSQL.";
}

/** A model's answer to one Hindsight request: its facts, its consolidation, or text, by the schema asked for. */
function answerOf(path, body) {
  const anthropic = path.endsWith("/v1/messages");
  const text = (content) => (Array.isArray(content) ? content.map((block) => block.text ?? "").join("\n") : String(content ?? ""));
  const system = anthropic ? text(body.system) : body.messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n");
  const prompt = `${system}\n${body.messages.map((m) => text(m.content)).join("\n")}`;
  const marker = "matching this schema:\n";
  let schema = body.output_config?.format?.schema ?? body.response_format?.json_schema?.schema;
  if (!schema && prompt.includes(marker)) {
    const rest = prompt.slice(prompt.indexOf(marker) + marker.length);
    for (let end = rest.indexOf("}"); end !== -1 && !schema; end = rest.indexOf("}", end + 1)) {
      try { schema = JSON.parse(rest.slice(0, end + 1)); } catch { /* not the whole object yet */ }
    }
  }
  const note = [...prompt.matchAll(/Note (\d+):/g)].pop()?.[1] ?? "0";
  const fact = `Alpha project stores its data in PostgreSQL (note ${note}).`;
  let value = "Alpha project stores its data in PostgreSQL.";
  if (schema) {
    const defs = schema.$defs ?? schema.definitions ?? {};
    const item = schema.properties?.facts?.items;
    const fields = (item?.$ref ? defs[item.$ref.split("/").pop()] : item)?.properties ?? {};
    if (fields.fact_id) value = { facts: [...new Set(prompt.match(/\bF\d+\b/g) ?? ["F1"])].map((id) => ({ fact_id: id, about: "storage", kind: "lasting", existing: [], adds: "yes", new: [`${fact} (${id})`] })), deletes: [] };
    else if (schema.properties?.action) value = { action: "keep", text: "", reason: "proof" };
    else {
      value = generate(schema, defs);
      for (const entry of value.facts ?? []) Object.assign(entry, { what: fact, fact_type: "world", fact_kind: "conversation", when: "N/A", where: "N/A", who: "N/A", why: "N/A", occurred_start: undefined, occurred_end: undefined });
    }
    value = JSON.stringify(value);
  }
  return anthropic
    ? { id: "msg", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: value }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } }
    : { id: "chatcmpl", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: value }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
}

const work = mkdtempSync(join(tmpdir(), `${RUN}-`));
const cleanups = [() => rmSync(work, { recursive: true, force: true })];

async function main() {
  // The tenant both the Settings service and the gate read: two plans, memory on, a personal and a group server.
  const settingsPort = await listen(() => {}).then(({ server, port }) => new Promise((resolve) => server.close(() => resolve(port))));
  const tenant = {
    ...TENANT,
    features: { ...TENANT.features, memory: true, settings: true },
    models: { ...TENANT.models, routing: { memoryAgent: "claude/claude-sonnet-4-8" } },
    servers: [{ name: "memory", memory: "personal", identity: "vera" }, { name: "team-memory", memory: "group", identity: "vera-team" }],
    settings: { port: settingsPort },
    credentials: { HINDSIGHT_API_KEY: "hindsight.token" },
  };

  // The windows are read again after a few seconds (five minutes on an installation), so that the held step need not wait that out.
  const r = await rig({ tenant, now: () => Date.now(), windowsTtlMs: 5000, windowsRetryMs: 5000 });
  cleanups.push(() => r.done());
  const ada = r.proxy.add({ provider: "claude", email: "ada-plan@example.com" });
  const grace = r.proxy.add({ provider: "codex", email: "grace-plan@example.com" });
  const memory = r.proxy.add({ provider: "claude", email: "memory-plan@example.com" });
  const free = () => claudeUsage({ five: 0.1, week: 0.2, fiveResetsAt: new Date(Date.now() + 3600_000).toISOString(), weekResetsAt: new Date(Date.now() + 86_400_000).toISOString() });
  r.proxy.usage.set(ada, free());
  await r.accounts.give(OWNER, ada, { grants: [PEOPLE.ada.email] });
  await r.accounts.give(OWNER, grace, { grants: [PEOPLE.grace.email] });
  await r.accounts.give(OWNER, memory, { grants: ["service:memory"] });
  const paidBy = { [accountPrefixOf(ada)]: "ada", [accountPrefixOf(grace)]: "grace", [accountPrefixOf(memory)]: "memory role" };

  const calls = [];
  // Accounts (by prefix) and keys a provider answers with a status of its own.
  const refusing = new Map();
  const models = await listen(async (req, res) => {
    const body = await bodyOf(req);
    const [prefix] = body.model.split("/");
    const status = refusing.get(prefix) ?? refusing.get(req.headers["x-api-key"]);
    if (status) {
      calls.push({ path: req.url, paidBy: "refused", model: body.model, at: Date.now() });
      return reply(res, status, { type: "error", error: { type: "authentication_error", message: "refused" } });
    }
    calls.push({ path: req.url, paidBy: paidBy[prefix] ?? "nobody", model: body.model, at: Date.now() });
    reply(res, 200, answerOf(req.url, body));
  });
  const rows = [];
  const head = await listen(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${GATE_KEY}`) return reply(res, 401, {});
    if (req.method === "POST") {
      rows.push(await bodyOf(req));
      res.writeHead(204);
      return res.end();
    }
    const query = new URL(req.url, "http://head.invalid").searchParams;
    const person = Object.values(PEOPLE).find((each) => each.userId === query.get("id") || each.email === query.get("email"));
    return reply(res, 200, { person: person ?? null });
  });
  cleanups.push(() => models.server.close(), () => head.server.close());

  const files = makeTenantDir();
  const access = await loadAccess({ tenantFile: join(files.dir, "tenant.yaml"), identityKey: verifier });
  const settings = createSettings({ settings: {}, accounts: r.accounts, bearer: () => `settings-${"k".repeat(32)}`, serviceKey: (credential) => (credential === "MEMORY_GATE_KEY" ? GATE_KEY : ""), identify: access.identify });
  await new Promise((resolve) => settings.listen(settingsPort, "127.0.0.1", resolve));
  cleanups.push(() => settings.close(), () => files.cleanup());

  // The memory gate's part, wired as `server.mjs` wires it.
  const clients = join(work, "clients");
  mkdirSync(credentialRootFor(tenant, clients), { recursive: true });
  ensureProxyKeys(credentialRootFor(tenant, clients));
  writeFileSync(join(credentialRootFor(tenant, clients), MANAGEMENT_KEY_FILE), "m".repeat(40));
  const env = { HOME: clients, VERA_CLIENTS_DIR: clients, VERA_SUBSCRIPTION_PROXY_PORT: String(models.port) };
  const ledger = createJobLedger({ token: () => GATE_KEY, url: `http://127.0.0.1:${head.port}` });
  const jobs = createPersonJobs({ tenant: () => tenant, aud: "memory", bearer: () => GATE_KEY, ledger, verifier, signer: () => KEYS.signer("memory"), env });
  // Kim pays with a key of her own: only what Settings answers about it is stood in for.
  let kimKey = "kim-key-one";
  const told = [];
  const settled = jobs.settle.bind(jobs);
  const withKim = { ...jobs, settle: (request) => (request.person.userId === PEOPLE.kim.userId
    ? Promise.resolve({ tenant, userId: PEOPLE.kim.userId, provider: { id: "anthropic", kind: "anthropic", label: "Anthropic", baseURL: `http://127.0.0.1:${models.port}` }, modelId: "claude-haiku-4-5", accounts: [], ownKey: async () => kimKey })
    : settled(request)) };
  const payer = createMemoryPayer({ tenant: () => tenant, jobs: withKim, now: soon, people: createHeadPeople({ token: () => GATE_KEY, url: `http://127.0.0.1:${head.port}` }), notice: { refused: async ({ userId, reason }) => void told.push(`${userId === PEOPLE.kim.userId ? "kim" : userId} ${reason}`), works: () => {} } });
  const subscription = createServiceSubscription({ tenant, serviceId: "memory", clientsDir: () => clients, port: r.proxy.port, identityKey: () => IDENTITY_KEY });
  const sockets = join(work, "sockets");
  mkdirSync(sockets);
  const relay = await startModelRelay({
    path: join(sockets, "model-relay.sock"),
    plan: "claude",
    key: HINDSIGHT_KEY,
    apiKey: () => subscription.apiKey(),
    accounts: () => subscription.accounts("claude"),
    proxyUrl: `http://127.0.0.1:${models.port}`,
    payer,
    now: soon,
    record: ({ model, usage, accountId, userId, provider = tenant.models.providers[0] }) => ledger.record({ job: "memory", userId, providerId: provider.id, providerKind: provider.kind, model, accountId, usage }),
  });
  cleanups.push(() => relay.close());

  // Hindsight as compose runs it, but for the address of the relay, the embedding model (the image's own, so nothing is downloaded) and no volume.
  const compose = parse(readFileSync(join(repo, "deploy/compose/compose.yml"), "utf8"), { merge: true });
  // Hindsight's own retries are a minute apart: thirty seconds here, past the twenty its extension keeps an answer, so three of them would be over within a step.
  const environment = { ...compose.services.hindsight.environment, HINDSIGHT_API_LLM_REQUEST_RELAY: `http://${FORWARDER}:8334`, HINDSIGHT_API_WORKER_TASK_RETRY_BACKOFF_SECONDS: "30" };
  const rendered = hindsightEnv(tenant, { read: () => HINDSIGHT_KEY })
    .split("\n")
    .filter((line) => !EMBEDDING_KEYS.includes(line.split("=")[0]))
    .map((line) => (line.startsWith("HINDSIGHT_API_LLM_BASE_URL=") ? `HINDSIGHT_API_LLM_BASE_URL=http://${FORWARDER}:8334` : line))
    .join("\n");
  writeFileSync(join(work, "hindsight.env"), `${rendered}\nHF_HUB_OFFLINE=1\n`);
  const payerDir = join(work, "payer");
  mkdirSync(payerDir);
  chmodSync(work, 0o755);
  chmodSync(payerDir, 0o755);
  copyFileSync(MEMORY_PAYER_SOURCE, join(payerDir, MEMORY_PAYER_FILE));
  chmodSync(join(payerDir, MEMORY_PAYER_FILE), 0o644);
  const nodeImage = /^ARG NODE_IMAGE=(\S+)/m.exec(readFileSync(join(repo, "deploy/install/Dockerfile"), "utf8"))[1];

  docker("network", "create", "--internal", NET);
  cleanups.push(() => docker("network", "rm", NET));
  docker("run", "-d", "--name", FORWARDER, "--network", NET, "--user", `${process.getuid()}:${process.getgid()}`, "-v", `${join(repo, "src")}:/opt/vera/src:ro`, "-v", `${sockets}:/sockets`, "-e", "FORWARD=8334=/sockets/model-relay.sock", nodeImage, "node", "/opt/vera/src/install/socket-forward.mjs");
  cleanups.push(() => docker("rm", "-f", "-v", FORWARDER));
  docker("run", "-d", "--name", HINDSIGHT, "--network", NET, "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--memory", "3g", "--shm-size", "1g",
    "--env-file", join(work, "hindsight.env"), ...Object.entries(environment).flatMap(([key, value]) => ["-e", `${key}=${value}`]), "-v", `${payerDir}:/opt/vera-payer:ro`, HINDSIGHT_IMAGE);
  cleanups.push(() => docker("rm", "-f", "-v", HINDSIGHT));

  for (let tries = 0; ; tries += 1) {
    try {
      docker("exec", HINDSIGHT, "python3", "-m", "hindsight_api.http_probe", "http://127.0.0.1:8888/health", "5");
      break;
    } catch (err) {
      if (tries > 90 || docker("inspect", "-f", "{{.State.Running}}", HINDSIGHT).trim() !== "true") throw new Error(`Hindsight did not start:\n${execFileSync("sh", ["-c", `docker logs ${HINDSIGHT} 2>&1 | tail -80`], { encoding: "utf8" })}`);
      await sleep(2000);
    }
  }

  const API = `import json,sys,urllib.request,urllib.error
method, path, body = sys.argv[1], sys.argv[2], sys.argv[3]
request = urllib.request.Request("http://127.0.0.1:8888/v1/default/banks" + path, method=method, data=None if body == "" else body.encode(), headers={"content-type": "application/json", "authorization": "Bearer ${HINDSIGHT_KEY}"})
try:
    with urllib.request.urlopen(request, timeout=120) as response:
        print(json.dumps({"status": response.status, "body": json.loads(response.read() or b"null")}))
except urllib.error.HTTPError as error:
    print(json.dumps({"status": error.code, "body": error.read().decode()[:2000]}))`;
  // Asynchronous: the relay and the doubles run in this process and answer while Hindsight works.
  const api = async (method, path, body) => {
    const { execFile } = await import("node:child_process");
    const out = await new Promise((resolve, reject) => execFile("docker", ["exec", HINDSIGHT, "python3", "-c", API, method, path, body === undefined ? "" : JSON.stringify(body)], { encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout))));
    return JSON.parse(out);
  };
  const operations = async (bank) => (await api("GET", `/${bank}/operations?limit=20`)).body.operations;
  const retain = (bank, text, async = true) => api("POST", `/${bank}/memories`, { items: [{ content: text }], async });
  const idle = async (bank, seconds) => {
    for (const end = Date.now() + seconds * 1000; ; ) {
      const live = (await operations(bank)).filter((each) => each.status === "pending" || each.status === "processing");
      if (live.length === 0 || Date.now() > end) return live;
      await sleep(3000);
    }
  };
  const facts = async (bank) => (await api("GET", `/${bank}/memories/list?limit=100`)).body.items?.length ?? 0;
  const paid = (since) => [...new Set(calls.slice(since).map((call) => `${call.paidBy} ${call.path}`))].sort();

  process.stdout.write("Each archive on its own account\n");
  for (const [who, expected] of [["ada", "ada /v1/messages"], ["grace", "grace /v1/chat/completions"], ["team", "memory role /v1/messages"]]) {
    const from = calls.length;
    const before = rows.length;
    await api("PUT", `/${BANK[who]}`, {});
    const sent = await retain(BANK[who], `Note 1: ${who} keeps a new fact, the Alpha project stores its data in PostgreSQL.`, false);
    await idle(BANK[who], 60);
    check(sent.status === 200 && (await facts(BANK[who])) > 0, `${who}: the fact is kept`);
    check(JSON.stringify(paid(from)) === JSON.stringify([expected]), `${who}: every call was ${expected} (${paid(from).join(", ")})`);
    const written = rows.slice(before);
    check(written.length > 0 && written.every((row) => row.userId === PEOPLE[who]?.userId && row.job === "memory"), `${who}: ${written.length} ledger rows, ${PEOPLE[who] ? "under them" : "under nobody"}`);
  }
  const reflectFrom = calls.length;
  const reflected = await api("POST", `/${BANK.ada}/reflect`, { query: "Where does the Alpha project keep its data?" });
  check(reflected.status === 200 && JSON.stringify(paid(reflectFrom)) === JSON.stringify(["ada /v1/messages"]), "ada: a reflection is hers too");

  process.stdout.write("A plan above its window: the work is kept and runs after the reset\n");
  const resetsAt = new Date(Date.now() + 75_000).toISOString();
  r.proxy.usage.set(ada, claudeUsage({ five: 0.9, week: 0.2, fiveResetsAt: resetsAt, weekResetsAt: new Date(Date.now() + 86_400_000).toISOString() }));
  await sleep(31_000);
  const holdFrom = calls.length;
  const factsBefore = await facts(BANK.ada);
  await retain(BANK.ada, "Note 2: the Alpha project deploys on Fridays.");
  await sleep(15_000);
  const held = (await operations(BANK.ada)).filter((each) => each.status === "pending");
  check(held.length > 0 && held.every((each) => !each.retry_count && !each.error_message) && calls.length === holdFrom, `ada: held, ${held.length} operations pending with no retry spent and no call`);
  r.proxy.usage.set(ada, free());
  check((await idle(BANK.ada, 150)).length === 0 && (await facts(BANK.ada)) > factsBefore, "ada: it ran after the reset and the fact is kept");
  check(JSON.stringify(paid(holdFrom)) === JSON.stringify(["ada /v1/messages"]), `ada: on her account (${paid(holdFrom).join(", ")})`);

  process.stdout.write("A person with nothing of their own waits\n");
  const eveFrom = calls.length;
  await api("PUT", `/${BANK.eve}`, {});
  await retain(BANK.eve, "Note 3: the Alpha project uses Terraform.");
  await sleep(15_000);
  const waiting = (await operations(BANK.eve)).filter((each) => each.status === "pending");
  check(waiting.length > 0 && waiting.every((each) => !each.retry_count) && calls.length === eveFrom, "eve: pending, and nobody was asked for her");
  for (const [what, asked] of [["a synchronous retain", retain(BANK.eve, "Note 5: the Alpha project moved to Fridays.", false)], ["a reflection", api("POST", `/${BANK.eve}/reflect`, { query: "Where does the Alpha project keep its data?" })]]) {
    const refused = await asked;
    check(refused.status >= 400 && waitingWords(refused.body)?.includes("no account or key is given") === true && calls.length === eveFrom, `eve: ${what} is refused with the reason`);
  }

  process.stdout.write("A relay that cannot be asked\n");
  docker("stop", "-t", "1", FORWARDER);
  await sleep(31_000);
  const downFrom = calls.length;
  await retain(BANK.grace, "Note 4: the Alpha project added a search index.");
  await sleep(10_000);
  const unasked = (await operations(BANK.grace)).filter((each) => each.status === "pending");
  check(unasked.length > 0 && unasked.every((each) => !each.retry_count) && calls.length === downFrom, "grace: held while the relay is away, nothing sent anywhere");
  docker("start", FORWARDER);
  check((await idle(BANK.grace, 150)).length === 0 && JSON.stringify(paid(downFrom)) === JSON.stringify(["grace /v1/chat/completions"]), "grace: it ran on her account once the relay was back");

  process.stdout.write("An account or a key that stops answering: the work waits and goes on by itself\n");
  await api("PUT", `/${BANK.kim}`, {});
  const marked = (file, status) => Object.assign(r.proxy.credentials.get(file), status ? { status: "error", status_message: status } : { status: undefined, status_message: undefined });
  const steps = [
    ["ada's plan account signed out (401, and listed so by the proxy)", BANK.ada, () => { refusing.set(accountPrefixOf(ada), 401); marked(ada, "unauthorized"); }, () => { refusing.clear(); marked(ada); }],
    ["the installation's account blocked (403, still listed as working)", BANK.team, () => refusing.set(accountPrefixOf(memory), 403), () => refusing.clear()],
    ["grace's account at its limit (429)", BANK.grace, () => refusing.set(accountPrefixOf(grace), 429), () => refusing.clear()],
    ["kim's own key refused (401), then replaced", BANK.kim, () => refusing.set("kim-key-one", 401), () => { kimKey = "kim-key-two"; }],
  ];
  for (const [index, [what, bank, stop, back]] of steps.entries()) {
    stop();
    // The account listing and the settled answer are held for half a minute.
    await sleep(31_000);
    const before = await facts(bank);
    await retain(bank, `Note ${10 + index}: the Alpha project keeps its logs for ${index + 1} weeks.`);
    await sleep(100_000);
    const during = await operations(bank);
    const waiting = during.filter((each) => each.status === "pending" || each.status === "processing");
    check(waiting.length > 0 && during.every((each) => each.status !== "failed") && waiting.every((each) => (each.retry_count ?? 0) <= 1),
      `${what}: kept after 100 s, ${waiting.length} pending, retries spent ${Math.max(0, ...waiting.map((each) => each.retry_count ?? 0))}`);
    back();
    skew += QUARTER_MS;
    const left = await idle(bank, 200);
    check(left.length === 0 && (await operations(bank)).every((each) => each.status !== "failed") && (await facts(bank)) > before, `${what}: it ran once it answered again and the fact is kept`);
    skew -= QUARTER_MS;
  }
  check(told.join() === "kim auth", `kim was told once (${told.join()}); a plan's sign-in is the usage alerts' to tell`);

  process.stdout.write("The check doctor runs\n");
  let said = "";
  try {
    docker("exec", HINDSIGHT, "python3", "-c", "import vera_memory_payer; vera_memory_payer.check()");
  } catch (err) {
    said = String(err.stderr).trim().split("\n").pop();
  }
  check(said === "", `the image still asks the extension ${said}`);
}

try {
  await main();
} catch (err) {
  process.stderr.write(`${err.stack ?? err}\n`);
  failed += 1;
} finally {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch { /* already gone */ }
  }
}
process.stdout.write(failed === 0 ? "proof passed\n" : `proof FAILED: ${failed} check(s)\n`);
process.exit(failed === 0 ? 0 : 1);
