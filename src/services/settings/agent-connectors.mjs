// What a person's own agent may use of a connector, asked by the connector and the tools its server lists
// (docs/develop/head/new-chat.md, "Levels of a connector"). The rounds ask the same of a voice (`initiative-sources.mjs`, `reads`);
// an own agent has no voice in the file, so this answers for the connector:
//
//   POST /v1/agents/tools  { tools: { <server>: [{ name, readOnly }] } } -> { servers: { <server>: { reads, denied, writeOnly? } } }
//
//   reads      of the tools listed, those known to only read
//   denied     those every voice that mounts the server denies: an own agent, which mounts the whole server, never has them.
//              A server no voice mounts has none: its own rules hold.
//   writeOnly  a browser mount: what a call of it does is known only as it runs, so no level below "everything" can be offered
//
// A server the caller does not reach is not answered. Pure: no I/O.
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { isListedUnsafe, toolNames } from "../../tenant/helpers.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { emptyWatch } from "../../shared/tool-watch.mjs";
import { chatRules } from "./connector-catalog/chat.mjs";
import { held, knownRead, linksFiles } from "./initiative-sources.mjs";

/** The product's own web search, told by its credential, and its two tools: both only read, and no list of the file says so. */
const WEB_READS = ["web_search", "web_fetch"];
const isProductWeb = (server) => server.name === "websearch" && server.auth?.ref === "WEBSEARCH_API_KEY";

/** What answers for a server the file does not declare: nothing is known to only read, and no voice denies anything of it. */
const UNDECLARED = Object.freeze({ reads: [], denied: [] });

/** @param {object} tenant @param {object} server @param {{ name: string, readOnly?: boolean }[]} listed @param {object} watch */
function levelsOf(tenant, server, listed, watch) {
  const voices = (tenant.voices ?? []).filter((voice) => (voice.servers ?? []).includes(server.name));
  const denied = voices.length === 0 ? [] : listed.filter(({ name }) => !voices.some((voice) => held(voice, server, name))).map(({ name }) => name);
  if (isBrowserMount(server.name)) return { reads: [], denied, writeOnly: true };
  /* What the product knows of a gated connector runs in a chat as a read too (`connector-catalog/chat.mjs`). */
  const catalogReads = chatRules(server)?.reads ?? [];
  const reads = listed.filter(({ name, readOnly }) => {
    if (denied.includes(name)) return false;
    if (isProductWeb(server)) return WEB_READS.includes(name);
    if (knownRead(tenant, server, name, readOnly, watch)) return true;
    return toolNames(server, name).some((each) => catalogReads.includes(each)) && !isListedUnsafe(server, name) && !linksFiles(server, name);
  });
  return { reads: reads.map(({ name }) => name), denied };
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
    else if (canReachServer(tenant, { email: caller?.email }, name)) servers[name] = levelsOf(tenant, server, tools.filter((tool) => typeof tool?.name === "string"), watch);
  }
  return { servers };
}
