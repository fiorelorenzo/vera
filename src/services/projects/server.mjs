#!/usr/bin/env node
// Projects: the pages of each project, one local git repository per project, with version-checked writes and undo (docs/develop/servers/projects.md).
// A streamable-HTTP MCP server on 127.0.0.1 and, under `/v1/`, the HTTP API the head's project page speaks.
// Usage: node server.mjs [--port 8335]
//
// Loopback only, bearer from a 0600 file outside the repo (`PROJECTS_TOKEN_FILE`, else the file the tenant's `PROJECTS_API_KEY`
// credential names; created on first start, never printed). State: `VERA_STATE_DIR` (default `~/.local/state/vera/projects`). Every
// call must carry the head's signed identity (audience `projects`): `../../tenant/service-access.mjs`.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createJobLedger } from "../../providers/job-ledger.mjs";
import { createPersonJobs } from "../../providers/person-jobs.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { fileSettings } from "../../tenant/settings-reader.mjs";
import { installationFrame } from "./frame.mjs";
import { serverTokenFile, tenantDir } from "../../tenant/tenant-dir.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { ownVoiceOfAgent } from "../../tenant/own-voice.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createMongo, personOf } from "../skills/mongo.mjs";
import { createHttp } from "./http.mjs";
import { createPass, PASS_DEFAULTS } from "./pass.mjs";
import { createProjects } from "./projects.mjs";
import { createProposals } from "./proposals.mjs";
import { createRecords } from "./records.mjs";
import { createRemoved } from "./removed.mjs";
import { createStore, ProjectError } from "./store.mjs";
import { TEMPORARY_READS, createTools } from "./tools.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { eraseProjectsPerson, projectsRemaining } from "./erase.mjs";
import { projectsExporters } from "./export.mjs";
import { erasedSet } from "../../erasure/erased.mjs";
import { readDerivationKey } from "../../secrets/identity-service.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.PROJECTS_PORT ?? 8335 : argv[portArg + 1]);
const tokenFile = serverTokenFile("PROJECTS_API_KEY", "PROJECTS_TOKEN_FILE");
const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", "projects");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

mkdirSync(join(stateDir, "repos"), { recursive: true, mode: 0o700 });
const access = serviceAccess({ aud: "projects" });
const mongo = createMongo({ tenantId: loadTenant(tenantDir()).id });
const records = createRecords({ mongo });
const store = createStore({ root: join(stateDir, "repos") });
/** The tenant file as it is now, the last good copy while it is being edited: its language picks the built-in frame. */
const tenant = fileSettings(tenantDir).current;
const frame = () => installationFrame({ dir: join(tenantDir(), "projects", "frame"), language: tenant()?.locale?.default, log });
const proposals = createProposals({ root: join(stateDir, "proposals") });
const removed = createRemoved({ stateDir, records, log });
const projects = createProjects({ store, records, frame, proposals, removed, memory: () => tenant()?.features.memory !== false });
// A write a restart cut off leaves a lock, or changes staged for the next commit: put every repository back before serving.
await store.recover();
// A project deleted while this service was off, or before it removed anything, still has its folder (`removed.mjs`). Not waited for: a database
// that does not answer changes nothing and must not keep the service from serving.
const sweep = () =>
  removed
    .sweep([...store.ids(), ...proposals.ids()])
    .then((done) => (done.moved || done.restored || done.expired) && log({ level: "info", msg: "looked for deleted projects", ...done }))
    .catch((error) => log({ level: "warn", msg: "deleted projects were not looked for", error: String(error.message).slice(0, 200) }));
sweep();
setInterval(sweep, 24 * 3600_000).unref();

// Quiet project chats are read by the learner's job (`skills`), on the model and account of the person whose chat it is
// (`providers/person-jobs.mjs`): the same kind of job, and nothing more to set up. The chat's voice is the one `agents.json` gives its agent.
const agentsFile = process.env.VERA_AGENTS_FILE ?? join(homedir(), ".local", "state", "vera", tenant()?.id ?? "vera", "agents.json");
function voiceOf(agentId) {
  const own = ownVoiceOfAgent(agentId);
  if (own) return own;
  try {
    return Object.entries(JSON.parse(readFileSync(agentsFile, "utf8"))).find(([, id]) => id === agentId)?.[0];
  } catch {
    return undefined;
  }
}
// Nothing is proposed from, or for, a person who was erased (`../../erasure/erased.mjs`).
const erased = erasedSet({ file: join(stateDir, "erased-accounts.json"), key: () => readDerivationKey(tenant()?.id) });
let pass = null;
if (tenant()?.models?.services?.skills?.model) {
  const jobs = createPersonJobs({ tenant, aud: "projects", bearer: () => token, ledger: createJobLedger({ token: () => token, log }) });
  const modelFor = async ({ userId, chat }) =>
    jobs.open({ job: "skills", person: await personOf(mongo, userId), voice: voiceOf(chat.agent_id), chat: chat.modelOverride, projectId: String(chat.chatProjectId), background: true });
  pass = createPass({ mongo, records, store, proposals, modelFor, statePath: join(stateDir, "pass.json"), log, gone: (userId) => erased.has(userId) });
  setInterval(() => pass.tick().catch((error) => log({ level: "error", msg: "project pass failed", error: String(error.message) })), PASS_DEFAULTS.tickSeconds * 1000).unref();
} else {
  log({ level: "warn", msg: "no learner model is set (models.services.skills.model): quiet project chats are not read and no page updates are proposed" });
}
// The Settings service holds the GitHub App: it says which of the project's linked repositories can be read now, and their last
// commit, to this service's bearer and the call's own identity.
async function repositories(headers, project) {
  const current = tenant();
  if (!current?.features.settings) return [];
  const base = (current.settings.url ?? `http://127.0.0.1:${current.settings.port}`).replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/repositories?project=${project}`, { headers: { authorization: `Bearer ${token}`, "x-vera-identity": headers["x-vera-identity"] }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!res?.ok) throw new ProjectError("invalid", "the project's repositories could not be read just now");
  return (await res.json()).repositories;
}
const tools = createTools({ projects, authorize: access.authorize, repositories });
const chatsOf = async (userId) => (await (await mongo.db()).collection("conversations").find({ user: userId }, { projection: { conversationId: 1 } }).toArray()).map((chat) => chat.conversationId);
const erasureDeps = { records, store, proposals, removed, pass, chatsOf };
const erase = createErasureRoute({ tenant, log, erased, erase: (person) => eraseProjectsPerson(erasureDeps, person), remaining: (person) => projectsRemaining(erasureDeps, person), exporters: projectsExporters({ records, store }) });

const server = serveMcp({
  port: PORT,
  token,
  serverName: "projects",
  probes: ["list_projects"],
  tools: tools.definitions,
  call: tools.call,
  temporaryReads: TEMPORARY_READS,
  erase,
  http: createHttp({ projects, authorize: access.authorize, fileBytes: store.limits.fileBytes, log }),
  status: () => ({ repositories: readdirSync(join(stateDir, "repos")).length, waiting: pass?.waiting() ?? [] }),
  onListening: (addr) => log({ level: "info", msg: "projects server listening", host: addr.address, port: addr.port }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    records.close().catch(() => {});
    setTimeout(() => process.exit(0), 200).unref();
  });
}
