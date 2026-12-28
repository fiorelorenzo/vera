// Every script here leaves through `process.stdout.write('', ...)`: a pipe takes its answer asynchronously, and `process.exit` right after a long one cuts it at 64 KiB.
// What runs INSIDE a container of the installation (piped to `node --input-type=module -`): puts Ada's and Bea's items into one store through the
// product's own store code, at the path that service itself uses, so a layout that moves takes the proof with it. `SEED` is JSON: `{ kind, people:
// [{ name, id, email, projects }] }`. Prints `SEEDED:<json>`: `{ <store>: { gone?, stays?, bea?, unfilled? } }`.
export const SEED_SCRIPT = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SRC = "/opt/vera/src";
const load = (path) => import(SRC + "/" + path);
const { kind, people } = JSON.parse(process.env.SEED);
const [ada, bea] = people;
const tenantId = process.env.VERA_TENANT ?? "vera";
// Where each service keeps its state is what it is started with (\`run-service.mjs\`), which a script run beside it is not given.
const { loadInstallEnv } = await load("tenant/install.mjs");
const { resolveRun } = await load("install/run-service.mjs");
loadInstallEnv();
const envOf = (service) => resolveRun(service).spec.env;
const given = (service, name) => {
  const value = envOf(service)[name];
  if (!value) throw new Error(service + " is started with no " + name);
  return value;
};
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (file, empty) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : empty);
const mark = (person, store) => (person === ada ? "zzada-" : "zzbea-") + store + "-item";
const done = {};
const both = { gone: true, bea: true };

