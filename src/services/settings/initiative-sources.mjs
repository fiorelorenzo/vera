// What Vera's own check asks the connectors of each voice (docs/head/new-chat.md, "Initiative"): "what is there now", with tools that
// only read, for the head to compare with what it saw before. A probe belongs to a kind of connector (a catalog entry), never to a server's
// name, so any installation's mail, calendar or tracker is covered once it is one the catalog knows.
//
//   GET /v1/initiative/sources   { voices: [{ id, sources: [{ server, kind, prepare?, tools, pattern? }] }] }: the voices the signed-in
//                                person may use and, for each, the probes of the connectors it mounts and the person reaches
//
// A tool is offered only when the voice holds it (`deny`, `keep`) and it is known to only read (`isRead`): nothing else is ever named.
// `tools` are candidates, the first one the server lists is called. `pattern` cuts a text answer into items; without it the answer is JSON.
// Pure: no I/O.
import { canUseVoice, normalizeEmail } from "../../tenant/capabilities.mjs";
import { catalogEntry, isRead } from "../../tenant/helpers.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { holdsTool } from "./machine-connectors.mjs";

/** `{now}`, `{week}` (seven days on) and `{since}` (two days ago) are filled by the head with instants; `{cloudId}` by `prepare`. */
const PROBES = {
  "google-workspace": [
    { kind: "mail", tools: [{ tool: "search_gmail_messages", args: { query: "in:inbox newer_than:3d", page_size: 50 } }], pattern: "Message ID: (\\w+)" },
    // The whole line of an event, so one that moved counts as new.
    { kind: "calendar", tools: [{ tool: "get_events", args: { time_min: "{now}", time_max: "{week}", max_results: 50 } }], pattern: "^.*\\bID: [^|\\n]+\\| Link:.*$" },
  ],
  // The inbox, not the list of cards: it holds what others did that concerns the person, never their own changes (or Vera's as them).
  // Its answer is TOON, not JSON: an entry is a "-" line, then its id and its time.
  linear: [{ kind: "tracker", tools: [{ tool: "ListInboxNotifications", args: { limit: 50 } }], pattern: "^ *-\\n +id: (\\S+)\\n +createdAt: (\\S+)" }],
  atlassian: [
    {
      kind: "tracker",
      prepare: { tool: "getAccessibleAtlassianResources", args: {}, pattern: "\"id\"\\s*:\\s*\"([^\"]+)\"", as: "cloudId" },
      tools: [{ tool: "searchJiraIssuesUsingJql", args: { cloudId: "{cloudId}", jql: "updated >= -2d ORDER BY updated DESC", fields: ["updated"], maxResults: 50 } }],
    },
  ],
};

/**
 * The probes of `server` for one voice, the tools it may not use left out.
 * @param {object} tenant
 * @param {object} voice
 * @param {object} server
 */
function probesOf(tenant, voice, server) {
  const entry = catalogEntry(server, tenant);
  if (server.memory !== undefined || !entry) return [];
  const held = { name: server.name, voices: [{ deny: voice.deny?.[server.name] ?? [], keep: voice.keep?.[server.name] ?? null }] };
  const may = (tool) => holdsTool(held, tool) && isRead(server, tool, tenant);
  return (PROBES[entry.id] ?? []).flatMap((probe) => {
    const tools = probe.tools.filter(({ tool }) => may(tool));
    if (tools.length === 0 || (probe.prepare && !may(probe.prepare.tool))) return [];
    return [{ server: server.name, ...probe, tools }];
  });
}

/**
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 */
export function initiativeSources(tenant, caller) {
  const email = normalizeEmail(caller?.email);
  const servers = new Map((tenant.servers ?? []).map((server) => [server.name, server]));
  const voices = (tenant.voices ?? [])
    .filter((voice) => voice?.id && canUseVoice(tenant, email, voice.id))
    .map((voice) => ({
      id: voice.id,
      sources: (voice.servers ?? []).flatMap((name) => {
        const server = servers.get(name);
        return server && canReachServer(tenant, { email }, name) ? probesOf(tenant, voice, server) : [];
      }),
    }));
  return { voices };
}
