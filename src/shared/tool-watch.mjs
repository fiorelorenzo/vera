// The watch on the rules of a tenant's connectors (`docs/develop/write-approval-gate.md`, "When a connector changes its tools").
//
// A rule is a name or pattern written for the tools a server lists: `approval.ask`, `approval.deny`, `writeTools`, `readTools`, the tool of a
// `readCalls` or `askCalls` rule, and a voice's `keep`, `deny` and `eager`. Its maker can rename those tools at any time. At each sync and self
// check the rules are compared with the tools the server lists now:
//
//   - a rule that matched when somebody last looked and matches nothing now is QUIET, and so is one that asks or refuses and matched nothing the
//     first time it was compared, until somebody looks;
//   - a tool that was not there then, that no rule names and that does not both declare and call itself a read, is UNSORTED;
//   - a quiet rule that asked, and used to match, puts the server on HOLD: every tool nobody sorted asks, old or new.
//
// The state is one file, `<state>/tool-watch/tool-watch.json`, read by the head at each call (`apps/librechat/packages/api/src/agents/hitl/watch.ts`),
// so a tool added or renamed asks at its first call, before any pass has seen it. It only ever tightens. Somebody looking (Settings, Connectors)
// takes what is listed now as known.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { isRetiredServer, liveServers } from "../tenant/assignment-tools.mjs";
import { featureOf } from "../tenant/tenant.mjs";
import { matchesAsking, toolPatternToRegex, toolWords } from "./tool-pattern.mjs";

/** Where the head reads the file, inside its container (`deploy/compose/compose.yml`, `api`). */
export const HEAD_WATCH_FILE = "/app/tool-watch/tool-watch.json";
export const WATCH_FILE = "tool-watch.json";
export const watchFile = (stateDir) => join(stateDir, "tool-watch", WATCH_FILE);

/** First words of a tool that only reads. A name is believed only together with the server's own `readOnlyHint`. */
const READ_VERBS = new Set(["get", "list", "search", "read", "find", "fetch", "retrieve", "view", "describe", "count", "show", "lookup"]);

/** A connector: a server somebody else makes. The installation's own services and browsers change with the product, not under it. */
export const isWatchedServer = (server) => featureOf(server) === undefined && !isRetiredServer(server) && !isBrowserMount(server.name);

/** Whether the server has a rule that asks. */
export const hasAskingRules = (server) => server.approval.ask.length > 0 || server.writeTools.length > 0 || (server.askCalls ?? []).length > 0;

/** A connector the self check can list by itself, with its key from the tenant: the others are compared at a sync, through the head. */
export const isListable = (server) => isWatchedServer(server) && server.auth?.kind === "header" && server.transport?.kind === "streamable-http" && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(server.transport.url);

/** `empty()` is the state of an installation nothing was observed on yet. */
export const emptyWatch = () => ({ version: 1, servers: {} });

/** @returns {{ version: 1, servers: Record<string, object> }} */
export function readWatch(stateDir) {
  try {
    const data = JSON.parse(readFileSync(watchFile(stateDir), "utf8"));
    return data?.version === 1 && data.servers ? data : emptyWatch();
  } catch {
    return emptyWatch();
  }
}

/** Written whole and renamed into place, and only when it changed: the head parses it again only then. */
export function writeWatch(stateDir, state) {
  const file = watchFile(stateDir);
  const text = `${JSON.stringify(state, null, 2)}\n`;
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {
    // No file yet.
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o644 });
  renameSync(tmp, file);
}

/*
 * For apps outside Vera a tool is more than its name: what it says of itself (its description and its input schema) is what an app's
 * model reads and obeys. The head sends a digest of the two, and the two as text, with every tool it would serve
 * (`POST /v1/outside/levels`); the first form seen is the accepted one, and a different one keeps the tool from every app until
 * somebody who read it accepts that very form (LOR-1989). Kept beside the watch in a file of its own: the head's chats take no part,
 * and an entry in the watch file would make them ask.
 */
const digestsFile = (stateDir) => join(stateDir, "tool-watch", "outside-digests.json");
/** How many accepted forms of one tool are kept: two accounts of one connector can each be told a different one. */
const DIGESTS_KEPT = 8;
const key = (name) => `tool:${name}`;
const nameOf = (stored) => stored.slice("tool:".length);
const said = ({ description, inputs }) => ({ description: String(description ?? ""), inputs: String(inputs ?? "") });