const kinds = {
  async pages() {
    const file = join(given("pages", "VERA_STATE_DIR"), "pages.json");
    const doc = read(file, { version: 1, pages: [] });
    for (const p of people) doc.pages.push({ id: "page-" + p.name, userId: p.id, title: mark(p, "pages"), content: mark(p, "pages"), revision: 1, history: [], updatedAt: new Date().toISOString() });
    put(file, JSON.stringify(doc));
    done.pages = both;
  },
  async watch() {
    const file = join(given("watch", "VERA_STATE_DIR"), "watch.json");
    const doc = read(file, { watches: [] });
    for (const p of people) doc.watches.push({ id: "watch-" + p.name, userId: p.id, url: "https://example.com/" + mark(p, "watches"), label: mark(p, "watches"), pending: [], createdAt: new Date().toISOString() });
    put(file, JSON.stringify(doc));
    done.watches = both;
  },
  async plans() {
    // A plan of each one's with an open question, a tree of cards and a change asked of it, written by the planning service's own store. It is
    // halted, so the service moves nothing of it, and still asks the question and the tree.
    Object.assign(process.env, envOf("planning"));
    const { createMongo } = await load("services/skills/mongo.mjs");
    const { createPlanStore } = await load("services/planning/store.mjs");
    const { newPlanId, questionsOf } = await load("services/planning/plan.mjs");
    const { revise } = await load("services/planning/tree.mjs");
    const mongo = createMongo({ tenantId });
    const store = createPlanStore({ mongo });
    for (const p of people) {
      const text = mark(p, "plans");
      const card = (id, more) => ({ id, milestone: "m1", title: text, body: text, kind: "feature", ...more });
      const { proposal } = revise(undefined, { beside: "APP-1", title: text, project: { title: text, new: true }, milestones: [{ id: "m1", title: text }], cards: [card("c1"), card("c2", { after: ["c1"] })] });
      const [question] = questionsOf([{ text }]);
      await store.create({ id: newPlanId(), project: p.projects.alone, by: p.id, email: p.email, voice: null, conversationId: "conv-proof-" + p.name, title: text, goal: text, base: "reading", findings: [], questions: [{ id: "q1", ...question }], drawings: [], proposal, requests: [{ id: "r1", text, at: Date.now() }], round: 0, wake: null, halted: "error" });
    }
    await mongo.close();
    done.plans = both;
  },
  // What the head would sign for each one's research, signed where the installation's keys are (the Settings container): no other service can.
  async identities() {
    const { signIdentity } = await load("secrets/identity.mjs");
    const { readServiceSigner } = await load("secrets/identity-service.mjs");
    const head = readServiceSigner(tenantId, "head");
    done.identities = people.map((p) => signIdentity({ uid: p.id, email: p.email, voice: "chat", project: p.projects.alone, aud: "code-read" }, head, { ttlSec: 300 }));
  },
  // A call of the code reader's relay for each one, with no provider to answer it: what the web search service counts of their hour, in memory.
  async allowance() {
    Object.assign(process.env, envOf("websearch"));
    const { IDENTITY_HEADER } = await load("secrets/identity.mjs");
    const { readServiceKey } = await load("secrets/service-key.mjs");
    const { clientsDir } = await load("tenant/install.mjs");
    const { MODEL_RELAY_KEY_FILE, RELAY_URL, RELAY_PATH } = await load("services/websearch/model-relay.mjs");
    for (const p of people) {
      const headers = { authorization: "Bearer " + readServiceKey(join(clientsDir(), tenantId), MODEL_RELAY_KEY_FILE), [IDENTITY_HEADER]: p.identity, "content-type": "application/json" };
      const res = await fetch(RELAY_URL + RELAY_PATH, { method: "POST", headers, body: JSON.stringify({ system: "proof", messages: [{ role: "user", content: "proof" }] }) });
      if ([400, 401, 404, 405].includes(res.status)) throw new Error("the relay did not take the call: " + res.status);
    }
    done["research-allowance"] = { beaChecked: true };
  },
  async code() {
    const { createStore } = await load("services/code/store.mjs");
    const store = createStore(join(given("code", "VERA_STATE_DIR"), "board.json"));
    store.update((board) => {
      board.cards ??= {};
      board.prefs ??= {};
      for (const p of people) {
        board.cards["card-" + p.name] = { id: "card-" + p.name, installation: "proof", person: p.email, title: mark(p, "delegated-work") };
        board.prefs[p.email] = { note: mark(p, "delegated-work") };
      }
    });
    done["delegated-work"] = both;
  },
  async gates() {
    const { createGateBroker } = await load("services/escalation/gate-store.mjs");
    const gates = createGateBroker();
    for (const p of people) await gates.create({ question: mark(p, "questions"), userId: p.id });
    done.questions = both;
  },
  async projects() {
    const { createStore } = await load("services/projects/store.mjs");
    const store = createStore({ root: join(given("projects", "VERA_STATE_DIR"), "repos") });
    const write = (id, person, path, content) => store.write(id, [{ path, content }], { kind: "person", email: person.email });
    await write(ada.projects.alone, ada, "status.md", mark(ada, "projects") + "\\n");
    // The shared project is written by both.
    await write(ada.projects.shared, ada, "status.md", "keptada-projects-item\\n");
    await write(ada.projects.shared, bea, "notes.md", mark(bea, "projects") + "-in-the-shared-one\\n");
    await write(bea.projects.alone, bea, "status.md", mark(bea, "projects") + "\\n");
    // Shared once and taken back the way an earlier release did, which left no record: only what Bea wrote says so.
    await write(ada.projects.unshared, ada, "status.md", "keptada-projects-unshared\\n");
    await write(ada.projects.unshared, bea, "notes.md", mark(bea, "projects") + "-in-the-unshared-one\\n");
    done.projects = { gone: true, stays: true, bea: true };
  },
  async skills() {
    const { loadTenant } = await load("tenant/tenant.mjs");
    const { tenantDirFor } = await load("tenant/install.mjs");
    const { skillsDirFor } = await load("tenant/skills-dir.mjs");
    const { createStore, personActor } = await load("services/skills/store.mjs");
    const store = createStore({ dir: skillsDirFor(loadTenant(tenantDirFor(tenantId))), knownVoices: ["chat"] });
    await store.init();
    for (const p of people) {
      await store.library(p.id).write({ name: "proof-" + p.name, description: "Use when the erasure proof looks for a marker in a library of its own.", body: mark(p, "skills"), audience: { voices: [], agents: true } }, personActor(p.id));
    }
    done.skills = both;
  },
  async workspace() {
    const dir = given("workspace", "WORKSPACE_DIR");
    // Where the workspace keeps what a voice's tools and the Files page see (\`workspace.mjs\`): a person's export reads nothing else of their folder.
    for (const p of people) put(join(dir, "people", "u-" + p.id, "files", "vera", "note.txt"), mark(p, "files") + "\\n");
    done.files = both;
    const { sandboxEgressDirName } = await load("services/workspace/sandbox-shape.mjs");
    const logs = join(given("sandbox-egress", "VERA_STATE_DIR"), "sandbox-egress", "logs");
    for (const p of people) put(join(logs, sandboxEgressDirName(p.id) + ".log"), mark(p, "sandbox-logs") + "\\n");
    done["sandbox-logs"] = both;
    // The notifier of a compose installation makes a pass for the owner alone, so what it would drop for another person is written for it.
    for (const p of people) put(join(homedir(), ".local", "state", "vera", tenantId, "routine-notify." + p.id + ".json"), JSON.stringify({ seen: [mark(p, "scheduled-notices")] }));
    done["scheduled-notices"] = both;
  },
  async artifacts() {
    const dir = given("artifacts", "ARTIFACTS_DIR");
    const make = (slug, text, manifest) => {
      put(join(dir, slug, "index.html"), "<p>" + text + "</p>\\n");
      put(join(dir, slug, "artifact.json"), JSON.stringify({ slug, title: text, createdAt: new Date().toISOString(), expiresAt: null, ...manifest }));
    };
    make("proof-ada", mark(ada, "artifacts"), { userId: ada.id });
    make("proof-shared", "keptada-artifacts-item", { userId: ada.id, share: { users: [bea.id] } });
    make("proof-bea", mark(bea, "artifacts"), { userId: bea.id });
    done.artifacts = { gone: true, stays: true, bea: true };
  },
  async memory() {
    const { loadTenant } = await load("tenant/tenant.mjs");
    const { tenantDirFor } = await load("tenant/install.mjs");
    const { bankFor } = await load("tenant/memory-bank.mjs");
    const { credentialReader } = await load("secrets/credential-reader.mjs");
    const { hindsightUrlFor } = await load("services/memory-gate/hindsight-compose.mjs");
    const tenant = loadTenant(tenantDirFor(tenantId));
    const key = credentialReader(tenant)("HINDSIGHT_API_KEY");
    for (const p of people) {
      const bank = bankFor(tenant, { userId: p.id });
      const res = await fetch(hindsightUrlFor() + "/v1/default/banks/" + bank, { method: "PUT", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ name: mark(p, "memory"), mission: mark(p, "memory") }) });
      if (!res.ok) throw new Error("Hindsight answered " + res.status + " to a bank");
    }
    done.memory = both;
  },
};

