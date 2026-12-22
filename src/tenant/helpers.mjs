// The helpers a voice hands work to on a model of their own: `browser`, with its browsers' tools only, and `reading`, with the tools the tenant
// file classifies as reads only. Each is a delegated voice derived here, so everything that syncs a voice and everything the head does for a
// delegated one applies to it as it stands. Only the sync reads the expanded tenant: the picker, Settings and the tenant file never hold a helper.
import { isBrowserMount } from "../../guard/gated-tools.mjs";
import { textIn } from "../render/tenant-text.mjs";

const MCP_JOIN = "_mcp_";
/** What the browser helper mounts beside its voice's browser mounts, when the voice does. */
const BESIDE_BROWSER = ["escalation", "workspace"];
/** Workspace tools that are not about files a browser task reads or saves. */
const NOT_FILE_TOOLS = new Set(["workspace_run_mcp_workspace", "workspace_import_mcp_workspace"]);
/** Web research already runs on a model of its own. */
const NOT_READING = new Set(["websearch"]);

/** A server whose tools the tenant file tells apart: only there is a tool known to only read. */
const classifiesReads = (server) => server?.gateUnclassified === true && (server.readTools?.length ?? 0) > 0 && !NOT_READING.has(server.name);

const glob = (pattern) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

/** Whether the tenant file classifies `tool` of `server` as a read: named in `readTools`, and in no list that writes, asks or refuses. */
function isRead(server, tool) {
  const named = (list) => (list ?? []).some((pattern) => glob(pattern).test(tool));
  return classifiesReads(server) && named(server.readTools) && !named(server.writeTools) && !named(server.approval?.ask) && !named(server.approval?.deny);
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
    servers: (voice, tenant) => voice.servers.filter((name) => classifiesReads((tenant.servers ?? []).find((server) => server.name === name))),
    description: (name) => `Reading and gathering for ${name}: it searches and reads mail, documents and records, never writes, and answers with the facts asked for and where each comes from.`,
  },
];

/** The id of the voice `id` is a helper of, when it is one: `voices` are the declared ones. */
export function helperParent(id, voices) {
  if (voices.some((voice) => voice.id === id)) return undefined;
  return voices.find((voice) => HELPERS.some(({ kind }) => id === `${voice.id}-${kind}`))?.id;
}

/** `keys`, the tool keys mounted for `voice`, as the voice is given them: all of them for a voice, the helper's own share for a helper. */
export function helperTools(tenant, voice, keys) {
  if (voice.helperKind === "browser") return keys.filter((key) => !NOT_FILE_TOOLS.has(key));
  if (voice.helperKind !== "reading") return keys;
  return keys.filter((key) => {
    const at = key.lastIndexOf(MCP_JOIN);
    const server = tenant.servers.find((entry) => entry.name === key.slice(at + MCP_JOIN.length));
    return at > 0 && isRead(server, key.slice(0, at));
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
