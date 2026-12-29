#!/usr/bin/env node
// The skills service: one process per tenant that
//   - owns the skills repo working copy (local git history: one commit per change, never pushed),
//   - keeps each voice agent's skill allowlist in step with it,
//   - runs the reflection loop that learns from conversations, and
//   - serves the owner's skills tools over streamable-HTTP MCP on loopback.
//
// Usage: node server.mjs --tenant <id>
//
// Loopback only, bearer token from the tenant's `SKILLS_API_KEY` credential file (0600, created
// here on first start when missing, never printed): the same posture as dispatch and websearch,
// for the same reason. `GET /status` answers the repo and learner state to the same token, which
// is what `doctor` reads.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadTenant } from "../../tenant/tenant.mjs";
import { fileSettings } from "../../tenant/settings-reader.mjs";
import { createJobLedger } from "../../providers/job-ledger.mjs";
import { createPersonJobs } from "../../providers/person-jobs.mjs";
import { askingReader } from "../../secrets/asked-reader.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { clientsDir, tenantDirFor } from "../../tenant/install.mjs";
import { skillsDirFor } from "../../tenant/skills-dir.mjs";
import { createMongo, personOf } from "./mongo.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { erasedSet } from "../../erasure/erased.mjs";
import { readDerivationKey } from "../../secrets/identity-service.mjs";
import { createService } from "./service.mjs";
import { skillsExporters, teamSkillsExporters } from "./export.mjs";
import { serveMcp } from "./mcp-http.mjs";
import { TEMPORARY_READS } from "./tools.mjs";
import { createTeamRoutes } from "./team-http.mjs";
import { createLibraryRoutes } from "./library-http.mjs";
import { createMaintenanceRoutes } from "./maintenance-http.mjs";
import { collectUsage } from "./usage.mjs";
import { buildCatalog } from "./catalog.mjs";
import { PRODUCT_REPO_ROOT } from "../../tenant/skill-trees.mjs";
import { createAuthorizer } from "../../secrets/identity-service.mjs";
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";

const argv = process.argv.slice(2);
const tenantId = argv[argv.indexOf("--tenant") + 1] ?? process.env.VERA_TENANT;
if (!tenantId || tenantId.startsWith("--")) {
  console.error("usage: server.mjs --tenant <id>");
  process.exit(2);
}

const tenant = loadTenant(tenantDirFor(tenantId));
if (!tenant.features.skills || !tenant.skills) {
  console.error(`tenant ${tenantId} does not enable the skills feature`);
  process.exit(2);
}

const stateDir = process.env.VERA_STATE_DIR ?? join(homedir(), ".local", "state", "vera", tenantId);
const dir = skillsDirFor(tenant);
const tokenRef = tenant.credentials.SKILLS_API_KEY;
if (!tokenRef) {
  console.error(`tenant ${tenantId} declares no SKILLS_API_KEY credential`);
  process.exit(2);
}
const tokenFile = resolveCredentialPath(clientsDir(), tenant, tokenRef);
if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();

const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const mongo = createMongo({ tenantId: tenant.id });
// The team skills' API, and the identity every chat tool acts as. The tenant file is read again for every request, so a
// role changed in Settings takes effect on the next call; the last good copy stands when the file is mid-edit.
const settings = fileSettings(() => tenantDirFor(tenantId));
const currentTenant = () => settings.current() ?? tenant;
// The learner runs each pass on the `skills` job's model for the person whose conversation or library it is, on their own account
// (`providers/person-jobs.mjs`); nobody waits for it, so it is held while their plan is nearly used up. No learner model listed, no learner.
const jobs = createPersonJobs({ tenant: currentTenant, aud: "skills", bearer: () => token, ledger: createJobLedger({ token: () => token, log }), readCredentialFor: askingReader("skills") });
const modelFor = tenant.models.services.skills?.model
  ? async ({ key, voice, chat }) => jobs.open({ job: "skills", person: await personOf(mongo, key), voice, chat, background: true })
  : null;
const authorizeIdentity = createAuthorizer({ tenant: currentTenant, tenantId, aud: "skills" });
// Every change has an author, so a call with no identity is refused even on a one-user installation.
const named = (headers, capability) => {
  if (headers[IDENTITY_HEADER] === undefined) return { ok: false, status: 401, reason: "the request names nobody" };
  const checked = authorizeIdentity(headers, capability);
  if (checked.ok && !checked.caller.email) return { ok: false, status: 401, reason: "the identity has no email" };
  return checked;
};

// Nothing is learned from, or written for, a person who was erased (`../../erasure/erased.mjs`).
const erased = erasedSet({ file: join(stateDir, "skills", "erased-accounts.json"), key: () => readDerivationKey(tenantId) });
const service = createService({
  gone: (key) => erased.has(key),
  tenant,
  dir,
  // The voice -> agent map `veractl sync` writes: the sync runs on the administrator's side, so compose mounts that file here and names it.
  agentsFile: process.env.VERA_AGENTS_FILE ?? join(stateDir, "agents.json"),
  learnerStatePath: join(stateDir, "skills", "learner.json"),
  learnerLogPath: join(stateDir, "skills", "learner.log.jsonl"),
  sourcesStatePath: join(stateDir, "skills", "sources.json"),
  // A fetched repository is read from the state directory, on the box's real disk, not from /tmp (a memory filesystem on some boxes).
  sourcesTmpDir: join(stateDir, "skills", "fetch"),
  mongo,
  modelFor,
  authorize: named,
  log,
});

await service.start();

const teamRoutes = createTeamRoutes({
  store: service.store,
  authorize: named,
  catalog: () => buildCatalog({ tenant: currentTenant(), store: service.store, mongo, repoRoot: PRODUCT_REPO_ROOT }),
  log,
});
// Each person's own library, for the person the identity names.
const libraryRoutes = createLibraryRoutes({ store: service.store, authorize: named, authorizeAnyone: createAuthorizer({ tenant: currentTenant, tenantId, aud: "skills", outsiders: true }), usage: ({ key, days }) => collectUsage({ mongo, days, userKey: key }), log, repoRoot: PRODUCT_REPO_ROOT });

// What the memory gate's cleanup asks: a person's rules and skills in full, a proposal opened as the cleanup, and the edit a person's answer makes (the gate holds this service's bearer, never an identity).
const maintenanceRoutes = createMaintenanceRoutes({ store: service.store, log });

const erase = createErasureRoute({ tenant: currentTenant, tenantId, log, erased, erase: (person) => service.erasePerson(person), remaining: (person) => service.personRemaining(person), exporters: skillsExporters({ dir }), teamExporters: teamSkillsExporters({ dir }) });

const server = serveMcp({
  erase,
  port: tenant.skills.port,
  token,
  serverName: "skills",
  probes: ["list_skills"],
  tools: service.tools.definitions,
  call: service.tools.call,
  temporaryReads: TEMPORARY_READS,
  status: () => service.status(),
  http: async (req, res) => (await libraryRoutes(req, res)) || (await maintenanceRoutes(req, res)) || teamRoutes(req, res),
  onListening: (addr) => log({ level: "info", msg: "skills MCP server listening", host: addr.address, port: addr.port, dir }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    service.stop();
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
