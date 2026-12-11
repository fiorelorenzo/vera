#!/usr/bin/env node
// The skills service (LOR-497): one process per tenant that
//   - owns the skills repo working copy (commits, pushes, pulls),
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
import { loadTenant } from "@assistant/core/tenant.mjs";
import { modelGatewayFor } from "@assistant/core/provider-gateway.mjs";
import { createSkillsAuth } from "@assistant/core/github-settings.mjs";
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { clientsDir, tenantDirFor } from "@assistant/core/install.mjs";
import { skillsDirFor } from "@assistant/core/skills-dir.mjs";
import { createMongo } from "./mongo.mjs";
import { createService } from "./service.mjs";
import { serveMcp } from "./mcp-http.mjs";
import { createTeamRoutes } from "./team-http.mjs";
import { createLibraryRoutes } from "./library-http.mjs";
import { collectUsage } from "./usage.mjs";
import { createMigrationRoutes } from "./migration-http.mjs";
import { createOperatorRoutes } from "./operator-http.mjs";
import { createPeople } from "./people.mjs";
import { buildCatalog } from "./catalog.mjs";
import { PRODUCT_REPO_ROOT } from "@assistant/core/skill-trees.mjs";
import { createAuthorizer } from "@assistant/core/identity-service.mjs";
import { IDENTITY_HEADER } from "@assistant/core/identity.mjs";

const argv = process.argv.slice(2);
const tenantId = argv[argv.indexOf("--tenant") + 1] ?? process.env.ASSISTANT_TENANT;
if (!tenantId || tenantId.startsWith("--")) {
  console.error("usage: server.mjs --tenant <id>");
  process.exit(2);
}

const tenant = loadTenant(tenantDirFor(tenantId));
if (!tenant.features.skills || !tenant.skills) {
  console.error(`tenant ${tenantId} does not enable the skills feature`);
  process.exit(2);
}

const stateDir = process.env.ASSISTANT_STATE_DIR ?? join(homedir(), ".local", "state", "assistant", tenantId);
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

// The learner's model is the `skills` service's (`models.services.skills`), reached wherever that model sits (a key, a plan with the accounts
// given to this service): no model set, no learner.
const gateway = modelGatewayFor(tenant);
const complete = tenant.models.services.skills ? (args) => gateway.complete({ ...args, service: "skills" }) : null;

// The push goes through the installation's GitHub App: Settings alone holds the app's key and makes a token narrowed to the skills repository (LOR-915), for this service's own bearer: it holds no key that signs a person. A remote the operator pointed
// elsewhere, or a tenant with no Settings service, keeps the box's own git credentials.
const auth = !process.env.ASSISTANT_SKILLS_REMOTE && tenant.skills.repo && tenant.features.settings ? createSkillsAuth({ tenant, key: () => token }) : null;

const mongo = createMongo();
// LOR-707: the team skills' API, and (LOR-920) the identity every chat tool acts as. The tenant file is read again for every request, so a
// role changed in Settings takes effect on the next call; the last good copy stands when the file is mid-edit.
let lastTenant = tenant;
const currentTenant = () => {
  try {
    lastTenant = loadTenant(tenantDirFor(tenantId));
  } catch {
    /* mid-edit: keep the last one that loaded */
  }
  return lastTenant;
};
const authorizeIdentity = createAuthorizer({ tenant: currentTenant, tenantId, aud: "skills" });
// Every change has an author, so a call with no identity is refused even on a one-user installation.
const named = (headers, capability) => {
  if (headers[IDENTITY_HEADER] === undefined) return { ok: false, status: 401, reason: "the request names nobody" };
  const checked = authorizeIdentity(headers, capability);
  if (checked.ok && !checked.caller.email) return { ok: false, status: 401, reason: "the identity has no email" };
  return checked;
};

const service = createService({
  tenant,
  dir,
  // `ASSISTANT_SKILLS_REMOTE` points the service at another remote (a local bare repo in a
  // proof run); unset, it is the tenant's GitHub repo, pushed with the GitHub App's token when Settings is set up (else the box's own git credentials).
  remote: process.env.ASSISTANT_SKILLS_REMOTE ?? `https://github.com/${tenant.skills.repo}.git`,
  auth,
  // The voice -> agent map `assistant sync` writes. On the devbox that is this state directory; on a compose install the sync runs on the
  // administrator's side, so compose mounts that file here and names it.
  agentsFile: process.env.ASSISTANT_AGENTS_FILE ?? join(stateDir, "agents.json"),
  learnerStatePath: join(stateDir, "skills", "learner.json"),
  learnerLogPath: join(stateDir, "skills", "learner.log.jsonl"),
  sourcesStatePath: join(stateDir, "skills", "sources.json"),
  // A fetched repository is read from the state directory, on the box's real disk, not from /tmp (a memory filesystem on some boxes).
  sourcesTmpDir: join(stateDir, "skills", "fetch"),
  migrationStatePath: join(stateDir, "skills", "migration.json"),
  tenantDir: tenantDirFor(tenantId),
  mongo,
  complete,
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
// LOR-919: each person's own library, for the person the identity names.
const libraryRoutes = createLibraryRoutes({ store: service.store, authorize: named, migration: service.migration, usage: ({ key, days }) => collectUsage({ mongo, days, userKey: key }), log, repoRoot: PRODUCT_REPO_ROOT });
// LOR-920: the operator's command that forgets the head's database copies of personal skills (no person's identity: the bearer alone).
const migrationRoutes = createMigrationRoutes({ migration: service.migration, log });
// LOR-925: the operator's import of a corpus into a person's library (the bearer alone, the person named by email), through the same library a person writes through.
const operatorRoutes = createOperatorRoutes({ store: service.store, resolvePerson: createPeople({ tenant: currentTenant, mongo }), log });

const server = serveMcp({
  port: tenant.skills.port,
  token,
  serverName: "skills",
  tools: service.tools.definitions,
  call: service.tools.call,
  status: () => service.status(),
  http: async (req, res) => (await libraryRoutes(req, res)) || (await migrationRoutes(req, res)) || (await operatorRoutes(req, res)) || teamRoutes(req, res),
  onListening: (addr) => log({ level: "info", msg: "skills MCP server listening", host: addr.address, port: addr.port, dir }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    service.stop();
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
