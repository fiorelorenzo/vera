#!/usr/bin/env node
// The code reader: a read-only copy of every repository a project links, brought to the head of its branch before an analysis, bounded
// reads of it and the MCP tools a voice makes them with (docs/develop/servers/code-reader.md). Loopback only. Usage: node server.mjs [--port 8337]
// `repo_research` calls a model as the person who asked through the websearch service's relay: this service holds no provider's key
// (docs/develop/servers/code-reader.md, "Research").
//
// The bearer is the `CODE_READER_API_KEY` credential (`CODE_READER_TOKEN_FILE` overrides the file), which the access service also takes from
// this one. State: the copies, in `VERA_CODE_COPIES_DIR` (default `~/.local/state/vera/code-reader`), which is this service's alone.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { verifyIdentity, IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { readServiceIdentityKey } from "../../secrets/identity-service.mjs";
import { readServiceKey } from "../../secrets/service-key.mjs";
import { createProcessRuntime } from "../../shared/runtime/runtime.mjs";
import { CHECK_KEY_FILE } from "../../shared/code-check.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serverTokenFile, tenantDir } from "../../tenant/tenant-dir.mjs";
import { codeReaderLimits, DEFAULT_CODE_READER_PORT, DEFAULT_SETTINGS_PORT, loadTenant } from "../../tenant/tenant.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { createCodeAccessClient } from "../code/access-client.mjs";
import { MODEL_RELAY_KEY_FILE, RELAY_URL } from "../websearch/model-relay.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createSandboxClient } from "./check.mjs";
import { createCopies } from "./copies.mjs";
import { createGit } from "./git.mjs";
import { createHttp } from "./http.mjs";
import { createModelClient } from "./model-client.mjs";
import { createPulls } from "./pulls.mjs";
import { createReader } from "./reader.mjs";
import { createReportRoute, createReports, createRepoResearch } from "./research-tool.mjs";
import { createTools } from "./tools.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? DEFAULT_CODE_READER_PORT : argv[portArg + 1]);
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
const tokenFile = serverTokenFile("CODE_READER_API_KEY", "CODE_READER_TOKEN_FILE");
const key = () => readFileSync(tokenFile, "utf8").trim();

const tenant = loadTenant(tenantDir());
const git = createGit({ runtime: createProcessRuntime() });
const copies = createCopies({
  root: process.env.VERA_CODE_COPIES_DIR ?? join(homedir(), ".local", "state", "vera", "code-reader"),
  git,
  limits: codeReaderLimits(tenant),
  log,
});
const access = createCodeAccessClient({ url: `http://127.0.0.1:${tenant.settings?.port ?? DEFAULT_SETTINGS_PORT}`, key });
const reports = createReports();
const reader = createReader({ copies, access, git, log, onForget: (what) => reports.forget(what) });
const { authorize } = serviceAccess({ aud: "code-read" });
/** The workspace service, whose sandbox runs a project's checks (`features.codeChecks`). */
function sandboxClient() {
  if (!tenant.features.codeChecks) return null;
  const url = new URL(tenant.servers.find((server) => server.name === "workspace").transport.url).origin;
  return createSandboxClient({ url, key: () => readServiceKey(join(clientsDir(), tenant.id), CHECK_KEY_FILE) });
}
const verifier = () => readServiceIdentityKey(tenant.id);
// The tenant is read at each run, as the websearch service does, so a limit changed in Settings applies without a restart.
const tenantNow = () => loadTenant(tenantDir());
const complete = createModelClient({ url: RELAY_URL, key: () => readServiceKey(join(clientsDir(), tenant.id), MODEL_RELAY_KEY_FILE) });
const research = createRepoResearch({ tenant: tenantNow, complete, reader, reports, words: chatStrings(tenant.locale.default).codeResearch, log });
const tools = createTools({ reader, authorize, pull: createPulls(), research, sandbox: sandboxClient(), log });

// Erasing a person takes the findings of their research, which are kept in memory alone.
const erase = createErasureRoute({
  tenant: () => {
    try {
      return tenantNow();
    } catch {
      return null;
    }
  },
  tenantId: tenant.id,
  log,
  erase: async ({ userId }) => ({ "code-reports": outcome(reports.erasePerson(userId)) }),
  remaining: async ({ userId }) => ({ "code-reports": reports.countPerson(userId) }),
});

const server = serveMcp({
  erase,
  port: PORT,
  token: key(),
  serverName: "code-reader",
  // The healthcheck of the server entry (`codeReaderServer`), which `doctor` calls.
  probes: ["repo_tree"],
  tools: tools.definitions,
  call: tools.call,
  http: createHttp({ reader, authorize, log }),
  signed: createReportRoute({ reports, reader, authorize: serviceAccess({ aud: "planning" }).authorize }),
  // Whose run a stopped call was: the head signs the person into the notification too.
  caller: (headers) => {
    const checked = verifyIdentity(headers[IDENTITY_HEADER], verifier(), { aud: "code-read" });
    return checked.ok ? checked.identity.userId : null;
  },
  status: () => copies.stats(),
  onListening: (addr) => log({ level: "info", msg: "code reader listening", host: addr.address, port: addr.port }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    setTimeout(() => process.exit(0), 200).unref();
  });
}
