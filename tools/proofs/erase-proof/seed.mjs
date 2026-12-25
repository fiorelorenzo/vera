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
const state = (service) => process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", service);
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (file, empty) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : empty);
const mark = (person, store) => (person === ada ? "zzada-" : "zzbea-") + store + "-item";
const done = {};
const both = { gone: true, bea: true };

const kinds = {
  async pages() {
    const file = join(state("pages"), "pages.json");
    const doc = read(file, { version: 1, pages: [] });
    for (const p of people) doc.pages.push({ id: "page-" + p.name, userId: p.id, title: mark(p, "pages"), content: mark(p, "pages") });
    put(file, JSON.stringify(doc));
    done.pages = both;
  },
  async watch() {
    const file = join(state("watch"), "watch.json");
    const doc = read(file, { watches: [] });
    for (const p of people) doc.watches.push({ id: "watch-" + p.name, userId: p.id, url: "https://example.com/" + mark(p, "watches"), label: mark(p, "watches"), pending: [], createdAt: new Date().toISOString() });
    put(file, JSON.stringify(doc));
    done.watches = both;
  },
  async code() {
    const { createStore } = await load("services/code/store.mjs");
    const store = createStore(join(state("code"), "board.json"));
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
    const store = createStore({ root: join(state("projects"), "repos") });
    const write = (id, person, content) => store.write(id, [{ path: "status.md", content }], { kind: "person", email: person.email });
    await write(ada.projects.alone, ada, mark(ada, "projects") + "\\n");
    await write(ada.projects.shared, ada, "keptada-projects-item\\n");
    await write(bea.projects.alone, bea, mark(bea, "projects") + "\\n");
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
    const dir = process.env.WORKSPACE_DIR ?? join(homedir(), ".local", "state", "vera", "workspace");
    for (const p of people) put(join(dir, "people", "u-" + p.id, "vera", "note.txt"), mark(p, "files") + "\\n");
    done.files = both;
    const { sandboxEgressDirName } = await load("services/workspace/sandbox-shape.mjs");
    const logs = join(homedir(), ".local", "state", "vera", tenantId, "sandbox-egress", "logs");
    for (const p of people) put(join(logs, sandboxEgressDirName(p.id) + ".log"), mark(p, "sandbox-logs") + "\\n");
    done["sandbox-logs"] = both;
    for (const p of people) put(join(homedir(), ".local", "state", "vera", tenantId, "routine-notify." + p.id + ".json"), JSON.stringify({ seen: [mark(p, "scheduled-notices")] }));
    done["scheduled-notices"] = both;
  },
  async artifacts() {
    const dir = process.env.VERA_ARTIFACTS_DIR;
    if (!dir) { done.artifacts = { unfilled: "the artifacts service names no directory" }; return; }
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
      const res = await fetch(hindsightUrlFor() + "/v1/default/banks/" + bank, { method: "PUT", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify({ mission: mark(p, "memory") }) });
      if (!res.ok) throw new Error("Hindsight answered " + res.status + " to a bank");
    }
    done.memory = both;
  },
};