await kinds[kind]();
console.log("SEEDED:" + JSON.stringify(done));
process.stdout.write('', () => process.exit(0));
`;

/** Every bank of Hindsight as one line of JSON each: the archive's own answer is searched, not its database files. */
export const MEMORY_DUMP = `
const load = (path) => import("/opt/vera/src/" + path);
const { loadTenant } = await load("tenant/tenant.mjs");
const { tenantDirFor } = await load("tenant/install.mjs");
const { credentialReader } = await load("secrets/credential-reader.mjs");
const { hindsightUrlFor } = await load("services/memory-gate/hindsight-compose.mjs");
const key = credentialReader(loadTenant(tenantDirFor(process.env.VERA_TENANT ?? "vera")))("HINDSIGHT_API_KEY");
const get = async (path) => {
  const res = await fetch(hindsightUrlFor() + path, { headers: { authorization: "Bearer " + key } });
  if (!res.ok) throw new Error("Hindsight answered " + res.status + " to " + path);
  return res.json();
};
const listed = await get("/v1/default/banks");
// What a bank says of itself; its counts and times are left out, which change under another person's feet.
for (const bank of listed.banks ?? []) console.log(JSON.stringify([bank.bank_id, bank.name ?? null, bank.mission ?? null]));
process.stdout.write('', () => process.exit(0));
`;

/**
 * The accounts at the providers, run inside the Settings service: \`PROOF_STEP\` \`plans\` writes Claude plan sign-ins (invented tokens) where the
 * subscription proxy keeps them and Google token files where the hosted accounts keep theirs, then waits for the proxy to list the plans; \`sessions\`
 * makes each person's WhatsApp session at the gateway, never started, so nothing reaches WhatsApp; \`list\` prints what the gateway and the proxy hold.
 * Prints \`ACCOUNTS:<json>\`.
 */
export const ACCOUNTS_SCRIPT = `
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const load = (path) => import("/opt/vera/src/" + path);
const { loadTenant } = await load("tenant/tenant.mjs");
const { tenantDirFor, clientsDir, subscriptionProxyPort } = await load("tenant/install.mjs");
const { createProxyClient, readManagementKey, poolNote } = await load("providers/subscription-proxy.mjs");
const tenant = loadTenant(tenantDirFor(process.env.VERA_TENANT ?? "vera"));
const credentials = join(clientsDir(), tenant.id);
const proxy = createProxyClient({ port: subscriptionProxyPort(), managementKey: readManagementKey(credentials) });
const step = process.env.PROOF_STEP;
const people = JSON.parse(process.env.SEED ?? "[]");
const [ada, bea] = people;

