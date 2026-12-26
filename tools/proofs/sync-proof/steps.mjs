// What the sync proof does inside the installation (the services image, with the installation's root mounted), between the `install.sh` runs of the host's script.
//
//   node tools/proofs/sync-proof/steps.mjs <phase> --root <dir> [--tenant <id>]
//
//   trim         the tenant file without the services the proof does not use (memory off), committed
//   add-server   one hosted Google account added to the tenant file and to every voice's mounts, with the OAuth client file it names (an invented one, made now), committed
//   ask-tools    what the head lists for the server right now (`GET /api/mcp/tools`, as the sync reads it), as `tools: <n>`; --times and --every-ms ask again, which is what a catalog read
//                that finds a server down does before the server is up
//   record-head  writes `<state>/head-config.json` for the head that is running (--started-at, the container's StartedAt): what `up` records when it restarts the head itself, here for a
//                restart the proof made, so that `up` does not take the head for one that did not start on the config
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { parseDocument } from "yaml";
import { layoutFor } from "../../../src/install/install.mjs";
import { loadTenant } from "../../../src/tenant/tenant.mjs";
import { headSession, headSessionFile, BROWSER_UA } from "../../../src/tenant/head-session.mjs";
import { writeHeadConfig } from "../../../src/cli/lib/up.mjs";
import { trimTenant } from "./tenant-edit.mjs";

export const SERVER = "gws-proof";
export const SERVER_PORT = 8771;
export const CLIENT_FILE = "google-oauth-proof.json";

const log = (line) => process.stdout.write(`${line}\n`);

/**
 * How many times the container named exactly `container` started, from `docker events --format '{{.Actor.Attributes.name}}'` (one name per line). The engine's `--filter container=<name>` is a prefix match, so it
 * also lets through the next head (`vera-librechat-next`) that a head roll starts beside the head: counting the lines of that filter alone counts a roll twice.
 */
export function startsOf(names, container) {
  return names.split("\n").filter((line) => line.trim() === container).length;
}

/** The hosted account the proof adds, as the tenant file holds one (`docs/develop/servers/gws.md`, "Several accounts"). */
export function hostedServer() {
  return {
    name: SERVER,
    transport: { kind: "streamable-http", url: `http://127.0.0.1:${SERVER_PORT}/mcp` },
    auth: { kind: "none" },
    chatMenu: false,
    timeout: 60000,
    identity: "proof",
    hosted: { kind: "google-workspace", clientFile: CLIENT_FILE },
  };
}

/** Adds the server to the tenant document and to every voice's mounts. Pure. */
export function addServer(doc, server = hostedServer()) {
  const servers = doc.get("servers");
  if (servers.items.some((item) => item.get("name") === server.name)) return doc;
  servers.add(doc.createNode(server));
  for (const voice of doc.get("voices").items) voice.get("servers").add(server.name);
  return doc;
}

function commitTenant(L, message) {
  const git = (...args) => execFileSync("git", ["-c", "user.name=sync-proof", "-c", "user.email=proof@example.test", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
  git("add", "-A", L.tenantDir);
  if (git("diff", "--cached", "--name-only").trim() !== "") git("commit", "-q", "-m", message);
}

const edit = (L, change, message) => {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  change(doc);
  writeFileSync(file, String(doc));
  commitTenant(L, message);
  const tenant = loadTenant(L.tenantDir);
  log(`tenant: features on: ${Object.entries(tenant.features).filter(([, on]) => on).map(([k]) => k).join(", ")}; servers: ${tenant.servers.map((s) => s.name).join(", ")}`);
};

const HEAD = "http://127.0.0.1:3080";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function askTools(L, { times, everyMs }) {
  const loginFile = join(L.credentialDir, "librechat-login");
  const creds = readFileSync(loginFile, "utf8");
  const { token } = await headSession({ base: HEAD, email: creds.match(/^email:\s*(.+)$/m)[1].trim(), password: creds.match(/^pass:\s*(.+)$/m)[1].trim(), file: headSessionFile(loginFile), log });
  for (let i = 0; i < times; i += 1) {
    if (i > 0) await sleep(everyMs);
    const inventory = await (await fetch(`${HEAD}/api/mcp/tools`, { headers: { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA } })).json();
    log(`tools: ${inventory.servers?.[SERVER]?.tools?.length ?? 0}`);
  }
}

const PHASES = {
  trim: (L) => edit(L, trimTenant, "proof: the services the proof uses"),
  "ask-tools": (L, args) => askTools(L, { times: Number(args["times"] ?? 1), everyMs: Number(args["every-ms"] ?? 5000) }),
  "record-head": (L, args) => {
    if (!args["started-at"]) throw new Error("--started-at is required");
    writeHeadConfig(L.state, { startedAt: args["started-at"], config: readFileSync(join(L.state, "librechat.yaml"), "utf8") });
    log(`recorded: the head started at ${args["started-at"]} on the config now rendered`);
  },
  "add-server": (L) => {
    // The Google OAuth client the account's process starts with: an invented one, made now (the container never calls Google in this proof).
    mkdirSync(L.credentialDir, { recursive: true });
    writeFileSync(join(L.credentialDir, CLIENT_FILE), JSON.stringify({ installed: { client_id: `${randomBytes(8).toString("hex")}.apps.example.test`, client_secret: randomBytes(12).toString("hex"), redirect_uris: ["http://localhost"] } }), { mode: 0o600 });
    edit(L, (doc) => addServer(doc), `proof: ${SERVER}, a hosted Google account`);
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "vera" }, times: { type: "string" }, "every-ms": { type: "string" }, "started-at": { type: "string" } } });
  const phase = PHASES[positionals[0]];
  if (!phase || !values.root) {
    process.stderr.write(`usage: steps.mjs <${Object.keys(PHASES).join("|")}> --root <dir> [--tenant <id>]\n`);
    process.exit(2);
  }
  try {
    await phase(layoutFor(values.root, values.tenant), values);
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
