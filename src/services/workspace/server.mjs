#!/usr/bin/env node
// The workspace service: a file area per person, a folder per voice, behind a streamable-HTTP MCP server on 127.0.0.1
// (the `workspace_*` tools, `GET /v1/file`, which hands a voice's file to the head for another tool's call, and `/v1/person/*`, which the head's Files page asks: docs/develop/servers/workspace.md). No loop, no outbound traffic.
// Usage: node server.mjs [--port 8330]
//
// Environment:
//   WORKSPACE_PORT           default 8330
//   WORKSPACE_DIR            the root of every person's files, absolute (default: `~/.local/state/vera/workspace`)
//   WORKSPACE_QUOTA_BYTES    files per person, default 5 GiB
//   WORKSPACE_TOKEN_FILE     the bearer key, 0600, created on first start (default: the file the tenant's `WORKSPACE_API_KEY` credential names)
//   VERA_WORKSPACE_HOST_DIR  WORKSPACE_DIR as the Docker daemon sees it on the host (a run's mounts are named there; compose.yml `VERA_WORKSPACE_HOST_DIR`)
//   DOCKER_HOST              the sandbox guard's socket, `unix://...`; unset, the service runs no code (the file tools are unaffected)
//   VERA_SANDBOX_IMAGE       the image a run executes in; none, no run
//   VERA_DESKTOP_IMAGE       the image a desktop is of (`features.desktop`, experimental; `desktop.mjs`); none, no desktop. A voice has the desktop's tools at `/desktop/mcp` (`desktop-tools.mjs`)
//   VERA_SANDBOX_SOCKETS     the directory of the sandbox egress service's sockets, absolute, the same path on the host and in this container (compose.yml); unset, a run has no way out
//   BROKER_KEY_FILE, BROKER_URL, BROKER_PORT   how a run's keys are leased (`src/secrets/broker-key.mjs`): the key is this service's own (`sandbox-jobs.key`), which mints and ends a run's token and nothing else
//
// The served tenant (VERA_TENANT_DIR, set by the unit) says who may call, and every call must carry the head's signed identity
// naming the person: audience `workspace` with the voice claim for a voice's call, audience `workspace-files` (signed only for the Files page) for the person's view of every folder: `../../tenant/service-access.mjs`.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { serverTokenFile } from "../../tenant/tenant-dir.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { fileSettings } from "../../tenant/settings-reader.mjs";
import { can } from "../../tenant/capabilities.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createWorkspace, DEFAULTS } from "./workspace.mjs";
import { createTools } from "./tools.mjs";
import { createImporter } from "./import.mjs";
import { createCheckRoute } from "./check.mjs";
import { createRoutes } from "./routes.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { eraseWorkspacePerson, workspaceRemaining } from "./erase.mjs";
import { workspaceExporters } from "./export.mjs";
import { dockerClient, sandboxRuntime, socketOf } from "./docker-api.mjs";
import { createSandbox } from "./sandbox.mjs";
import { createDesktops, stayAwakeAt } from "./desktop.mjs";
import { desktopRuntime } from "./desktop-runtime.mjs";
import { createDrafts } from "./desktop-drafts.mjs";
import { createDesktopTools } from "./desktop-tools.mjs";
import { controlClient } from "../sandbox-egress/control.mjs";
import { CHECK_KEY_FILE } from "../../shared/code-check.mjs";
import { readServiceKey } from "../../secrets/service-key.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { SANDBOX_SOCKETS_ENV } from "../../shared/sockets.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg === -1 ? process.env.WORKSPACE_PORT ?? 8330 : argv[portArg + 1]);
const dir = process.env.WORKSPACE_DIR ?? join(homedir(), ".local", "state", "vera", "workspace");
if (!isAbsolute(dir)) throw new Error(`WORKSPACE_DIR must be absolute, got ${dir}`);
const quotaBytes = Number(process.env.WORKSPACE_QUOTA_BYTES ?? DEFAULTS.quotaBytes);
if (!Number.isInteger(quotaBytes) || quotaBytes < 1) throw new Error("WORKSPACE_QUOTA_BYTES must be a positive integer");
const tokenFile = serverTokenFile("WORKSPACE_API_KEY", "WORKSPACE_TOKEN_FILE");

if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);

const access = serviceAccess({ aud: "workspace" });
const workspace = createWorkspace({ dir, quotaBytes });
const tenant = loadTenant(process.env.VERA_TENANT_DIR);
// The tenant file as it is now, so that a voice, a mount or a role taken away stops at once; the last copy that loaded is kept while the file is mid-edit.
const settings = fileSettings(process.env.VERA_TENANT_DIR);
const freshTenant = () => settings.current() ?? tenant;
const hostRoot = process.env.VERA_WORKSPACE_HOST_DIR ?? dir;
if (!isAbsolute(hostRoot)) throw new Error(`VERA_WORKSPACE_HOST_DIR must be absolute, got ${hostRoot}`);
const egressRoot = process.env[SANDBOX_SOCKETS_ENV] || null;
if (egressRoot !== null && !isAbsolute(egressRoot)) throw new Error(`${SANDBOX_SOCKETS_ENV} must be absolute, got ${egressRoot}`);
const sandbox = process.env.DOCKER_HOST
  ? createSandbox({ workspace, runs: sandboxRuntime(dockerClient({ socketPath: socketOf(process.env.DOCKER_HOST) })), tenantId: tenant.id, image: process.env.VERA_SANDBOX_IMAGE || null, hostRoot, egress: egressRoot ? { root: egressRoot, control: controlClient({ dir: egressRoot }) } : null, leases: createBrokerClient(), jobs: tenant.workspace.jobs, checks: tenant.workspace.checks, log })
  : null;
