// What a person's own agent may use of a connector, asked by the connector and the tools its server lists
// (docs/develop/head/new-chat.md, "Levels of a connector"). The rounds ask the same of a voice (`initiative-sources.mjs`, `reads`);
// an own agent has no voice in the file, so this answers for the connector:
//
//   POST /v1/agents/tools  { tools: { <server>: [{ name, readOnly }] } } -> { servers: { <server>: { reads, prepares, judged, denied, writeOnly?, about? } } }
//   POST /v1/agents/call   { server, tool, args, readOnly, level } -> { allowed }
//
//   reads      of the tools listed, those known to only read
//   prepares   those some call of which "reads and prepares" may make: the reads, and the changes the catalog classifies that
//              delete, archive, bring back, send, publish, share and pay nothing. A tool nobody classified is in neither.
//   judged     of `prepares`, those whose arguments decide, a read's included (one argument may make a link anybody opens):
//              each call of one is asked about (`/v1/agents/call`), with the level of the agent
//   denied     those every voice that mounts the server denies: an own agent, which mounts the whole server, never has them.
//              A server no voice mounts has none: its own rules hold.
//   writeOnly  a browser mount: what a call of it does is known only as it runs, so no level below "everything" can be offered
//   about      one line of what the connector is, the product's own (the catalog's): never a third party's description. The
//              head tells it to the model that prepares an agent from a sentence.
//
// A server the caller does not reach is not answered. Pure: no I/O.
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { isListedUnsafe, toolNames } from "../../tenant/helpers.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { emptyWatch } from "../../shared/tool-watch.mjs";
import { chatRules } from "./connector-catalog/chat.mjs";
import { CATALOG_LEVELS } from "./connector-catalog/levels.mjs";
import { held, knownRead, linksFiles } from "./initiative-sources.mjs";
import { entryOf, listedFrom, toolLevel } from "./tool-levels.mjs";

/** The product's own web search, told by its credential, and its two tools: both only read, and no list of the file says so. */
const WEB_READS = ["web_search", "web_fetch"];
const isProductWeb = (server) => server.name === "websearch" && server.auth?.ref === "WEBSEARCH_API_KEY";

/** What answers for a server the file does not declare: nothing is known to only read, and no voice denies anything of it. */
const UNDECLARED = Object.freeze({ reads: [], prepares: [], judged: [], denied: [] });

/** What the catalog says of the connector `server` is, and the name it knows `tool` by. */
function classified(server, tool) {
  const levels = CATALOG_LEVELS[entryOf(server)?.id] ?? {};
  const name = toolNames(server, tool).find((each) => listedFrom(server, each) !== "unknown") ?? tool;
  return { levels, name };
}

/** A level an agent that reads and prepares may reach: what sends, is never offered or is unknown is not one. */
const prepared = (level) => level === "read" || level === "write";

/** Whether some call of `tool` is one "reads and prepares" may make. */
function mayPrepareSome(server, tool) {
  const { levels, name } = classified(server, tool);
  return prepared(listedFrom(server, name)) && !levels.unprepared?.includes(name);
}

/** Whether the arguments of a call of `tool` decide if it may be made. */
function isJudged(server, tool) {
  const { levels, name } = classified(server, tool);
  return Object.hasOwn(levels.calls ?? {}, name) || Object.hasOwn(levels.beyond ?? {}, name);
}

/** Whether a call of a judged tool, as the catalog classifies it, is one the level may make: at `read`, a read and no more. */
function allowsCall(server, tool, level, args) {
  const { levels, name } = classified(server, tool);
  const reached = toolLevel(server, name, {}, args);
  if (level === "read") return reached === "read";
  return prepared(reached) && !levels.unprepared?.includes(name) && levels.beyond?.[name]?.(args) !== true;
}

/** @param {object} tenant @param {object} server @param {{ name: string, readOnly?: boolean }[]} listed @param {object} watch */
function levelsOf(tenant, server, listed, watch) {
  const voices = (tenant.voices ?? []).filter((voice) => (voice.servers ?? []).includes(server.name));
  const denied = voices.length === 0 ? [] : listed.filter(({ name }) => !voices.some((voice) => held(voice, server, name))).map(({ name }) => name);
  if (isBrowserMount(server.name)) return { reads: [], prepares: [], judged: [], denied, writeOnly: true };
  /* What the product knows of a gated connector runs in a chat as a read too (`connector-catalog/chat.mjs`). */
  const catalogReads = chatRules(server)?.reads ?? [];
  const reads = listed.filter(({ name, readOnly }) => {
    if (denied.includes(name)) return false;
    if (isProductWeb(server)) return WEB_READS.includes(name);
    /* The file may write either name of a tool: the server's, or the one without the server's own name in front. */
    if (toolNames(server, name).some((each) => knownRead(tenant, server, each, readOnly, watch))) return true;
    return toolNames(server, name).some((each) => catalogReads.includes(each)) && !isListedUnsafe(server, name) && !linksFiles(server, name);
  }).map(({ name }) => name);
  const changes = listed.map(({ name }) => name).filter((name) => !denied.includes(name) && !reads.includes(name) && mayPrepareSome(server, name));
  const prepares = [...reads, ...changes];
  return { reads, prepares, judged: prepares.filter((name) => isJudged(server, name)), denied };
}

/**
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 * @param {{ tools?: Record<string, { name?: string, readOnly?: boolean }[]> }} body
 */
export function agentConnectorTools(tenant, caller, body, watch = emptyWatch()) {
  const declared = new Map((tenant.servers ?? []).map((server) => [server.name, server]));
  const servers = {};
  for (const [name, tools] of Object.entries(body?.tools ?? {})) {
    if (!Array.isArray(tools)) continue;
    const server = declared.get(name);
    if (server === undefined) servers[name] = UNDECLARED;
    else if (canReachServer(tenant, { email: caller?.email, connectors: caller?.connectors }, name)) {
      /* The product's line on what it is; none for a connector it does not know. */
      const about = isProductWeb(server) ? "Search the web and read pages." : entryOf(server)?.summary.en;
      servers[name] = { ...levelsOf(tenant, server, tools.filter((tool) => typeof tool?.name === "string"), watch), ...(about && { about }) };
    }
  }
  return { servers };
}

/**
 * Whether an agent at `level` (`read`, or else reads and prepares) may make this call: a read, or a change the catalog
 * classifies that takes nothing away and shows it to nobody new. What the file asks or refuses is the head's to see (the call
 * would raise a card).
 *
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 * @param {{ server?: string, tool?: string, args?: object, readOnly?: boolean, level?: string }} body
 */
export function agentConnectorCall(tenant, caller, body, watch = emptyWatch()) {
  const { server: name, tool, args, readOnly, level } = body ?? {};
  const server = (tenant.servers ?? []).find((each) => each.name === name);
  if (server === undefined || typeof tool !== "string" || !canReachServer(tenant, { email: caller?.email, connectors: caller?.connectors }, name)) return { allowed: false };
  const { reads, prepares, judged } = levelsOf(tenant, server, [{ name: tool, readOnly: readOnly === true }], watch);
  const open = level === "read" ? reads : prepares;
  /* Denied, a browser's and unclassified tools are on neither list. */
  if (!open.includes(tool)) return { allowed: false };
  return { allowed: !judged.includes(tool) || allowsCall(server, tool, level, args !== null && typeof args === "object" ? args : {}) };
}
