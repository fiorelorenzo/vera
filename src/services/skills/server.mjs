#!/usr/bin/env node
// The skills service: one process per tenant that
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
import { loadTenant } from "../../tenant/tenant.mjs";
import { modelGatewayFor } from "../../providers/provider-gateway.mjs";
import { createSkillsAuth } from "../../tenant/github-settings.mjs";
import { credentialReader } from "../../secrets/credential-reader.mjs";
import { createSkillsPushAuth } from "./push-auth.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { clientsDir, tenantDirFor } from "../../tenant/install.mjs";
import { skillsDirFor } from "../../tenant/skills-dir.mjs";
import { createMongo } from "./mongo.mjs";
import { createService } from "./service.mjs";
import { serveMcp } from "./mcp-http.mjs";
import { createTeamRoutes } from "./team-http.mjs";
import { createLibraryRoutes } from "./library-http.mjs";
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

// The learner's model is the `skills` service's (`models.services.skills`), reached wherever that model sits (a key, a plan with the accounts
// given to this service): no model set, no learner.
const gateway = modelGatewayFor(tenant);
const complete = tenant.models.services.skills ? (args) => gateway.complete({ ...args, service: "skills" }) : null;

// The push is made with the credential `skills.tokenRef` names (a fine-grained GitHub token for the skills repository, typed in Settings), else, while that holds no value or is not named, with the installation's GitHub App:
// Settings alone holds the app's key and makes a token narrowed to the skills repository, for this service's own bearer: it holds no key that signs a person. A remote the operator pointed
// elsewhere (a GitHub token is never given to another host) keeps the box's own git credentials, and so does a tenant with neither source.
const appAuth = tenant.skills.repo && tenant.features.settings ? createSkillsAuth({ tenant, key: () => token }) : null;
const auth = process.env.VERA_SKILLS_REMOTE || !tenant.skills.repo ? null : createSkillsPushAuth({ ref: tenant.skills.tokenRef, read: credentialReader(tenant), app: appAuth });

const mongo = createMongo();
// The team skills' API, and the identity every chat tool acts as. The tenant file is read again for every request, so a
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
  // `VERA_SKILLS_REMOTE` points the service at another remote (a local bare repo in a
  // proof run); unset, it is the tenant's GitHub repo, pushed with the token of `skills.tokenRef`, else the GitHub App's token when Settings is set up (else the box's own git credentials).
  remote: process.env.VERA_SKILLS_REMOTE ?? (tenant.skills.repo ? `https://github.com/${tenant.skills.repo}.git` : null),
  auth,
  // The voice -> agent map `veractl sync` writes: the sync runs on the administrator's side, so compose mounts that file here and names it.
  agentsFile: process.env.VERA_AGENTS_FILE ?? join(stateDir, "agents.json"),
  learnerStatePath: join(stateDir, "skills", "learner.json"),
  learnerLogPath: join(stateDir, "skills", "learner.log.jsonl"),
  sourcesStatePath: join(stateDir, "skills", "sources.json"),
  // A fetched repository is read from the state directory, on the box's real disk, not from /tmp (a memory filesystem on some boxes).
  sourcesTmpDir: join(stateDir, "skills", "fetch"),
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
// Each person's own library, for the person the identity names.
const libraryRoutes = createLibraryRoutes({ store: service.store, authorize: named, usage: ({ key, days }) => collectUsage({ mongo, days, userKey: key }), log, repoRoot: PRODUCT_REPO_ROOT });

const server = serveMcp({
  port: tenant.skills.port,
  token,
  serverName: "skills",
  tools: service.tools.definitions,
  call: service.tools.call,
  status: () => service.status(),
  http: async (req, res) => (await libraryRoutes(req, res)) || teamRoutes(req, res),
  onListening: (addr) => log({ level: "info", msg: "skills MCP server listening", host: addr.address, port: addr.port, dir }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    service.stop();
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
