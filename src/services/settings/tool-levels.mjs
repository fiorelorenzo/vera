// Which level of access from outside each tool of a connector belongs to (`../../tenant/outside.mjs`, docs/develop/outside-doors.md): `read`, `write`,
// `send`, `never` or `unknown`. A tool is offered to an outside tool when its level is at most the one the connector is open at; `never` and
// `unknown` are offered to nobody. What the catalog says of a connector it knows comes first (`connector-catalog/levels.mjs`, and the entry's
// `readTools`); a tenant file can only add reads and refusals, since `writeTools` says that a tool asks in the chat, not how far it reaches.
//
// Nothing calls this to serve yet. The callers will be the Settings service, which has the tenant and the catalog: the list of an app's or a
// machine's tools (LOR-1841, LOR-1842) keeps those whose `listedFrom` is within the level, and each call asks `toolLevel` with its arguments.
//
// Pure: no I/O.
import { isMessagingServer } from "./servers.mjs";
import { databaseShape } from "./connector-catalog/database.mjs";
import { ENTRIES } from "./connector-catalog/entries.mjs";
import { CATALOG_LEVELS, readsServerFile, changedGoogleFiles, makesGoogleFile } from "./connector-catalog/levels.mjs";
import { matchesAsking, toolPatternToRegex } from "../../shared/tool-pattern.mjs";

const array = (value) => (Array.isArray(value) ? value : []);
/** An address as the vendor it reaches: host and path, whatever its query, its host's case or a closing slash. */
function vendorAddress(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

/** The catalog entry a server is, told by what it reaches: its address, the account the installation hosts, or the database launcher. */
export function entryOf(server) {
  if (databaseShape(server)) return ENTRIES.find((entry) => entry.auth.kind === "database");
  const hosted = server?.hosted?.kind;
  if (hosted) return ENTRIES.find((entry) => entry.auth.hosted === hosted && (entry.auth.kind === "hosted" || isMessagingServer(server)));
  const address = vendorAddress(server?.transport?.url);
  return address ? ENTRIES.find((entry) => entry.url !== undefined && vendorAddress(entry.url) === address) : undefined;
}

const listed = (rules, tool) => array(rules).some((rule) => toolPatternToRegex(rule).test(tool));

/** Offered to nobody whatever else says: the tenant denies it, or its answer carries the server's links to files (`fileLinkTools`). */
const refused = (server, tool) => array(server?.approval?.deny).some((rule) => matchesAsking(rule, tool)) || array(server?.fileLinkTools).includes(tool);

/** What the catalog says, or undefined when it says nothing of the tool. `args` undefined asks for the strict answer. */
function fromCatalog(server, tool, declared, args) {
  const entry = entryOf(server);
  if (entry === undefined) return undefined;
  // Arbitrary SQL on somebody's system, a connector started read only included: the database itself cannot be asked what a statement does.
  if (entry.auth.kind === "database" && array(entry.auth.readOnlyTools).includes(tool)) return "never";
  const levels = CATALOG_LEVELS[entry.id] ?? {};
  if (levels.calls && Object.hasOwn(levels.calls, tool)) return levels.calls[tool].of(args);
  for (const level of ["never", "send", "write", "read"]) if (array(levels[level]).includes(tool)) return level;
  if (!listed(entry.readTools, tool)) return undefined;
  // A pattern of the catalog also matches what the vendor adds later: a server that says the tool changes something is believed.
  return declared.readOnlyHint === false || declared.destructiveHint === true ? "unknown" : "read";
}

/**
 * The level one call of `tool` belongs to.
 * @param {object} server the connector as the loaded tenant has it
 * @param {string} tool the tool's name as its server lists it
 * @param {{ readOnlyHint?: boolean, destructiveHint?: boolean }} [declared] what the server declares of the tool: it can take a read back, never give one
 * @param {Record<string, unknown>} [args] the call's arguments; without them, a tool that depends on them gets its strict level
 * @returns {"read" | "write" | "send" | "never" | "unknown"}
 */
export function toolLevel(server, tool, declared = {}, args) {
  if (refused(server, tool) || readsServerFile(args)) return "never";
  const known = fromCatalog(server, tool, declared, args);
  if (known !== undefined) return known;
  const asks = [...array(server?.approval?.ask), ...array(server?.writeTools)].some((rule) => matchesAsking(rule, tool)) || array(server?.askCalls).some((call) => call.tool === tool);
  // A tenant's pattern counts only where the server itself says the tool reads; a tool named outright, unless the server says otherwise.
  const read = !asks && array(server?.readTools).some((rule) => toolPatternToRegex(rule).test(tool) && (rule.includes("*") ? declared.readOnlyHint === true : declared.readOnlyHint !== false));
  return read && declared.destructiveHint !== true ? "read" : "unknown";
}

/** The lowest level at which the tool is listed at all, since some call of it is within it: `toolLevel` still judges each call. */
/** For a Google connector: the existing files a call changes, and whether it makes a new one. */
export function googleFiles(server, tool, args) {
  return entryOf(server)?.id === "google-workspace" ? { changes: changedGoogleFiles(tool, args), makes: makesGoogleFile(tool) } : { changes: [], makes: false };
}

export function listedFrom(server, tool, declared = {}) {
  const call = CATALOG_LEVELS[entryOf(server)?.id]?.calls;
  return !refused(server, tool) && call && Object.hasOwn(call, tool) ? call[tool].from : toolLevel(server, tool, declared);
}

/** Whether the connector has any tool that sends: what a `send` level would add to `write`. */
export function canSend(server) {
  const levels = CATALOG_LEVELS[entryOf(server)?.id];
  return levels !== undefined && (array(levels.send).length > 0 || Object.values(levels.calls ?? {}).some((call) => call.from === "send" || call.to === "send"));
}