/** What was served so far: empty before the first time. A file that is there and cannot be read throws. */
function readDigests(stateDir) {
  let text;
  try {
    text = readFileSync(digestsFile(stateDir), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, servers: {} };
    throw error;
  }
  const data = JSON.parse(text);
  if (data?.version !== 1 || !data.servers) throw new Error("outside-digests.json is not of a known form");
  return data;
}

function writeDigests(stateDir, data) {
  const file = digestsFile(stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

const entryOfDigests = (data, server) => (Object.hasOwn(data.servers, server) ? data.servers[server] : (data.servers[server] = { accepted: {}, changed: {} }));

/**
 * For each tool, whether what it says of itself is not what was accepted. A tool seen for the first time is accepted as it is.
 * With a file that cannot be read every tool counts as changed: nothing says what was accepted.
 * @param {string} stateDir
 * @param {{ connector: string, name: string, digest: string, description?: string, inputs?: string }[]} tools
 * @returns {boolean[]}
 */
export function changedOutside(stateDir, tools) {
  let data;
  try {
    data = readDigests(stateDir);
  } catch (error) {
    console.error(`outside tools are kept closed: ${digestsFile(stateDir)} cannot be read (${error.message})`);
    return tools.map(() => true);
  }
  let dirty = false;
  const changed = tools.map((tool) => {
    const entry = entryOfDigests(data, tool.connector);
    const at = key(tool.name);
    const accepted = entry.accepted[at];
    if (accepted === undefined) {
      entry.accepted[at] = { digests: [tool.digest], said: said(tool) };
      dirty = true;
      return false;
    }
    if (accepted.digests.includes(tool.digest)) return false;
    if (entry.changed[at]?.digest !== tool.digest) {
      entry.changed[at] = { digest: tool.digest, ...said(tool) };
      dirty = true;
    }
    return true;
  });
  if (dirty) writeDigests(stateDir, data);
  return changed;
}

/** Whether the file of what tools said is there and cannot be read: every connector tool is then kept from apps. */
export function digestsUnreadable(stateDir) {
  try {
    readDigests(stateDir);
    return false;
  } catch {
    return true;
  }
}

/** The changed tools of a connector, each with what it says now and what was accepted before. */
function changedTools(data, server) {
  if (!Object.hasOwn(data.servers, server)) return [];
  const { accepted, changed } = data.servers[server];
  return Object.keys(changed)
    .sort()
    .map((at) => ({ name: nameOf(at), ...changed[at], before: accepted[at]?.said }));
}

/**
 * Somebody read the changed form of some tools and accepts it: `tools` is `{ name: digest }` as they were shown. A tool that says
 * something else again since then is not accepted. Answers how many were.
 */
export function acceptDigests(stateDir, name, tools) {
  const data = readDigests(stateDir);
  if (!Object.hasOwn(data.servers, name)) return 0;
  const { accepted, changed } = data.servers[name];
  let count = 0;
  for (const [tool, digest] of Object.entries(tools)) {
    const at = key(tool);
    if (!Object.hasOwn(changed, at) || changed[at].digest !== digest) continue;
    accepted[at] = { digests: [...(accepted[at]?.digests ?? []), digest].slice(-DIGESTS_KEPT), said: said(changed[at]) };
    delete changed[at];
    count += 1;
  }
  if (count > 0) writeDigests(stateDir, data);
  return count;
}

/** A tool's name without its server's own name in front, which the head takes off (`<server>_get_issue` is `get_issue` there). */
function short(name, server) {
  const words = toolWords(server);
  return toolWords(name).startsWith(`${words}_`) ? name.replace(new RegExp(`^${server.replace(/[^A-Za-z0-9]+/g, "[^A-Za-z0-9]*")}[^A-Za-z0-9]*`, "i"), "") : name;
}

/** Every name and pattern the tenant file writes for one server's tools, with which of them ask and which match by words. */
export function rulesOf(server, voices = []) {
  const suffix = `_mcp_${server.name}`;
  const bare = (key) => (key.endsWith(suffix) ? key.slice(0, -suffix.length) : null);
  const rules = [
    ...server.approval.ask.map((rule) => ({ list: "approval.ask", rule, asks: true, byWords: true })),
    ...server.writeTools.map((rule) => ({ list: "writeTools", rule, asks: true, byWords: true })),
    ...(server.askCalls ?? []).map(({ tool }) => ({ list: "askCalls", rule: tool, asks: true, byWords: true })),
    ...server.approval.deny.map((rule) => ({ list: "approval.deny", rule, asks: false, byWords: true })),
    ...server.readTools.map((rule) => ({ list: "readTools", rule, asks: false, byWords: false })),
    ...(server.readCalls ?? []).map(({ tool }) => ({ list: "readCalls", rule: tool, asks: false, byWords: false })),
  ];
  for (const voice of voices) {
    for (const rule of voice.deny?.[server.name] ?? []) rules.push({ list: "deny", rule, asks: false, byWords: true });
    for (const key of voice.keep?.[server.name] ?? []) if (bare(key)) rules.push({ list: "keep", rule: bare(key), asks: false, byWords: false });
    for (const key of voice.eager ?? []) if (bare(key)) rules.push({ list: "eager", rule: bare(key), asks: false, byWords: false });
  }
  const seen = new Map(rules.map((rule) => [`${rule.list}:${rule.rule}`, { ...rule, id: `${rule.list}:${rule.rule}` }]));
  return [...seen.values()];
}

/**
 * What one look at a server's tools says, after `previous` (undefined the first time: what is listed then is what somebody set the rules
 * for). `tools` is the whole list the server answers, never empty.
 *
 * @param {object|undefined} previous
 * @param {object} server a server of the tenant file
 * @param {object[]} voices the tenant's voices
 * @param {{ name: string, readOnly?: boolean }[]} tools
 */
export function observe(previous, server, voices, tools) {
  const listed = tools.map((tool) => ({ name: tool.name, short: short(tool.name, server.name), readOnly: tool.readOnly }));
  const rules = rulesOf(server, voices);
  const matches = (rule) => {
    const test = rule.byWords ? (name) => matchesAsking(rule.rule, name) : ((regex) => (name) => regex.test(name))(toolPatternToRegex(rule.rule));
    return listed.some((tool) => test(tool.name) || test(tool.short));
  };
  const current = new Set(rules.filter(matches).map((rule) => rule.id));
  const matched = rules.filter((rule) => current.has(rule.id) || previous?.matched?.includes(rule.id)).map((rule) => rule.id);
  const gone = rules.filter((rule) => matched.includes(rule.id) && !current.has(rule.id));
  // A rule compared for the first time that already matches nothing: named until somebody looks, but it holds nothing, since a pattern written
  // ahead of any tool (`merge_*` on a server with none) is common and was never a guard that stopped working.
  const unmatched = rules.filter((rule) => (rule.asks || rule.list === "approval.deny") && !current.has(rule.id) && (!previous?.checked?.includes(rule.id) || previous.unmatched?.includes(rule.id))).map((rule) => rule.id);
  const quiet = rules.filter((rule) => gone.includes(rule) || unmatched.includes(rule.id));
  // A gated server already asks for every tool no rule names, so nothing of it needs holding.
  const hold = !server.gateUnclassified && gone.some((rule) => rule.asks);
  const ask = [...server.approval.ask, ...server.approval.deny, ...server.writeTools, ...(server.askCalls ?? []).map((rule) => rule.tool)];
  const read = [...server.readTools, ...(server.readCalls ?? []).map((rule) => rule.tool)];
  const readRegexes = read.map(toolPatternToRegex);
  const sorted = (tool) => [tool.name, tool.short].some((name) => ask.some((pattern) => matchesAsking(pattern, name)) || readRegexes.some((regex) => regex.test(name)));
  // A list without annotations (the head's) says nothing about reads, so one accepted from the server's own list stays accepted.
  const reads = [...new Set(listed.filter((tool) => READ_VERBS.has(toolWords(tool.short).split("_")[0]) && (tool.readOnly === true || (tool.readOnly === undefined && previous?.reads?.includes(toolWords(tool.short))))).map((tool) => toolWords(tool.short)))].sort();
  const present = [...new Set(listed.map((tool) => tool.short))].sort();
  const known = previous?.known ?? [...new Set(present.map(toolWords))].sort();
  const unsorted = server.gateUnclassified
    ? []
    : listed.filter((tool) => !sorted(tool) && !reads.includes(toolWords(tool.short)) && (hold || !known.includes(toolWords(tool.short)))).map((tool) => tool.short);
  // The tools that declared `readOnlyHint` when the connector was accepted: what Vera's own rounds believe (`acceptedHint`). The first
  // look with annotations sets them; one that declares it later is listed until somebody looks. A list without annotations changes nothing.
  const annotated = tools.some((tool) => tool.readOnly !== undefined);
  const declared = annotated
    ? [...new Set(listed.filter((tool) => tool.readOnly === true).map((tool) => toolWords(tool.short)))].sort()
    : previous?.declared;
  // Looked at, but never with annotations (the head's list has none): the first list that has them speaks for the tools known then, and no other.
  const hinted = previous?.hinted ?? (previous === undefined ? declared : declared?.filter((word) => previous.known.includes(word)));
  // Kept apart from the unsorted ones: a known tool goes on running in a chat as before, it is only Vera's rounds that wait for a look.
  const hinting = hinted && !server.gateUnclassified ? [...new Set(listed.filter((tool) => tool.readOnly === true && !hinted.includes(toolWords(tool.short)) && !sorted(tool) && !unsorted.includes(tool.short)).map((tool) => tool.short))].sort() : [];
  return {
    present,
    ...(declared ? { declared } : {}),
    ...(hinted ? { hinted } : {}),
    ...(hinting.length > 0 ? { hinting } : {}),
    known,
    reads,
    matched,
    unmatched,
    checked: rules.map((rule) => rule.id),
    quiet: quiet.map(({ list, rule, asks }) => ({ list, rule, asks })),
    hold,
    unclassified: [...new Set(unsorted)].sort(),
    classified: { ask, read },
  };
}

const union = (...lists) => [...new Set(lists.flatMap((list) => list ?? []))].sort();

/**
 * The entry after somebody looked: what is listed is known, and a rule that matches nothing is not waited for any more. What was known stays
 * known: a list is one account's, and another may list tools this one does not.
 */
export function seen(entry) {
  const quiet = new Set(entry.quiet.map(({ list, rule }) => `${list}:${rule}`));
  return { ...entry, ...(entry.declared ? { hinted: union(entry.hinted, entry.declared) } : {}), hinting: [], known: union(entry.known, entry.present.map(toolWords)), matched: entry.matched.filter((id) => !quiet.has(id)), unmatched: [], quiet: [], hold: false, unclassified: [] };
}

/**
 * Keeps what the servers declared in the lists a round of one person got (`initiative-sources.mjs`, `listedByRound`). One account's list is
 * not the connector's: it adds tools and declarations to the entry and touches nothing the sync and the self check decide (the hold, the rules
 * that match nothing, what is known, the reads accepted). It accepts a declaration only for a tool somebody has looked at; on a connector
 * nothing had looked at, none, and every declaration waits in Settings.
 *
 * @param {{ stateDir: string, tenant: object, listed: Record<string, { name: string, readOnly: boolean }[]> }} args
 */
export function recordListed({ stateDir, tenant, listed }) {
  const state = readWatch(stateDir);
  for (const server of liveServers(tenant).filter(isWatchedServer)) {
    const tools = (listed[server.name] ?? []).map((tool) => ({ ...tool, short: short(tool.name, server.name) }));
    if (tools.length === 0) continue;
    const previous = state.servers[server.name];
    const entry = previous ?? { ...observe(undefined, server, tenant.voices ?? [], listed[server.name]), declared: [], reads: [], hinted: [] };
    const silent = new Set(tools.filter((tool) => !tool.readOnly).map((tool) => toolWords(tool.short)));
    const declared = union((entry.declared ?? []).filter((word) => !silent.has(word)), tools.filter((tool) => tool.readOnly).map((tool) => toolWords(tool.short)));
    const hinted = entry.hinted ?? declared.filter((word) => entry.known?.includes(word));
    const ruled = (name) => entry.classified.ask.some((pattern) => matchesAsking(pattern, name)) || entry.classified.read.some((pattern) => toolPatternToRegex(pattern).test(name));
    const present = union(entry.present, tools.map((tool) => tool.short));
    const hinting = server.gateUnclassified ? [] : present.filter((name) => declared.includes(toolWords(name)) && !hinted.includes(toolWords(name)) && !ruled(name) && !entry.unclassified.includes(name));
    const { hinting: _before, ...kept } = entry;
    state.servers[server.name] = { ...kept, present, declared, hinted, ...(hinting.length > 0 ? { hinting } : {}) };
  }
  writeWatch(stateDir, state);
  return state;
}

/**
 * Whether a server's own `readOnlyHint` on `tool` is one somebody accepted: declared already when the connector was last accepted.
 * Nothing is accepted of a connector no look has seen. The installation's own services change with the product and are believed.
 * @param {ReturnType<typeof readWatch>} state
 */
export function acceptedHint(state, server, tool) {
  if (!isWatchedServer(server)) return true;
  return state.servers[server.name]?.hinted?.includes(toolWords(short(tool, server.name))) === true;
}

/** Whether there is something to look at. */
export const needsLooking = (entry) => entry.quiet.length > 0 || entry.unclassified.length > 0 || (entry.hinting?.length ?? 0) > 0;

/**
 * Folds the tools of the servers that were listed into the file and returns the new state. A connector the tenant no longer has is
 * forgotten; one that was not listed this time is left as it was.
 *
 * @param {{ stateDir: string, tenant: object, listed: Record<string, { name: string, readOnly?: boolean }[]> }} args
 */
export function updateWatch({ stateDir, tenant, listed }) {
  const before = readWatch(stateDir);
  const servers = {};
  for (const server of liveServers(tenant)) {
    if (!isWatchedServer(server)) continue;
    const previous = before.servers[server.name];
    const tools = listed[server.name];
    if (tools?.length) servers[server.name] = observe(previous, server, tenant.voices ?? [], tools);
    else if (previous) servers[server.name] = previous;
  }
  const state = { version: 1, servers };
  writeWatch(stateDir, state);
  return state;
}

/** Marks one connector as looked at. Returns the entry, or undefined when nothing was ever observed of it. */
export function markSeen(stateDir, name) {
  const state = readWatch(stateDir);
  if (!Object.hasOwn(state.servers, name)) return undefined;
  state.servers[name] = seen(state.servers[name]);
  writeWatch(stateDir, state);
  return state.servers[name];
}

const SHOWN = 5;
const some = (names) => (names.length > SHOWN ? `${names.slice(0, SHOWN).join(", ")} and ${names.length - SHOWN} more` : names.join(", "));

/** What there is to look at on the named connectors, as Settings shows it. */
export function changesOf(stateDir, names) {
  const { servers } = readWatch(stateDir);
  let digests = { servers: {} };
  try {
    digests = readDigests(stateDir);
  } catch {
    // Said where the tools are judged; this list is what Settings draws, and it draws the rest.
  }
  return Object.fromEntries(
    names.flatMap((name) => {
      const entry = Object.hasOwn(servers, name) && needsLooking(servers[name]) ? servers[name] : undefined;
      const changed = changedTools(digests, name);
      if (entry === undefined && changed.length === 0) return [];
      return [[name, { quiet: entry?.quiet.map(({ rule }) => rule) ?? [], tools: entry?.unclassified ?? [], ...(entry?.hinting?.length ? { reads: entry.hinting } : {}), ...(changed.length > 0 ? { changed } : {}) }]];
    }),
  );
}

/** One sentence of what there is to look at, for the sync's output and the self check. */
export function summaryOf(entry) {
  const parts = [];
  if (entry.quiet.length > 0) parts.push(`rules that match no tool: ${some(entry.quiet.map(({ list, rule }) => `${rule} (${list})`))}`);
  if (entry.unclassified.length > 0) parts.push(`tools nobody sorted, which ask until somebody looks: ${some(entry.unclassified)}`);
  if (entry.hinting?.length) parts.push(`tools that now declare they only read, which Vera's rounds leave out until somebody looks: ${some(entry.hinting)}`);
  return parts.join("; ");
}