await kinds[kind]();
console.log("SEEDED:" + JSON.stringify(done));
process.exit(0);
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
for (const bank of listed.banks ?? []) console.log(JSON.stringify([bank, await get("/v1/default/banks/" + bank.bank_id + "/profile")]));
process.exit(0);
`;

/**
 * What runs inside the head (CommonJS, piped to `node -` in `/app/api`): \`PROOF_MODE\` is \`mint\` (sessions for \`PROOF_EMAILS\`), \`seed\` (\`SEED\`: the head's
 * own stores), \`dump\` (every collection and search index, a line a document) or \`erase\` (the administrator's request and retries, over HTTP).
 */
export const HEAD_SCRIPT = `
const moduleAlias = require('module-alias');
moduleAlias.addAlias('~', '/app/api');
const fs = require('fs');
const path = require('path');
const { connectDb } = require('~/db');
(async () => {
  await connectDb();
  const models = require('~/models');
  const mongoose = require('mongoose');
  const db = mongoose.connection.db;
  const mode = process.env.PROOF_MODE;
  if (mode === 'mint') {
    const out = {};
    for (const email of process.env.PROOF_EMAILS.split(',')) {
      const user = await models.findUser({ email });
      if (!user) throw new Error('no account ' + email);
      const { session } = await models.createSession(String(user._id), { expiresIn: 7200000 });
      out[email] = { userId: String(user._id), sessionId: String(session._id), token: await models.generateToken(user, 7200000) };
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
    const { people, owner } = JSON.parse(process.env.SEED);
    const id = (value) => new mongoose.Types.ObjectId(value);
    const add = async (collection, doc) => (await db.collection(collection).insertOne({ createdAt: new Date(), updatedAt: new Date(), ...doc })).insertedId;
    const Conversation = mongoose.models.Conversation;
    const Message = mongoose.models.Message;
    const projects = {};
    for (const [index, p] of people.entries()) {
      const mark = (store) => (index === 0 ? 'zzada-' : 'zzbea-') + store + '-item';
      const conversationId = 'conv-proof-' + p.name;
      await Conversation.create({ conversationId, user: p.id, title: mark('chats'), endpoint: 'openAI' });
      await Message.create({ conversationId, messageId: 'msg-proof-' + p.name, user: p.id, sender: 'User', text: mark('chats'), isCreatedByUser: true });
      for (const [dir, file] of [['/app/uploads', 'note.txt'], ['/app/client/public/images', 'me.png']]) {
        fs.mkdirSync(path.join(dir, p.id), { recursive: true });
        fs.writeFileSync(path.join(dir, p.id, file), mark('chats') + '\\\\n');
      }
      await add('presets', { presetId: 'preset-' + p.name, user: p.id, title: mark('chats') });
      await add('keys', { userId: id(p.id), name: mark('account'), value: 'x' });
      await add('transactions', { user: id(p.id), context: mark('usage'), tokenType: 'prompt', rawAmount: -1, tokenValue: -1 });
      await add('machines', { user: id(p.id), machineId: 'machine-' + p.name, name: mark('machines'), credentialHash: 'hash-' + p.name });
      await add('channelidentities', { userId: id(p.id), platform: 'proof', externalId: 'ext-' + p.name, displayName: mark('channels') });
      const file = '/app/tenant-push/subscriptions.json';
      const subscriptions = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
      subscriptions.push({ userId: p.id, endpoint: 'https://push.example.test/' + mark('devices'), keys: { p256dh: 'x', auth: 'y' } });
      fs.writeFileSync(file, JSON.stringify(subscriptions));
      const agent = await add('agents', { id: 'agent_proof_' + p.name, name: mark('creations'), author: id(p.id), authorName: p.name, provider: 'openAI', model: 'gpt-4o', versions: [] });
      await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(p.id), resourceType: 'agent', resourceId: agent, permBits: 15, grantedBy: id(p.id) });
      const alone = await add('chatprojects', { user: p.id, name: mark('shared-projects') });
      projects[p.name] = { alone: String(alone) };
    }
    const [ada, bea] = people;
    const shared = await add('chatprojects', { user: ada.id, name: 'keptada-shared-projects-item' });
    projects[ada.name].shared = String(shared);
    await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(bea.id), resourceType: 'project', resourceId: shared, permBits: 1, grantedBy: id(ada.id) });
    const beas = await add('chatprojects', { user: bea.id, name: 'zzbea-grants-item' });
    await add('aclentries', { principalType: 'user', principalModel: 'User', principalId: id(ada.id), resourceType: 'project', resourceId: beas, permBits: 1, grantedBy: id(bea.id) });
    for (const [p, who] of [[ada, ada], [bea, bea]]) {
      await models.recordAuditEntry({ action: 'audit.purged', actor: { type: 'user', id: p.id, name: who.email }, target: { type: 'audit_log' }, metadata: { note: (p === ada ? 'proof-ada' : 'zzbea-head-audit-item') } });
    }
    const both = { gone: true, bea: true };
    console.log('SEEDED:' + JSON.stringify({ projects, stores: {
      account: both, chats: both, usage: both, machines: both, channels: both, devices: both,
      creations: both, 'shared-projects': { gone: true, stays: true, bea: true },
      grants: { bea: true }, 'head-audit': { bea: true },
    } }));
  }
  if (mode === 'erase') {
    const { token, email, path: route, method } = JSON.parse(process.env.SEED);
    const res = await fetch('http://127.0.0.1:' + (process.env.PORT || 3080) + route, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 erase-proof' },
      ...(method === 'POST' ? { body: JSON.stringify(email ? { email, confirm: email } : {}) } : {}),
    });
    console.log('ANSWER:' + JSON.stringify({ status: res.status, body: await res.json().catch(() => null) }));
  }
  process.exit(0);
})().catch((e) => { console.error('FAILED:' + e.stack); process.exit(1); });
`;

/** The tenant file (run in the services image): Ada and Bea are members, each with a connector of their own. One commit, so the history holds it. */
export const TENANT_SCRIPT = `
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { layoutFor } from "/opt/vera/src/install/install.mjs";
import { createRequire } from "node:module";
const { parseDocument } = createRequire("/opt/vera/package.json")("yaml");
const L = layoutFor(process.env.VERA_ROOT, "vera");
const file = join(L.tenantDir, "tenant.yaml");
const doc = parseDocument(readFileSync(file, "utf8"));
const tenant = doc.toJS();
const people = JSON.parse(process.env.SEED);
if (!tenant.roles) doc.set("roles", []);
// Bea's own role carries her marker: it must come out of the erasure as it went in.
doc.addIn(["roles"], doc.createNode({ name: "proof-staff", members: [people[0].email], capabilities: {} }));
doc.addIn(["roles"], doc.createNode({ name: "zzbea-roster-item", members: [people[1].email], capabilities: {} }));
for (const p of people) {
  const mark = (p.name === "ada" ? "zzada-" : "zzbea-") + "connectors-item";
  doc.addIn(["servers"], doc.createNode({ name: "proof-" + p.name, owner: p.email, description: mark, transport: { kind: "http", url: "https://example.com/mcp" } }));
}
writeFileSync(file, String(doc));
const git = (...args) => execFileSync("git", ["-c", "user.email=proof@example.test", "-c", "user.name=proof", "-c", "safe.directory=*", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
git("add", "-A");
git("commit", "-q", "-m", "proof: Ada and Bea");
console.log("SEEDED:" + JSON.stringify({ connectors: { gone: true, bea: true }, roster: { bea: true }, records: { unfilled: "no Settings change was made in Ada's or Bea's name" }, "config-history": { bea: true } }));
`;
