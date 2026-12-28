// The helpers a voice hands work to on a model of their own: `browser`, with its browsers' tools only, `reading`, with the tools known to
// only read (the tenant file's classification, else the connector catalog's), and `desktop`, with the desktop tools and the workspace's file ones, so that
// readings and pictures of a desktop stay out of the main chat. Each is a delegated voice derived here, so everything that syncs a voice and everything the head does for a
// delegated one applies to it as it stands. Only the sync reads the expanded tenant: the picker, Settings and the tenant file never hold a helper.
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { textIn } from "../render/tenant-text.mjs";
import { ENTRIES } from "../services/settings/connector-catalog/entries.mjs";
import { isDesktopService } from "./service-servers.mjs";

const MCP_JOIN = "_mcp_";
/** What the browser helper mounts beside its voice's browser mounts, when the voice does. */
const BESIDE_BROWSER = ["escalation", "workspace"];
/** Workspace tools that are not about files a browser or desktop task reads or saves: a script is the voice's own to run. */
const NOT_FILE_TOOLS = new Set(["workspace_run_mcp_workspace", "workspace_import_mcp_workspace"]);
/** Web research already runs on a model of its own. */
const NOT_READING = new Set(["websearch"]);

const sameAddress = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * The catalog's connector `server` is, by what it connects to and never by its name: the hosted kind it declares (or that another mount of the
 * same address declares), or the vendor's address.
 */
export function catalogEntry(server, tenant) {
  const url = server.transport?.url;
  const kind = server.hosted?.kind ?? (tenant.servers ?? []).find((other) => other.hosted !== undefined && sameAddress(other.transport?.url, url))?.hosted.kind;
  return ENTRIES.find((entry) => (kind === undefined ? sameAddress(entry.url, url) : entry.auth.hosted === kind));
}

/**
 * The names and globs of `server`'s tools that only read: the tenant file's own where it classifies the server, else the catalog's for a connector
 * it knows. None for a memory server (recall is the voice's own to do) and for web research (which already runs on a model of its own).
 */
function readsOf(server, tenant) {
  if (server === undefined || server.memory !== undefined || NOT_READING.has(server.name)) return [];
  if (server.gateUnclassified === true) return server.readTools ?? [];
  return catalogEntry(server, tenant)?.readTools ?? [];
}

const serverNamed = (tenant, name) => (tenant.servers ?? []).find((server) => server.name === name);

const glob = (pattern) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

const namedIn = (tool, list) => (list ?? []).some((pattern) => glob(pattern).test(tool));

/** The names a list may give one tool: as the server lists it, and as the head keys it, without the server's own name in front (`run` of `workspace_run`). */
export const toolNames = (server, tool) => (tool.startsWith(`${server.name}_`) ? [tool, tool.slice(server.name.length + 1)] : [tool, `${server.name}_${tool}`]);

/** Whether the tenant file lists `tool` of `server` as one that writes, asks or is refused, by any of its names. */
export const isListedUnsafe = (server, tool) =>
  toolNames(server, tool).some((name) => [server.writeTools, server.approval?.ask, server.approval?.deny].some((list) => namedIn(name, list)));

/** Whether `tool` of `server` only reads: among its reads, and in no list that writes, asks or refuses. */
export function isRead(server, tool, tenant) {
  return namedIn(tool, readsOf(server, tenant)) && !isListedUnsafe(server, tool);
}

/** One entry per kind of helper: the switch, the routed model, and what of a voice's servers it takes. */
export const HELPERS = [
  {
    kind: "browser",
    feature: "browserHelper",
    routing: "browserAgent",
    servers: (voice) => {
      const mounts = voice.servers.filter(isBrowserMount);
      return mounts.length === 0 ? [] : voice.servers.filter((name) => mounts.includes(name) || BESIDE_BROWSER.includes(name));
    },
    description: (name) => `Browser work for ${name}. Give it the whole task: it opens, reads and acts on the pages, and answers with what it found or did and the pages it relied on.`,
  },
  {
    kind: "reading",
    feature: "readingHelper",
    routing: "readingAgent",
    servers: (voice, tenant) => voice.servers.filter((name) => readsOf(serverNamed(tenant, name), tenant).length > 0),
    description: (name) => `Reading and gathering for ${name}: it searches and reads mail, documents and records, never writes, and answers with the facts asked for and where each comes from.`,
  },
  {
    kind: "desktop",
    feature: "desktop",
    /** Experimental: an installation that has not turned it on sees no row for its model either. */
    hiddenWhenOff: true,
    routing: "desktopAgent",
    servers: (voice, tenant) => {
      const mounts = voice.servers.filter((name) => isDesktopService(serverNamed(tenant, name)));
      return mounts.length === 0 ? [] : voice.servers.filter((name) => mounts.includes(name) || name === "workspace");
    },
    description: (name) => `Work in LibreOffice for ${name}: give it the whole task with the file and whether to change it. It opens a throwaway desktop, does it, saves and answers with what it did and where the result is.`,
  },
];