if (!sandbox) log({ level: "warn", msg: "DOCKER_HOST is not set: workspace_run is not available" });
// A run the last service did not live to end left its container behind: it is removed first. The files do not wait for it: a daemon that is not there only costs the runs.
sandbox?.sweep().catch((error) => log({ level: "warn", msg: "the leftover sandbox containers could not be swept", error: error.message }));
// Desktops (experimental). The service is made wherever Docker is reached, the feature on or off: what was left of one is removed, and a person's closed, either way.
const desktopImage = (tenant.features.desktop && process.env.VERA_DESKTOP_IMAGE) || null;
if (tenant.features.desktop && !(process.env.DOCKER_HOST && desktopImage)) log({ level: "warn", msg: "features.desktop is on and no desktop opens: DOCKER_HOST or VERA_DESKTOP_IMAGE is not set" });
const drafts = createDrafts({ dir, tenantId: tenant.id });
const desktops = process.env.DOCKER_HOST
  ? createDesktops({
      workspace,
      drafts,
      runs: desktopRuntime({ client: dockerClient({ socketPath: socketOf(process.env.DOCKER_HOST) }), root: dir, hostRoot, tenantId: tenant.id }),
      tenantId: tenant.id,
      image: desktopImage,
      ...tenant.desktop,
      mayUse: (email) => can(freshTenant(), email, "desktop.use"),
      stayAwake: stayAwakeAt(tenant.servers.find((entry) => entry.name === "workspace").transport.url),
      log,
    })
  : null;
// A draft of a desktop is deleted after its day, whether or not a desktop can be opened now.
const expireDrafts = () => drafts.expire().catch((error) => log({ level: "warn", msg: "the old drafts could not be deleted", error: error.message }));
expireDrafts();
if (!desktops) setInterval(expireDrafts, 60_000).unref();
desktops?.sweep().catch((error) => log({ level: "warn", msg: "the leftover desktops could not be swept", error: error.message }));
// The file a browser mount saves (`POST /v1/save`, save.mjs) and a link `workspace_import` fetches are judged against that fresh copy.
const filesAccess = serviceAccess({ aud: "workspace-files" });
const tools = createTools({ workspace, sandbox, authorize: access.authorize, authorizeFiles: filesAccess.authorize, importLink: createImporter({ workspace, tenant: freshTenant }) });
const egressControl = () => (egressRoot ? controlClient({ dir: egressRoot }) : null);
const erase = createErasureRoute({
  tenant: freshTenant,
  log,
  erase: (person) => eraseWorkspacePerson({ workspace, sandbox, desktops, egress: egressControl() }, person),
  remaining: (person) => workspaceRemaining({ workspace, egress: egressControl() }, person),
  // A person whose access ended keeps their files and loses their open desktop; a draft of it is kept like a file of theirs, until erased or its day is over.
  ended: (person) => desktops?.closePerson(person.userId),
  exporters: workspaceExporters({ dir, drafts, egress: egressControl }),
});

// The voice's five desktop tools, on a path of their own so that a voice mounts them apart from the file tools. Off, the address lists none.
const desktopTools = createDesktopTools({ desktops, enabled: tenant.features.desktop, authorize: access.authorize, log });
const server = serveMcp({
  port: PORT,
  token,
  // `probes`: what `doctor` calls to open a desktop, read its window and close it, with the operator's key.
  mounts: { "/desktop/mcp": { serverName: "desktop", tools: desktopTools.definitions, call: desktopTools.call, probes: ["desktop_open", "desktop_look", "desktop_close"] } },
  // The code reader's way in for a project's check: a key of its own, which opens this and nothing else.
  keys: { "/v1/check": () => readServiceKey(join(clientsDir(), tenant.id), CHECK_KEY_FILE) },
  serverName: "workspace",
  // What `doctor` calls: the healthcheck of the server entry and its sandbox run.
  probes: ["workspace_list", "workspace_run"],
  tools: tools.definitions,
  call: tools.call,
  erase,
  // The Files page alone serves somebody outside the installation: the tools, a person's included, keep the door that refuses them.
  http: createRoutes({ workspace, authorize: access.authorize, authorizeFiles: serviceAccess({ aud: "workspace-files", outsiders: true }).authorize, tenant: freshTenant, check: createCheckRoute({ sandbox, authorize: serviceAccess({ aud: "code-read" }).authorize, tenant: freshTenant, log }) }),
  status: () => ({ ok: true, quotaBytes }),
  onListening: (addr) => log({ level: "info", msg: "workspace MCP server listening", host: addr.address, port: addr.port, dir }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    Promise.allSettled([sandbox?.stopAll(), desktops?.stopAll()]).finally(() => setTimeout(() => process.exit(0), 200).unref());
  });
}
