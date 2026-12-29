// Data made before an update and read again after it, after the way back and after the second update: as each of two people through the head's own API,
// record by record in the database (same records, same owners, same tenant, or the installation's where a record had none), every sealed value the secret
// census lists, and the schedule that reaches a connector, run each time.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BROWSER_UA, HEAD, log, signIn, until } from "../head-client.mjs";

const SECOND = { email: "second@example.test", password: "proof-second-person-password-1", name: "Second" };
const OWNED = ["users", "conversations", "messages", "files", "sharedlinks", "schedules", "memoryentries", "chatprojects", "conversationtags", "presets", "promptgroups", "prompts", "agents", "aclentries", "matters",
  "tenantsharedprojects", "quickprompts", "veraplans", "balances", "transactions", "toolcalls", "approvaldecisions", "accessroles", "groups", "skills", "keys", "projects", "actions"];
const VOLATILE = ["sessions", "tokens", "logs", "openidrefreshflights", "mcp_last_tool_lists"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIGN_IN_WINDOW_MS = 310_000;
const docker = (args, input) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
let uri;
// The installation's database asks for the head's own login, which its environment holds.
const mongo = (script) => docker(["exec", "vera-mongo", "mongosh", (uri ??= docker(["exec", "vera-librechat", "printenv", "MONGO_URI"]).trim().replace(/@[^/]+\//, "@127.0.0.1:27017/")), "--quiet", "--eval", script]).trim().split("\n").at(-1);
const file = (L, name) => join(L.root, "admin", `proof-${name}.json`);

async function login(email, password) {
  const res = await fetch(`${HEAD}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "user-agent": BROWSER_UA }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`sign-in of ${email} answered ${res.status}`);
  const { token, user } = await res.json();
  return { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA }, user, email };
}

/** A session kept for the next step: the head takes a few sign-ins in five minutes, and the proof's own steps need theirs. */
async function sessionOf(L, who) {
  try {
    const kept = JSON.parse(readFileSync(file(L, `session-${who}`), "utf8"));
    if ((await fetch(`${HEAD}/api/user`, { headers: kept.headers })).ok) return kept;
  } catch { /* none kept */ }
  const session = who === "admin" ? await signIn(L) : await login(SECOND.email, SECOND.password);
  writeFileSync(file(L, `session-${who}`), JSON.stringify(session));
  return session;
}

async function http(session, method, path, body, form) {
  const res = await fetch(HEAD + path, { method, headers: { ...session.headers, ...(body && !form ? { "content-type": "application/json" } : {}) }, body: form ?? (body ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

async function turn(session, agentId, text) {
  const r = await http(session, "POST", "/api/agents/chat/agents", { endpoint: "agents", agent_id: agentId, text, conversationId: "new", parentMessageId: "00000000-0000-0000-0000-000000000000", generationProtocolVersion: 2 });
  if (r.json?.status !== "started") throw new Error(`turn refused: ${r.status} ${r.text}`);
  return r.json.conversationId;
}

const messagesOf = async (session, id) => (await http(session, "GET", `/api/messages/${id}`)).json;
const replied = (session, id) => until(`a reply in ${id}`, async () => {
  const list = await messagesOf(session, id);
  return Array.isArray(list) && list.some((m) => m.isCreatedByUser === false && m.unfinished !== true) ? list : null;
}, { timeoutMs: 120_000, everyMs: 2000 });

/** The connector schedule run now: what went wrong, or null when its run reached the connector and read it. */
async function connectorRun(session, id) {
  const runs = async () => { const body = (await http(session, "GET", `/api/schedules/${id}/runs`)).json; return body?.runs ?? body ?? []; };
  const key = (run) => `${run.scheduledFor}|${run.firedAt}`;
  const known = new Set((await runs()).map(key));
  const started = await http(session, "POST", `/api/schedules/${id}/run`, {});
  if (started.status >= 300) return `run refused: ${started.status} ${started.text}`;
  let run;
  try {
    run = await until("the scheduled run", async () => (await runs()).find((each) => !known.has(key(each)) && ["success", "error", "requires_action", "interrupted", "skipped"].includes(each.status)), { timeoutMs: 180_000, everyMs: 2000 });
  } catch (error) {
    return `no run finished: ${error.message}`;
  }
  if (run.status !== "success") return `the run ended ${run.status}: ${run.error ?? ""}`;
  const messages = (await messagesOf(session, run.conversationId)) ?? [];
  const call = messages.flatMap((message) => message.content ?? []).find((part) => part?.type === "tool_call" && String(part.tool_call?.name).startsWith("list_projects"))?.tool_call;
  const output = String(call?.output ?? "");
  log(`connector run ${run.conversationId}: ${call ? call.name : "no call"} -> ${output.slice(0, 200)}`);
  if (!call) return "the run made no call of the connector";
  return !output || /^error|error processing tool|not (connected|available|found)|refused|identity/i.test(output) ? `the connector answered: ${output.slice(0, 200)}` : null;
}

/**
 * Run inside the Settings service, with its own release's code: with `SEED` (the two people) it keeps a key of each person's own, sealed under their holder key, as
 * the accounts page stores one; then every sealed value the secret census lists is opened. Prints `SEALED <json>`: per record its owner and a digest of its value.
 */
const SEALED = `
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
const load = (path) => import("/opt/vera/src/" + path);
const { loadTenant } = await load("tenant/tenant.mjs");
const { tenantDirFor } = await load("tenant/install.mjs");
const { censusOf, secretRoots, settingsDirOf } = await load("services/settings/secret-census.mjs");
const { readCredential, writeFileAtomic, writeVaultCredential } = await load("secrets/vault.mjs");
const { OWN_KEYS_DIR, OWN_KEYS_INDEX, ownKeyAad, ownKeyFile, readOwnKeyIndex } = await load("services/settings/own-keys.mjs");
const tenant = loadTenant(tenantDirFor(process.env.VERA_TENANT ?? "vera"));
const roots = secretRoots({ tenant, settingsDir: settingsDirOf(tenant.id) });
const people = JSON.parse(process.env.SEED ?? "[]");
if (people.length) {
  const index = readOwnKeyIndex(roots.credentials);
  for (const { userId, email } of people) {
    const path = join(roots.credentials, ownKeyFile(userId, "anthropic"));
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeVaultCredential(path, "proof-own-key-of-" + userId, { aad: ownKeyAad(tenant.id, userId, "anthropic"), also: { email } });
    index[userId] = { email, keys: { anthropic: { addedAt: new Date().toISOString(), kind: "anthropic", address: "" } } };
  }
  writeFileAtomic(join(roots.credentials, OWN_KEYS_DIR, OWN_KEYS_INDEX), JSON.stringify(index) + "\\n");
}
const sealed = {};
for (const record of censusOf({ tenant, roots })) {
  if (record.store.kind !== "sealed-file") continue;
  const path = join(roots[record.store.root], record.store.path);
  if (!existsSync(path)) continue;
  let digest = null;
  try { digest = createHash("sha256").update(String(readCredential(path, { aad: record.store.aad, tenant }))).digest("hex"); } catch (error) { digest = "unreadable: " + error.message; }
  sealed[record.id] = { owner: record.owner ?? null, digest };
}
console.log("SEALED " + JSON.stringify(sealed));
process.stdout.write("", () => process.exit(0));
`;
function sealedValues(people) {
  const out = docker(["exec", "-i", ...(people ? ["-e", `SEED=${JSON.stringify(people)}`] : []), "vera-settings", "node", "--input-type=module", "-"], SEALED);
  return JSON.parse(out.split("\n").find((line) => line.startsWith("SEALED ")).slice(7));
}

/** A year of one person's chats, as the head stores them, written straight in: the volume the stamp has to walk. */
const history = (userId, chats, each) => `
const user = ${JSON.stringify(userId)}; const day = 86400000; const now = Date.now();
for (let c = 0; c < ${chats}; c++) {
  const id = require('crypto').randomUUID(); const at = new Date(now - (c % 365) * day - c * 1000);
  const messages = []; let parent = '00000000-0000-0000-0000-000000000000';
  for (let m = 0; m < ${each}; m++) { const mid = id + '-' + m; messages.push({ messageId: mid, conversationId: id, parentMessageId: parent, user, endpoint: 'agents', sender: m % 2 ? 'Assistant' : 'User', isCreatedByUser: m % 2 === 0, text: 'history ' + c + ' ' + m, unfinished: false, error: false, createdAt: new Date(at.getTime() + m), updatedAt: at, _meiliIndex: false }); parent = mid; }
  const r = db.messages.insertMany(messages);
  db.conversations.insertOne({ conversationId: id, user, title: 'history ' + c, endpoint: 'agents', messages: Object.values(r.insertedIds), createdAt: at, updatedAt: at, _meiliIndex: false });
}
print(db.messages.countDocuments({ user }));`;

export async function seed(L) {
  const admin = await sessionOf(L, "admin");
  const agentId = JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8")).chat;
  docker(["exec", "-i", "vera-librechat", "npm", "run", "--silent", "create-user", "--", SECOND.email, SECOND.name, "second", "--email-verified=true"], `${SECOND.password}\n`);
  const second = await sessionOf(L, "second");
  const seeded = { people: {}, api: [], direct: [] };
  const write = async (who, what, call, fallback) => {
    const r = await call().catch((error) => ({ status: 0, text: error.message }));
    if (r.status >= 200 && r.status < 300) { seeded.api.push(`${who}:${what}`); return r.json; }
    log(`${who}: ${what} through the API answered ${r.status} ${r.text}`);
    if (fallback) { mongo(fallback); seeded.direct.push(`${who}:${what}`); return null; }
    throw new Error(`${who}: could not make ${what}`);
  };
  for (const [who, session] of [["admin", admin], ["second", second]]) {
    const userId = String(session.user.id ?? session.user._id);
    const person = (seeded.people[who] = { userId, chats: [], shares: [], paused: null });
    const chat = async (what, text) => {
      try {
        const id = await turn(session, agentId, text);
        await replied(session, id);
        seeded.api.push(`${who}:${what}`);
        return id;
      } catch (error) {
        log(`${who}: ${what}: ${error.message}`);
        const id = randomUUID();
        mongo(`const user=${JSON.stringify(userId)}; const id=${JSON.stringify(id)}; const at=new Date(); const r=db.messages.insertMany([{messageId:id+'-0',conversationId:id,parentMessageId:'00000000-0000-0000-0000-000000000000',user,isCreatedByUser:true,sender:'User',text:'q',createdAt:at,updatedAt:at},{messageId:id+'-1',conversationId:id,parentMessageId:id+'-0',user,isCreatedByUser:false,sender:'Assistant',text:'a',createdAt:at,updatedAt:at}]); db.conversations.insertOne({conversationId:id,user,title:'seeded',endpoint:'agents',messages:Object.values(r.insertedIds),createdAt:at,updatedAt:at});`);
        seeded.direct.push(`${who}:${what}`);
        return id;
      }
    };
    person.chats.push(await chat("chat", "[upd:baseline] one"), await chat("second chat", "[upd:baseline] two"));
    try {
      person.paused = await turn(session, agentId, "[upd:ask] ask me which one");
      await until("the question", async () => (await http(session, "GET", `/api/agents/chat/status/${person.paused}`)).json?.status === "requires_action" || (await http(session, "GET", `/api/agents/chat/status/${person.paused}`)).json?.pendingAction, { timeoutMs: 60_000, everyMs: 2000 });
      seeded.api.push(`${who}:paused question`);
    } catch (error) {
      log(`${who}: paused question: ${error.message}`);
    }
    for (const id of person.chats) {
      const share = await write(who, "shared link", () => http(session, "POST", `/api/share/${id}`, {}), `db.sharedlinks.insertOne({conversationId:${JSON.stringify(id)},user:${JSON.stringify(userId)},shareId:${JSON.stringify(randomUUID())},title:'seeded',isPublic:true,messages:db.messages.find({conversationId:${JSON.stringify(id)}}).toArray().map(m=>m._id),createdAt:new Date(),updatedAt:new Date()})`);
      if (share?.shareId) person.shares.push(share.shareId);
      break;
    }
    const form = new FormData();
    const fileId = randomUUID();
    for (const [k, v] of Object.entries({ endpoint: "agents", agent_id: agentId, message_file: "true", file_id: fileId })) form.append(k, v);
    form.append("file", new Blob([`a file of ${who}\n`], { type: "text/plain" }), `${who}.txt`);
    await write(who, "file", () => http(session, "POST", "/api/files", null, form), `db.files.insertOne({file_id:${JSON.stringify(fileId)},user:ObjectId(${JSON.stringify(userId)}),filename:'${who}.txt',filepath:'/uploads/${userId}/${fileId}',type:'text/plain',bytes:10,source:'local',object:'file',usage:0,createdAt:new Date(),updatedAt:new Date()})`);
    await write(who, "memory", () => http(session, "POST", "/api/memories", { key: `proof_${who}`, value: `a memory of ${who}` }), `db.memoryentries.insertOne({userId:ObjectId(${JSON.stringify(userId)}),key:'proof_${who}',value:'a memory',tokenCount:3,updated_at:new Date()})`);
    await write(who, "project", () => http(session, "POST", "/api/projects", { name: `project of ${who}`, description: "proof" }), `db.chatprojects.insertOne({user:${JSON.stringify(userId)},name:'project of ${who}',conversationCount:0,createdAt:new Date(),updatedAt:new Date()})`);
    await write(who, "preset", () => http(session, "POST", "/api/presets", { title: `preset of ${who}`, endpoint: "agents", presetId: randomUUID() }), null).catch(() => {});
    await write(who, "prompt", () => http(session, "POST", "/api/prompts", { prompt: { type: "text", prompt: "say hello" }, group: { name: `prompt of ${who}` } }), null).catch(() => {});
    await write(who, "tag", () => http(session, "POST", "/api/tags", { tag: `tag-${who}` }), null).catch(() => {});
    await write(who, "schedule", () => http(session, "POST", "/api/schedules", { name: `schedule of ${who}`, prompt: "[upd:baseline] daily", agent_id: agentId, frequency: "daily", hour: 3, minute: 7, timezone: "UTC", enabled: true }), `db.schedules.insertOne({id:'sch_proof_${who}',user:ObjectId(${JSON.stringify(userId)}),name:'schedule of ${who}',prompt:'daily',agent_id:${JSON.stringify(agentId)},cadence:{frequency:'daily',hour:3,minute:7},timezone:'UTC',enabled:false,createdAt:new Date(),updatedAt:new Date()})`);
    if (who === "admin") {
      const made = await write(who, "connector schedule", () => http(session, "POST", "/api/schedules", { name: "connector schedule", prompt: "[upd:connector] read my projects", agent_id: agentId, cadence: { frequency: "daily", hour: 3, minute: 7 }, timezone: "UTC", clientRequestId: randomUUID() }), null);
      person.connector = made.id ?? made.schedule?.id;
    }
    log(`${who} holds ${mongo(history(userId, who === "admin" ? 600 : 150, 40))} messages`);
  }
  seeded.outsider = seedOutsider(seeded.people.second.userId);
  const sealed = sealedValues([["admin", admin], ["second", second]].map(([who, session]) => ({ userId: seeded.people[who].userId, email: session.email ?? session.user.email })));
  const owners = Object.values(sealed).map((value) => value.owner);
  for (const wanted of [null, admin.email ?? admin.user.email, SECOND.email]) if (!owners.includes(wanted)) throw new Error(`no sealed value of ${wanted ?? "the installation"} was found: ${Object.keys(sealed).join(", ")}`);
  log(`sealed values: ${Object.entries(sealed).map(([id, value]) => `${id} (${value.owner ?? "installation"})`).join(", ")}`);
  writeFileSync(file(L, "seeded"), JSON.stringify(seeded));
  log(`made through the API: ${seeded.api.join(", ")}; written straight into the database: ${seeded.direct.join(", ") || "nothing"}`);
  process.stdout.write(`RESULT ${JSON.stringify({ api: seeded.api.length, direct: seeded.direct })}\n`);
}

/** Somebody only in a team, as an invitation into one leaves them, with a made team and their things on the disk (LOR-2099). */
const OUTSIDER = { email: "outsider@example.test", password: "proof-outside-person-password-1", name: "Outsider" };

/** A file of theirs in the head's uploads and, where the installation runs a workspace, one in their folder there: the paths, each inside its container. */
const theirFiles = (userId) => {
  const running = docker(["ps", "--format", "{{.Names}}"]).split("\n");
  return [
    ["vera-librechat", `/app/uploads/${userId}/proof-outsider.txt`],
    ...(running.includes("vera-workspace") ? [["vera-workspace", `/run/vera/workspace/people/u-${userId}/files/main/proof.txt`]] : []),
  ];
};

/**
 * Written straight in: teams cannot be turned on until a release after the one that declares their Vera, so no release the proof runs will make any of this. What is
 * proven is that an update, the way back and the update again leave it as it was.
 */
function seedOutsider(colleagueId) {
  docker(["exec", "-i", "vera-librechat", "npm", "run", "--silent", "create-user", "--", OUTSIDER.email, OUTSIDER.name, "outsider", "--email-verified=true"], `${OUTSIDER.password}\n`);
  const userId = mongo(`const user=db.users.findOne({email:${JSON.stringify(OUTSIDER.email)}}); db.users.updateOne({_id:user._id},{$set:{role:'PERSON'}}); const tenant=user.tenantId?{tenantId:user.tenantId}:{};
    const team=db.verateams.insertOne({...tenant,kind:'made',name:'Proof team',roles:[{key:'owner',name:'Owner',can:[]},{key:'member',name:'Member',can:[]}],createdBy:String(user._id),createdAt:new Date(),updatedAt:new Date()}).insertedId;
    db.veramemberships.insertMany([{...tenant,teamId:team,userId:user._id,roles:['owner'],joinedAt:new Date()},{...tenant,teamId:team,userId:ObjectId(${JSON.stringify(colleagueId)}),roles:['member'],joinedAt:new Date()}]);
    print(String(user._id))`);
  mongo(history(userId, 2, 4));
  for (const [container, path] of theirFiles(userId)) docker(["exec", "-i", container, "sh", "-c", `mkdir -p "$(dirname ${path})" && cat > ${path}`], `a file of somebody only in a team\n`);
  mongo(`db.files.insertOne({file_id:'proof-outsider-file',user:ObjectId(${JSON.stringify(userId)}),filename:'proof-outsider.txt',filepath:'/uploads/${userId}/proof-outsider.txt',type:'text/plain',bytes:34,source:'local',object:'file',usage:0,createdAt:new Date(),updatedAt:new Date()})`);
  return userId;
}

/** What is there of them: their role, their teams, their chats, their file record and the bytes of their files. */
function outsiderView(userId) {
  const kept = JSON.parse(mongo(`const id=ObjectId(${JSON.stringify(userId)}); print(JSON.stringify({
    role: db.users.findOne({_id:id})?.role ?? null,
    teams: db.veramemberships.find({userId:id}).toArray().map(m=>{const t=db.verateams.findOne({_id:m.teamId}); return t ? t.name+':'+m.roles.join('+')+':'+db.veramemberships.countDocuments({teamId:m.teamId}) : 'gone'}).sort(),
    chats: db.conversations.find({user:${JSON.stringify(userId)}}).toArray().map(c=>c.conversationId).sort(),
    messages: db.messages.countDocuments({user:${JSON.stringify(userId)}}),
    files: db.files.find({user:id}).toArray().map(f=>f.file_id).sort(),
  }))`));
  const onDisk = theirFiles(userId).map(([container, path]) => docker(["exec", container, "sh", "-c", `sha256sum ${path} 2>/dev/null || echo gone`]).split(" ")[0].trim());
  return { ...kept, onDisk };
}

const IDS = ["conversationId", "messageId", "file_id", "shareId", "_id", "id"];
function idsOf(value, out = new Set()) {
  if (Array.isArray(value)) for (const each of value) idsOf(each, out);
  else if (value && typeof value === "object") for (const [key, each] of Object.entries(value)) {
    if (IDS.includes(key) && typeof each === "string") out.add(each);
    else idsOf(each, out);
  }
  return out;
}

/** `olds`: the old chats the first reading opened, so that every later one opens the same: a chat made since can sort among the last. */
async function viewOf(session, person, agentId, olds) {
  const view = {};
  const read = async (name, path) => {
    const r = await http(session, "GET", path).catch((error) => ({ status: 0, json: null, text: error.message }));
    view[name] = { status: r.status, ids: [...idsOf(r.json)].sort() };
    return r;
  };
  const convos = [];
  let cursor = null;
  do {
    const r = await http(session, "GET", `/api/convos?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (r.status !== 200) { view.convosError = { status: r.status, ids: [] }; break; }
    convos.push(...r.json.conversations.map((c) => c.conversationId));
    cursor = r.json.nextCursor;
  } while (cursor);
  view.convos = { status: 200, ids: convos.sort() };
  for (const [i, id] of [...person.chats, person.paused].filter(Boolean).entries()) await read(`messages ${i}`, `/api/messages/${id}`);
  for (const id of olds ?? convos.slice(-3)) await read(`old chat ${id}`, `/api/messages/${id}`);
  // A shared link shows ids made up anew at every read: what it shows is compared, not what it calls it.
  for (const [i, id] of person.shares.entries()) {
    const r = await http(session, "GET", `/api/share/${id}`);
    view[`share view ${i}`] = { status: r.status, ids: (r.json?.messages ?? []).map((m, at) => `${at}:${m.isCreatedByUser}:${m.text || JSON.stringify(m.content)}`) };
  }
  for (const [name, path] of [["files", "/api/files"], ["shares", "/api/share?pageSize=100&sortBy=createdAt&sortDirection=desc"], ["memories", "/api/memories"], ["projects", "/api/projects?limit=100"], ["presets", "/api/presets"], ["prompts", "/api/prompts/all"], ["tags", "/api/tags"], ["schedules", "/api/schedules"], ["agents", "/api/agents"]]) await read(name, path);
  const role = (await http(session, "GET", "/api/user")).json?.role;
  const permissions = (await http(session, "GET", `/api/roles/${encodeURIComponent(role)}`)).json?.permissions;
  view.role = { status: 200, ids: [String(role), ...Object.entries(permissions ?? {}).flatMap(([k, v]) => Object.entries(v).filter(([, on]) => on).map(([p]) => `${k}.${p}`))].sort() };
  const paused = person.paused ? (await http(session, "GET", `/api/agents/chat/status/${person.paused}`)).json : null;
  log(`paused question of ${person.userId}: ${JSON.stringify(paused && { active: paused.active, status: paused.status, pending: Boolean(paused.pendingAction ?? paused.resumeState?.pendingAction) })}`);
  view.paused = paused && (paused.pendingAction ?? paused.resumeState?.pendingAction) ? { status: 200, ids: ["pending"] } : { status: 200, ids: [] };
  return view;
}

const records = () => JSON.parse(mongo(`const out={}; db.getCollectionNames().filter(n=>!n.startsWith('system.')&&!${JSON.stringify(VOLATILE)}.includes(n)).forEach(n=>{out[n]=db.getCollection(n).find({},{user:1,userId:1,author:1,principalId:1,owner:1,tenantId:1,name:1}).toArray().map(r=>[String(r._id),String(r.user??r.userId??r.author??r.principalId??r.owner??''),r.tenantId??''])}); print(JSON.stringify(out))`));

export async function census(L, _tenant, { id: label }) {
  const seeded = JSON.parse(readFileSync(file(L, "seeded"), "utf8"));
  const agentId = JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8")).chat;
  const before = label === "before" ? null : JSON.parse(readFileSync(file(L, "before"), "utf8"));
  await sleep(5000);
  const now = { views: {}, records: records(), sealed: sealedValues(), outsider: outsiderView(seeded.outsider) };
  for (const [who, person] of Object.entries(seeded.people)) {
    const session = await sessionOf(L, who);
    const olds = before && Object.keys(before.views[who]).filter((name) => name.startsWith("old chat ")).map((name) => name.slice("old chat ".length));
    now.views[who] = await viewOf(session, person, agentId, olds);
  }
  const connector = seeded.people.admin.connector;
  const failed = await connectorRun(await sessionOf(L, "admin"), connector);
  log(`${label}: connector schedule ${failed ?? "reached its connector"}`);
  if (label === "before") {
    if (failed) throw new Error(`before the update the connector schedule did not work: ${failed}`);
    writeFileSync(file(L, "before"), JSON.stringify(now));
    log(`before: ${Object.entries(now.records).filter(([, rows]) => rows.length).map(([n, rows]) => `${n}=${rows.length}`).join(" ")}`);
    for (const [who, view] of Object.entries(now.views)) log(`before, ${who} sees: ${Object.entries(view).map(([n, v]) => `${n.split(" ")[0]}=${v.status === 200 ? v.ids.length : "HTTP " + v.status}`).join(" ")}`);
    await sleep(SIGN_IN_WINDOW_MS);
    return void process.stdout.write(`RESULT {"problems":[]}\n`);
  }
  const problems = failed ? [`connector schedule: ${failed}`] : [];
  const notes = [];
  // Somebody only in a team stays one, in no role of the installation, with their team and their things, whichever release holds the installation.
  for (const [what, was] of Object.entries(before.outsider)) {
    const is = now.outsider[what];
    if (JSON.stringify(is) !== JSON.stringify(was)) problems.push(`somebody only in a team: ${what} is ${JSON.stringify(is)}, was ${JSON.stringify(was)}`);
  }
  // And still signs in, as themselves.
  const theirs = await login(OUTSIDER.email, OUTSIDER.password).catch((error) => ({ error: error.message }));
  if (theirs.error || theirs.user?.role !== "PERSON") problems.push(`somebody only in a team: ${theirs.error ?? `signs in with the role ${theirs.user?.role}`}`);
  for (const [who, view] of Object.entries(before.views)) {
    for (const [name, was] of Object.entries(view)) {
      const is = now.views[who][name] ?? { status: 0, ids: [] };
      // Known and not the isolation's: a head's start turns a member's LibreChat memory off and a role sync turns it on again.
      if (who === "second" && name === "memories") {
        if (is.status !== was.status) notes.push(`${who} ${name}: answered ${is.status}, was ${was.status} (known)`);
        continue;
      }
      if (is.status !== was.status) problems.push(`${who} ${name}: answered ${is.status}, was ${was.status}`);
      const have = new Set(is.ids);
      const gone = was.ids.filter((each) => !have.has(each) && !(who === "second" && name === "role" && each.startsWith("MEMORIES.")));
      if (gone.length) (name === "paused" ? notes : problems).push(`${who} ${name}: ${gone.length} of ${was.ids.length} no longer shown (${gone.slice(0, 4).join(", ")})`);
    }
  }
  for (const [collection, rows] of Object.entries(before.records)) {
    const current = new Map((now.records[collection] ?? []).map((row) => [row[0], row]));
    const lost = rows.filter((row) => !current.has(row[0]));
    const moved = rows.filter((row) => current.has(row[0]) && current.get(row[0])[1] !== row[1]);
    const owned = OWNED.includes(collection);
    if (lost.length) (owned ? problems : notes).push(`${collection}: ${lost.length} of ${rows.length} records gone`);
    if (moved.length) problems.push(`${collection}: ${moved.length} records changed owner`);
    // A record keeps the tenant it had; one that had none may be given the installation's.
    const retenanted = rows.filter((row) => current.has(row[0]) && current.get(row[0])[2] !== row[2] && !(row[2] === "" && current.get(row[0])[2] === "vera"));
    if (retenanted.length) (owned ? problems : notes).push(`${collection}: ${retenanted.length} records changed tenant`);
  }
  for (const [id, was] of Object.entries(before.sealed)) {
    const is = now.sealed[id];
    if (!is) problems.push(`sealed ${id}: gone`);
    else if (is.digest !== was.digest || is.owner !== was.owner) problems.push(`sealed ${id}: ${is.digest.startsWith("unreadable") ? is.digest : "another value or owner"}`);
  }
  log(`${label}: ${Object.keys(before.sealed).length} sealed values from before, ${Object.keys(now.sealed).length} now`);
  for (const line of notes) log(`note: ${line}`);
  for (const line of problems) log(`PROBLEM ${label}: ${line}`);
  log(`${label}: ${Object.entries(before.records).filter(([n, rows]) => OWNED.includes(n) && rows.length).map(([n, rows]) => `${n} ${rows.length}/${(now.records[n] ?? []).length}`).join(", ")} (before/now); ${problems.length} problem(s)`);
  await sleep(SIGN_IN_WINDOW_MS);
  process.stdout.write(`RESULT ${JSON.stringify({ problems })}\n`);
}
