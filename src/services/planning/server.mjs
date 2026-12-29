#!/usr/bin/env node
// Planning: the plans of each project, which last for days and go on by themselves when the person answers
// (docs/develop/servers/planning.md). A streamable-HTTP MCP server on 127.0.0.1 and, under `/v1/`, the HTTP API the head speaks.
// Usage: node server.mjs [--port 8338]
//
// Loopback only, bearer from a 0600 file outside the repo (`PLANNING_TOKEN_FILE`, else the file the tenant's
// `PLANNING_API_KEY` credential names; created on first start, never printed), which the head presents and which this
// service presents to the head. State is the head's database; every tool call and request carries the head's signed
// identity (audience `planning`).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { createErasureRoute, outcome } from "../../erasure/route.mjs";
import { chatStrings } from "../../render/chat-strings.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { ownerUserIdOf } from "../../tenant/scope.mjs";
import { serviceAccess } from "../../tenant/service-access.mjs";
import { serverTokenFile, tenantDir } from "../../tenant/tenant-dir.mjs";
import { DEFAULT_CODE_READER_PORT, DEFAULT_PLANNING_PORT, loadTenant } from "../../tenant/tenant.mjs";
import { createModelClient } from "../code-reader/model-client.mjs";
import { readServiceKey } from "../../secrets/service-key.mjs";
import { MODEL_RELAY_KEY_FILE, RELAY_URL } from "../websearch/model-relay.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { leaveNotice } from "../escalation/notices.mjs";
import { createRecords } from "../projects/records.mjs";
import { serveMcp } from "../skills/mcp-http.mjs";
import { createMongo, personOf } from "../skills/mongo.mjs";
import { ownerMismatch } from "../../erasure/owner-account.mjs";
import { artifactsIn } from "./artifacts.mjs";
import { createBoardReader } from "./board.mjs";
import { codeReports, headTurns } from "./clients.mjs";
import { createFiler } from "./filing/index.mjs";
import { createOverlapCheck } from "./overlap.mjs";
import { createTransport } from "./transport.mjs";
import { createHttp } from "./http.mjs";
import { createPlans } from "./plans.mjs";
import { createPlanStore } from "./store.mjs";
import { planningExporters } from "./export.mjs";
import { TEMPORARY_READS, createTools } from "./tools.mjs";

const TICK_MS = 2000;

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const port = Number(portArg === -1 ? (process.env.PLANNING_PORT ?? DEFAULT_PLANNING_PORT) : argv[portArg + 1]);
const log = (event) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
const tenant = loadTenant(tenantDir());

const tokenFile = serverTokenFile("PLANNING_API_KEY", "PLANNING_TOKEN_FILE");
if (!existsSync(tokenFile)) {
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
}
const token = readFileSync(tokenFile, "utf8").trim();

const mongo = createMongo({ tenantId: tenant.id });
const gates = createGateBroker();
const strings = chatStrings(tenant.locale.default).planning;
const access = serviceAccess({ aud: "planning" });
const headUrl = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";
const transport = createTransport({ url: headUrl, key: () => token });
// The project's board, read through the head as the plan's person: what a proposal repeats on it is judged by a model, and
// what is filed takes its labels.
const readBoard = createBoardReader({ transport, log });
const complete = createModelClient({ url: RELAY_URL, key: () => readServiceKey(join(clientsDir(), tenant.id), MODEL_RELAY_KEY_FILE) });
const filer = createFiler({ transport, readBoard, words: (language) => chatStrings(language).planning.filing, domain: tenant.domain, log });

const store = createPlanStore({ mongo });
const plans = createPlans({
  store,
  records: createRecords({ mongo, teamsOn: () => tenant.features.teams === true }),
  gates,
  artifacts: tenant.features.artifacts ? artifactsIn(artifactsDirFor(tenant)) : undefined,
  turn: headTurns({ url: headUrl, key: () => token }),
  filer,
  readBoard,
  overlaps: createOverlapCheck({ readBoard, complete, log }),
  // The escalation service pushes what is left beside the gates.
  notify: ({ userId, title, text }) => leaveNotice(gates.dir(), { userId, title, text }),
  strings,
  log,
});

// The plans that name nobody are the owner's from the first start (`../../erasure/unowned.mjs`); with the database away, from the next.
const owner = ownerUserIdOf(tenant);
if (owner) {
  const adopt = async () => {
    const problem = ownerMismatch(tenant, (await personOf(mongo, owner))?.email);
    if (problem) return log({ level: "warn", msg: problem });
    const count = await store.adoptUnowned(owner);
    if (count) log({ level: "info", msg: "plans that named nobody are the installation owner's now", count });
  };
  adopt().catch((error) => log({ level: "warn", msg: "the plans that name nobody could not be given to the owner, the next start goes on", error: error.message }));
} else log({ level: "warn", msg: "the installation owner's account id is not recorded (access.ownerUserId): plans that name nobody are left as they are and move for nobody" });

let ticking = false;
let failing = null;
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    await plans.tick();
    failing = null;
  } catch (error) {
    failing = error.message;
    log({ level: "error", msg: "tick failed", error: error.message });
  } finally {
    ticking = false;
  }
}, TICK_MS).unref();

const reports = tenant.features.codeReader ? codeReports({ url: `http://127.0.0.1:${tenant.codeReader.port ?? DEFAULT_CODE_READER_PORT}` }) : undefined;
const tools = createTools({ plans, authorize: access.authorize, reports, board: true });
// Erasing a person takes their plans and the questions still out for them; a plan left in the store would ask again.
const erase = createErasureRoute({
  tenant: () => {
    try {
      return loadTenant(tenantDir());
    } catch {
      return null;
    }
  },
  tenantId: tenant.id,
  log,
  erase: async (person) => ({ plans: outcome(await plans.erasePerson(person.userId)) }),
  remaining: async (person) => ({ plans: (await store.find({ by: person.userId }, { all: true })).length }),
  exporters: planningExporters({ plans: store }),
});

const server = serveMcp({
  erase,
  port,
  token,
  serverName: "planning",
  probes: ["plan_status"],
  tools: tools.definitions,
  call: tools.call,
  temporaryReads: TEMPORARY_READS,
  http: createHttp({ plans, authorize: access.authorize, log }),
  status: () => ({ error: failing }),
  onListening: (address) => log({ level: "info", msg: "planning server listening", host: address.address, port: address.port }),
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close();
    mongo.close().catch(() => {});
    setTimeout(() => process.exit(0), 200).unref();
  });
}