/** The id of the voice `id` is a helper of, when it is one: `voices` are the declared ones. */
export function helperParent(id, voices) {
  if (voices.some((voice) => voice.id === id)) return undefined;
  return voices.find((voice) => HELPERS.some(({ kind }) => id === `${voice.id}-${kind}`))?.id;
}

/** `keys`, the tool keys mounted for `voice`, as the voice is given them: all of them for a voice, the helper's own share for a helper. */
export function helperTools(tenant, voice, keys) {
  if (voice.helperKind === "browser" || voice.helperKind === "desktop") return keys.filter((key) => !NOT_FILE_TOOLS.has(key));
  if (voice.helperKind !== "reading") return keys;
  return keys.filter((key) => {
    const at = key.lastIndexOf(MCP_JOIN);
    const server = serverNamed(tenant, key.slice(at + MCP_JOIN.length));
    return at > 0 && server !== undefined && isRead(server, key.slice(0, at), tenant);
  });
}

/**
 * `tenant` with its helpers after its voices: a voice gains `helpers` (their kinds) and `helperOnly` when it delegated to no one before, a helper
 * carries `helperOf` and `helperKind`. A kind is left out when its switch is off, no model was found for its job, or a voice has nothing for it.
 * `tenant` itself when there is no helper at all.
 */
export function withHelpers(tenant) {
  const taken = new Set(tenant.voices.map((voice) => voice.id));
  const helpers = [];
  const voices = tenant.voices.map((voice) => {
    const own = [];
    for (const kind of HELPERS) {
      const model = tenant.models?.routing?.[kind.routing];
      const id = `${voice.id}-${kind.kind}`;
      if (tenant.features?.[kind.feature] === false || model === undefined || taken.has(id)) continue;
      const servers = kind.servers(voice, tenant);
      if (servers.length === 0) continue;
      const only = (map) => Object.fromEntries(Object.entries(map).filter(([name]) => servers.includes(name)));
      const name = textIn(tenant, voice.label);
      own.push({
        ...voice,
        id,
        helperOf: voice.id,
        helperKind: kind.kind,
        label: `${name} · ${kind.kind}`,
        description: kind.description(name),
        model,
        effort: tenant.models?.efforts?.[kind.kind],
        delegatedModel: undefined,
        softDefault: undefined,
        subagents: undefined,
        asks: false,
        servers,
        deny: only(voice.deny),
        keep: only(voice.keep),
        eager: voice.eager.filter((key) => servers.some((server) => key.endsWith(`${MCP_JOIN}${server}`))),
      });
    }
    if (own.length === 0) return voice;
    helpers.push(...own);
    return {
      ...voice,
      helpers: own.map((helper) => helper.helperKind),
      ...(voice.subagents ? {} : { helperOnly: true }),
      subagents: { allowSelf: voice.subagents?.allowSelf ?? false, childVoices: [...(voice.subagents?.childVoices ?? []), ...own.map((helper) => helper.id)] },
    };
  });
  return helpers.length === 0 ? tenant : { ...tenant, voices: [...voices, ...helpers] };
}

/**
 * `tenant`, expanded by `withHelpers`, without the helpers `empty` names by id (those that came out with no tool) and with no trace of them in their
 * voices: no delegation, no line in the prompt.
 */
export function withoutHelpers(tenant, empty) {
  if (empty.size === 0) return tenant;
  const voices = tenant.voices.flatMap((voice) => {
    if (empty.has(voice.id)) return [];
    if (!voice.helpers?.some((kind) => empty.has(`${voice.id}-${kind}`))) return [voice];
    const { helpers, helperOnly, subagents, ...rest } = voice;
    const kept = helpers.filter((kind) => !empty.has(`${voice.id}-${kind}`));
    const childVoices = subagents.childVoices.filter((id) => !empty.has(id));
    return [{ ...rest, ...(kept.length > 0 ? { helpers: kept } : {}), ...(childVoices.length > 0 ? { helperOnly, subagents: { ...subagents, childVoices } } : {}) }];
  });
  return { ...tenant, voices };
}