async function gateway(method, path, body) {
  const server = tenant.servers.find((s) => s.hosted?.kind === "openwa");
  if (!server) throw new Error("no WhatsApp account is configured");
  const key = readFileSync(join(credentials, server.hosted.adminKeyFile ?? "openwa-admin.secret"), "utf8").trim();
  const res = await fetch("http://127.0.0.1:2785/api" + path, { method, headers: { "x-api-key": key, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error("OpenWA answered " + res.status + " to " + method + " " + path + " " + JSON.stringify(answer));
  return Array.isArray(answer) ? answer : answer?.data ?? answer;
}

if (step === "plans") {
  const dir = join(process.env.VERA_DATA, "subscription-proxy");
  const plan = (file, person, note) =>
    writeFileSync(join(dir, file), JSON.stringify({ type: "claude", email: file + "@example.test", access_token: "sk-ant-oat01-proof-invented", refresh_token: "sk-ant-ort01-proof-invented", expired: "2030-01-01T00:00:00Z", note: poolNote({ uid: person.id, email: person.email, ...note }) }), { mode: 0o600 });
  plan("claude-proof-a.json", ada, { name: "zzada-linked-accounts-item" });
  plan("claude-proof-b.json", ada, { name: "keptada-linked-accounts-item", grants: [{ who: bea.email, models: ["*"] }] });
  plan("claude-proof-c.json", bea, { name: "zzbea-linked-accounts-item" });
  plan("claude-proof-d.json", bea, { name: "lent-to-the-other", grants: [{ who: ada.email, models: ["*"] }] });
  for (const [server, person, mark] of [["google-ada", ada, "zzada-"], ["google-bea", bea, "zzbea-"]]) {
    const home = join(process.env.VERA_DATA, "gws-accounts", server);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, mark + "linked-accounts-item@example.test.json"), JSON.stringify({ refresh_token: mark + "linked-accounts-item-token", of: person.name }), { mode: 0o600 });
  }
  let listed = [];
  for (let i = 0; i < 30; i += 1) {
    listed = await proxy.accounts();
    if (listed.filter((account) => account.note).length >= 4) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (listed.filter((account) => account.note).length < 4) throw new Error("the subscription proxy lists " + listed.length + " of the 4 plans written for it");
  console.log("ACCOUNTS:" + JSON.stringify({ plans: listed.length }));
}
if (step === "sessions") {
  for (const server of tenant.servers.filter((s) => s.hosted?.kind === "openwa")) await gateway("POST", "/sessions", { name: server.hosted.account });
  console.log("ACCOUNTS:" + JSON.stringify({}));
}
if (step === "list") {
  const sessions = (await gateway("GET", "/sessions")).map((session) => session.name);
  const plans = (await proxy.accounts()).map((account) => ({ name: account.name, note: account.note }));
  console.log("ACCOUNTS:" + JSON.stringify({ sessions, plans }));
}
process.stdout.write('', () => process.exit(0));
`;

/**
 * Every secret value the secret census lists (\`secret-census.mjs\`), opened, run inside the Settings service. A person's export must hold none. Prints
 * \`SECRETS:<json>\`; the proof keeps them in memory and never logs one.
 */
export const SECRETS_SCRIPT = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const load = (path) => import("/opt/vera/src/" + path);
const { loadTenant } = await load("tenant/tenant.mjs");
const { tenantDirFor } = await load("tenant/install.mjs");
const { censusOf, secretRoots, settingsDirOf } = await load("services/settings/secret-census.mjs");
const { readCredential } = await load("secrets/vault.mjs");
const tenant = loadTenant(tenantDirFor(process.env.VERA_TENANT ?? "vera"));
const roots = secretRoots({ tenant, settingsDir: settingsDirOf(tenant.id) });
const values = new Set();
for (const record of censusOf({ tenant, roots })) {
  if (record.store.kind !== "sealed-file") continue;
  const path = join(roots[record.store.root], record.store.path);
  if (existsSync(path)) values.add(String(readCredential(path, { aad: record.store.aad, tenant }) ?? "").trim());
}
console.log("SECRETS:" + JSON.stringify([...values]));
process.stdout.write('', () => process.exit(0));
`;

/** One run of the usage guard, with the environment its own container starts it with. */
export const BUDGET_SCRIPT = `
import { spawnSync } from "node:child_process";
const { loadInstallEnv } = await import("/opt/vera/src/tenant/install.mjs");
const { resolveRun } = await import("/opt/vera/src/install/run-service.mjs");
loadInstallEnv();
const { spec, env } = resolveRun("budget-guard");
const ran = spawnSync(spec.command[0], spec.command.slice(1), { env, stdio: "inherit" });
process.exit(ran.status ?? 1);
`;

/**
 * What runs inside the head (CommonJS, piped to `node -` in `/app/api`): \`PROOF_MODE\` is \`mint\` (sessions for \`PROOF_EMAILS\`), \`seed\` (\`SEED\`: the head's
 * own stores), \`leftover\` (a push subscription of one account), \`dump\` (every collection and search index, a line a document) or \`http\` (\`SEED\`: one request to the head itself).
 */
export const HEAD_SCRIPT = `
const moduleAlias = require('module-alias');
moduleAlias.addAlias('~', '/app/api');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
/** A push device that takes what it is sent: real keys, or nothing can be encrypted for it and the gates stay undelivered; the endpoint is the double. */
const device = (userId, marker) => ({ userId, endpoint: 'https://oauth2.googleapis.com/push/' + marker, keys: { p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
const { connectDb } = require('~/db');
(async () => {
  const mode = process.env.PROOF_MODE;
  if (mode === 'http') {
    const { method, route, token, body } = JSON.parse(process.env.SEED);
    const res = await fetch('http://127.0.0.1:' + (process.env.PORT || 3080) + route, {
      method,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36 erase-proof' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let answer = text;
    try { answer = JSON.parse(text); } catch {}
    const cookies = res.headers.getSetCookie().map((each) => each.split(';')[0]);
    console.log('ANSWER:' + JSON.stringify({ status: res.status, body: answer, ...(cookies.length > 0 ? { cookies } : {}) }));
    return process.stdout.write('', () => process.exit(0));
  }
  if (mode === 'expire') {
    const { id } = JSON.parse(process.env.SEED);
    await connectDb();
    const mongoose = require('mongoose');
    const found = await mongoose.connection.db.collection('tenantexports').findOneAndUpdate({ userId: id }, { $set: { expiresAt: new Date(0) } });
    console.log('EXPIRED:' + JSON.stringify({ ref: found?.ref ?? null }));
    return process.stdout.write('', () => process.exit(0));
  }
  if (mode === 'export-ref') {
    const { id } = JSON.parse(process.env.SEED);
    await connectDb();
    const mongoose = require('mongoose');
    const found = await mongoose.connection.db.collection('tenantexports').findOne({ userId: id });
    console.log('REF:' + JSON.stringify({ ref: found?.ref ?? null }));
    return process.stdout.write('', () => process.exit(0));
  }
  if (mode === 'leftover') {
    const { id } = JSON.parse(process.env.SEED);
    const file = '/app/tenant-push/subscriptions.json';
    const subscriptions = JSON.parse(fs.readFileSync(file, 'utf8'));
    subscriptions.push(device(id, 'zzada-devices-item'));
    fs.writeFileSync(file, JSON.stringify(subscriptions));
    return process.stdout.write('', () => process.exit(0));
  }
  await connectDb();
  const { tenantStorage, installationTenantId } = require('@librechat/data-schemas');
  // The proof writes and reads everybody's records, as an operator's script does, and says so.
  if (installationTenantId()) tenantStorage.enterWith({ tenantId: installationTenantId(), installation: 'operator-script' });
  const models = require('~/models');
  const mongoose = require('mongoose');
  const db = mongoose.connection.db;
  if (mode === 'mint') {
    const out = {};
    for (const email of process.env.PROOF_EMAILS.split(',')) {
      const user = await models.findUser({ email });
      if (!user) throw new Error('no account ' + email);
      const { session } = await models.createSession(String(user._id), { expiresIn: 43200000 });
      out[email] = { userId: String(user._id), sessionId: String(session._id), token: await models.generateToken(user, 43200000) };
    }
    console.log('MINT:' + JSON.stringify(out));
  }
  if (mode === 'dump') {
    for (const { name } of await db.listCollections().toArray()) {
      for (const doc of await db.collection(name).find({}).toArray()) console.log(name + ' ' + JSON.stringify(doc));
    }
    if (process.env.MEILI_HOST) {
      for (const index of ['convos', 'messages']) {
        const res = await fetch(process.env.MEILI_HOST + '/indexes/' + index + '/documents?limit=1000', { headers: { authorization: 'Bearer ' + process.env.MEILI_MASTER_KEY } });
        if (res.ok) for (const doc of (await res.json()).results) console.log('search:' + index + ' ' + JSON.stringify(doc));
        else if (res.status !== 404) throw new Error('search answered ' + res.status);
      }
    }
  }
  if (mode === 'seed') {
    const { people } = JSON.parse(process.env.SEED);
    const id = (value) => new mongoose.Types.ObjectId(value);
    const add = async (collection, doc) => (await db.collection(collection).insertOne({ createdAt: new Date(), updatedAt: new Date(), ...doc })).insertedId;
    const Conversation = mongoose.models.Conversation;
    const Message = mongoose.models.Message;
    const projects = {};
    const [ada, bea] = people;
    // Bea's first, so what a sealed record holds of hers is before anything of Ada's.
    for (const p of [bea, ada]) {
      const mark = (store) => (p === ada ? 'zzada-' : 'zzbea-') + store + '-item';
      const conversationId = 'conv-proof-' + p.name;
      await Conversation.create({ conversationId, user: p.id, title: mark('chats'), endpoint: 'openAI' });
      await Message.create({ conversationId, messageId: 'msg-proof-' + p.name, user: p.id, sender: 'User', text: mark('chats'), isCreatedByUser: true });
      for (const [dir, file] of [['/app/uploads', 'note.txt'], ['/app/client/public/images', 'me.png']]) {
        fs.mkdirSync(path.join(dir, p.id), { recursive: true });
        fs.writeFileSync(path.join(dir, p.id, file), mark('chats') + '\\\\n');
      }
      await add('presets', { presetId: 'preset-' + p.name, user: p.id, title: mark('chats') });
      await add('keys', { userId: id(p.id), name: mark('account'), value: 'x' });
      // Most of the month's allowance, so the usage guard has an alert to send about them.
      await add('transactions', { user: id(p.id), context: mark('usage'), model: 'proof', tokenType: 'prompt', rawAmount: -9900000, tokenValue: -9900000 });
      await db.collection('balances').updateOne({ user: id(p.id) }, { $set: { proofNote: mark('usage') } }, { upsert: true });
      await add('machines', { user: id(p.id), id: 'proofmachine-' + p.name, name: mark('machines'), keyHash: 'proof-hash-' + p.name, keyPrefix: 'vm_proof', os: 'linux', hostname: 'proof-host-' + p.name });
      await add('channelidentities', { tenantId: 'proof', identity: { tenantId: 'proof', channelId: 'proof', channelRevision: '1', teamId: 'team', externalUserId: 'ext-' + p.name, agentId: 'agent' }, linkId: 'link-' + p.name, revision: '1', state: 'revoked', ticketHash: 'ticket-' + p.name, ticketExpiresAtMs: 0, expiresAtMs: 0, userId: p.id, accountLabel: mark('channels') });
      const file = '/app/tenant-push/subscriptions.json';
      const subscriptions = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      subscriptions.push(device(p.id, mark('devices')));
      fs.writeFileSync(file, JSON.stringify(subscriptions));
      const agent = await add('agents', { id: 'agent_proof_' + p.name, name: mark('creations'), author: id(p.id), authorName: p.name, provider: 'openAI', model: 'gpt-4o', versions: [] });
      await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(p.id), resourceType: 'agent', resourceId: agent, permBits: 15, grantedBy: id(p.id) });
      const alone = await add('chatprojects', { user: p.id, name: mark('shared-projects') });
      projects[p.name] = { alone: String(alone) };
      await models.recordAuditEntry({ action: 'audit.purged', actor: { type: 'user', id: p.id, name: p.email }, target: { type: 'audit_log' }, metadata: { note: p === ada ? 'proof-a' : 'zzbea-head-audit-item' } });
    }
    // Ada's project, shared with Bea to write; a project of Bea's that Ada can read, and a role grant of Ada's own.
    const shared = await add('chatprojects', { user: ada.id, name: 'keptada-shared-projects-item' });
    projects[ada.name].shared = String(shared);
    await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(bea.id), resourceType: 'project', resourceId: shared, permBits: 3, grantedBy: id(ada.id) });
    projects[ada.name].unshared = String(await add('chatprojects', { user: ada.id, name: 'keptada-shared-projects-unshared' }));
    const beas = await add('chatprojects', { user: bea.id, name: 'zzbea-grants-item' });
    await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(ada.id), resourceType: 'project', resourceId: beas, permBits: 1, grantedBy: id(bea.id) });
    await add('systemgrants', { principalType: 'user', principalId: id(ada.id), capability: 'zzada-grants-item' });
    // Access each gave an app from outside (outside/ in the head), as it writes it; Bea's has ended, or a restart of the head would end it itself.
    for (const p of people) {
      const app = (p === ada ? 'zzada-' : 'zzbea-') + 'account-outside-app';
      await add('tenantoutsideaccesses', { grantId: 'grant-' + p.name, userId: p.id, clientId: 'app', name: app, createdAt: new Date(), expiresAt: new Date(Date.now() + 864e5), endedAt: new Date(), endedReason: 'app' });
      await add('tenantoutsidechoices', { userId: p.id, levels: { ['connector:' + app]: 'read' } });
      await add('tenantoutsidecalls', { userId: p.id, grantId: 'grant-' + p.name, clientId: 'app', tool: app, function: null, outcome: 'ok', at: new Date() });
    }
    // GitHub as the Settings service keeps it: each one's sign-in (sealed; no App is set up here to open it or take it back) and a repository
    // each linked, Ada's in her shared project and Bea's in one of hers.
    const link = (p, at) => ({ id: at, host: 'github', repositoryId: p === ada ? 1 : 2, fullName: 'proof/' + p.name, branch: 'main', linkedBy: p.id, linkedByLogin: (p === ada ? 'zzada-' : 'zzbea-') + 'linked-accounts-item-login', state: 'ok' });
    await db.collection('chatprojects').updateOne({ _id: shared }, { $set: { repositories: [link(ada, 'proof-link-ada')] } });
    await add('chatprojects', { user: bea.id, name: 'zzbea-linked-accounts-item-project', repositories: [link(bea, 'proof-link-bea')] });
    for (const p of people) await db.collection('veragithubaccounts').insertOne({ _id: p.id, githubId: p === ada ? 1 : 2, login: (p === ada ? 'zzada-' : 'zzbea-') + 'linked-accounts-item-account', sealed: 'proof' });
    // Ada signed in to a connector whose provider refuses to take the access back.
    const { MCPTokenStorage } = require('@librechat/api');
    await MCPTokenStorage.storeTokens({
      userId: ada.id,
      serverName: 'proof-oauth',
      tokens: { access_token: 'proof-oauth-access', refresh_token: 'proof-oauth-refresh', token_type: 'Bearer', expires_in: 86400 },
      createToken: models.createToken,
      updateToken: models.updateToken,
      deleteTokens: models.deleteTokens,
      findToken: models.findToken,
      clientInfo: { client_id: 'proof', client_secret: 'invented' },
      metadata: { client_source: 'configured', server_url: 'http://127.0.0.1:9699/mcp', token_endpoint: 'http://127.0.0.1:9699/token', revocation_endpoint: 'http://127.0.0.1:9699/revoke' },
    });
    /* What was written past the models names no tenant: it gets the installation's, as the head's start gives it. */
    await require('/app/config/tenant-stamp').stampTenant(db, process.env.VERA_TENANT_ID);
    const both = { gone: true, bea: true };
    console.log('SEEDED:' + JSON.stringify({ projects, stores: {
      account: both, chats: both, usage: both, machines: both, channels: both, devices: both,
      creations: both, 'shared-projects': { gone: true, stays: true, bea: true }, grants: both,
    } }));
  }
  process.stdout.write('', () => process.exit(0));
})().catch((e) => { console.error('FAILED:' + e.stack); process.exit(1); });
`;

/**
 * The tenant file (run in the services image, before the services first start): every part of the product the proof fills is switched on; Ada and Bea are
 * members of a role each, with a connector and a Google account of their own; Ada holds a model grant. One commit, so the history holds it. Prints nothing.
 */
export const TENANT_SCRIPT = `
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { layoutFor } from "/opt/vera/src/install/install.mjs";
import { createRequire } from "node:module";
const { parseDocument } = createRequire("/opt/vera/package.json")("yaml");
const L = layoutFor(process.env.VERA_ROOT, "vera");
const file = join(L.tenantDir, "tenant.yaml");
const doc = parseDocument(readFileSync(file, "utf8"));
const people = JSON.parse(process.env.SEED);
const [ada, bea] = people;
const node = (value) => doc.createNode(value);

for (const flag of ["projects", "skills", "code", "planning", "codeReader", "meilisearch", "subscriptionProxy"]) doc.setIn(["features", flag], true);
doc.set("skills", node({}));
mkdirSync(L.credentialDir, { recursive: true, mode: 0o700 });
const secret = (ref, name, value = randomBytes(32).toString("hex")) => {
  doc.setIn(["credentials", ref], name);
  writeFileSync(join(L.credentialDir, name), value + "\\n", { mode: 0o600 });
};
secret("SKILLS_API_KEY", "skills.token");
secret("MEILI_MASTER_KEY", "meili-master-key.secret");
secret("CODE_READER_API_KEY", "code-reader.token");
// Planning is on, so that its own door erases a plan.
secret("PLANNING_API_KEY", "planning.token");
doc.addIn(["servers"], node({ name: "planning", transport: { kind: "streamable-http", url: "http://127.0.0.1:8338/mcp" }, auth: { kind: "header", header: "Authorization", ref: "PLANNING_API_KEY", scheme: "Bearer" }, chatMenu: false, timeout: 60000, identity: "vera", healthcheck: { tool: "plan_status", args: {} }, writeTools: [] }));
doc.setIn(["credentials", "PROJECTS_API_KEY"], "projects.token");
doc.addIn(["servers"], node({ name: "projects", transport: { kind: "streamable-http", url: "http://127.0.0.1:8335/mcp" }, auth: { kind: "header", header: "Authorization", ref: "PROJECTS_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "list_projects", args: {} }, chatMenu: false, timeout: 60000, identity: "vera" }));
doc.addIn(["models", "providers"], node({ id: "plans", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-sonnet-5", label: "claude-sonnet-5" }] }));
// A grant of Ada's that ending her access leaves, for the erasure to take out of the file.
doc.setIn(["models", "providers", 0, "grants"], node([{ who: ada.email }]));
doc.set("spend", node({ perUser: { start: 10000000, refill: 10000000, interval: { value: 1, unit: "months" } } }));
// The usage guard tells the administrators of a spend, whom it finds by the address of their inbox route.
doc.setIn(["inbox", "senders", 0, "email"], "admin@example.test");
if (!doc.get("roles")) doc.set("roles", node([]));
const grants = ["browsers.add", "browser.use", "connectors.add_supported", "secrets.write"];
doc.addIn(["roles"], node({ name: "proof-staff", capabilities: {}, members: [ada.email], grants }));
// Bea's own role carries her marker: it must come out of the erasure as it went in.
doc.addIn(["roles"], node({ name: "zzbea-roster-item", capabilities: {}, members: [bea.email], grants }));
for (const [index, p] of people.entries()) {
  const mark = (index === 0 ? "zzada-" : "zzbea-") + "connectors-item";
  doc.addIn(["servers"], node({ name: "proof-" + p.name, owner: p.email, title: mark, transport: { kind: "streamable-http", url: "https://example.com/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "vera", gateUnclassified: true }));
  writeFileSync(join(L.credentialDir, "google-client-" + p.name + ".secret"), JSON.stringify({ installed: { client_id: "proof.apps.googleusercontent.com", client_secret: "invented", redirect_uris: ["http://localhost"] } }) + "\\n", { mode: 0o600 });
  doc.addIn(["servers"], node({ name: "google-" + p.name, owner: p.email, transport: { kind: "streamable-http", url: "http://127.0.0.1:" + (8771 + index) + "/mcp" }, auth: { kind: "none" }, chatMenu: false, timeout: 60000, identity: "vera", gateUnclassified: true, hosted: { kind: "google-workspace", clientFile: "google-client-" + p.name + ".secret" } }));
}
// A connector of Ada's that signs in at a provider (the double on 9699, the far end of the range a browser profile is given, which the doctor takes as the install's), which refuses every revocation.
secret("PROOF_OAUTH_ID", "proof-oauth-id.secret", "proof");
secret("PROOF_OAUTH_SECRET", "proof-oauth-secret.secret");
doc.addIn(["servers"], node({ name: "proof-oauth", owner: ada.email, title: "zzada-connectors-oauth", transport: { kind: "streamable-http", url: "http://127.0.0.1:9699/mcp" }, auth: { kind: "oauth", authorizationUrl: "http://127.0.0.1:9699/authorize", tokenUrl: "http://127.0.0.1:9699/token", clientIdRef: "PROOF_OAUTH_ID", clientSecretRef: "PROOF_OAUTH_SECRET" }, chatMenu: false, timeout: 60000, identity: "vera", gateUnclassified: true }));
// Every connector is mounted on a voice, or no later change is accepted.
for (const name of ["projects", "planning", "proof-oauth", ...people.flatMap((p) => ["proof-" + p.name, "google-" + p.name])]) doc.addIn(["voices", 0, "servers"], name);
writeFileSync(file, String(doc));
const git = (...args) => execFileSync("git", ["-c", "user.email=proof@example.test", "-c", "user.name=proof", "-c", "safe.directory=*", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
git("add", "-A");
git("commit", "-q", "-m", "proof: the parts the proof fills, and two members");
`;
