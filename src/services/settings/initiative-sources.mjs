// What Vera's own check asks the connectors of each voice (docs/develop/head/new-chat.md, "Initiative"): "what is there now", with tools that
// only read, for the head to compare with what it saw before. A probe belongs to a kind of connector (a catalog entry), never to a server's
// name, so any installation's mail, calendar or tracker is covered once it is one the catalog knows.
//
//   GET  /v1/initiative/sources  { voices: [{ id, sources: [{ server, kind, prepare?, tools, pattern? }], visits, servers, memory, web, workspace }] }: the
//                                voices the signed-in person may use and, for each, the probes of the connectors it mounts and the person
//                                reaches, and what a round of it may read: `servers` to ask for their tools, `memory` with the voice's
//                                tags, `web` the web server where the voice has it, `workspace` what the maker may do in the voice's folder
//   POST /v1/initiative/reads    { voice, tools: { <server>: [{ name, readOnly }] } } -> { reads: { <server>: [names] } }: of the tools the
//                                servers list, those a round may call. What a server declared is kept (`listedByRound`, `shared/tool-watch.mjs`)
//
// `toolUse` says, per connector, how many of its tools a round uses and why the others are skipped: Settings shows it.
//
// `visits` are the pages of the daily visit (`known-pages.mjs`): per browser profile the voice mounts, the services it is signed
// in to (or was: `signedIn: false`) that no voice on the profile has a connector of. A profile and service go to one voice, the one
// whose browser it is (the fewest mounts, the general voice last). The address is the table's: the head never decides one.
//
// A tool is offered only when the voice holds it (`deny`, `keep`) and it is known to only read (`isRead`): nothing else is ever named.
// `tools` are candidates, the first one the server lists is called. `pattern` cuts a text answer into items; without it the answer is JSON.
// Pure: no I/O.
import { createHash } from "node:crypto";
import { canUseVoice, normalizeEmail } from "../../tenant/capabilities.mjs";
import { isBrowserMount } from "../../../guard/gated-tools.mjs";
import { LINKS } from "./connector-catalog/chat.mjs";
import { SERVICE_PAGES } from "./known-pages.mjs";
import { serviceByKey } from "./known-services.mjs";
import { catalogEntry, isListedUnsafe, isRead, toolNames } from "../../tenant/helpers.mjs";
import { voiceTags } from "../../tenant/memory-bank.mjs";
import { isLocalService, isOwnService } from "../../tenant/service-servers.mjs";
import { acceptedHint, emptyWatch, isWatchedServer } from "../../shared/tool-watch.mjs";
import { toolWords } from "../../shared/tool-pattern.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { holdsTool } from "./machine-connectors.mjs";

/** `{now}`, `{week}` (seven days on) and `{since}` (two days ago) are filled by the head with instants; `{cloudId}` by `prepare`. */
const PROBES = {
  "google-workspace": [
    {
      kind: "mail",
      tools: [{ tool: "search_gmail_messages", args: { query: "in:inbox newer_than:3d", page_size: 50 } }],
      pattern: "Message ID: (\\w+)",
      // Sender and subject of the new mails, asked only where several voices read the box (`triage.js`). At most 25 a call.
      head: { tool: "get_gmail_messages_content_batch", args: { message_ids: "{ids}", format: "metadata" }, pattern: "Message ID: (\\w+)\\nSubject: (.*)\\nFrom: (.*)" },
    },
    // The whole line of an event, so one that moved counts as new.
    { kind: "calendar", tools: [{ tool: "get_events", args: { time_min: "{now}", time_max: "{week}", max_results: 50 } }], pattern: "^.*\\bID: [^|\\n]+\\| Link:.*$" },
  ],
  // The inbox, not the list of cards: it holds what others did that concerns the person, never their own changes (or Vera's as them).
  // Its answer is TOON, not JSON: an entry is a "-" line, then its id and its time.
  linear: [{ kind: "tracker", tools: [{ tool: "ListInboxNotifications", args: { limit: 50 } }], pattern: "^ *-\\n +id: (\\S+)\\n +createdAt: (\\S+)" }],
  // The three messaging accounts are read chat by chat in the head (`initiative/messaging.js`): `tools` is the listing, `needs`
  // the other reads it takes. None of them moves a read mark or says the person is typing.
  whatsapp: [{ kind: "whatsapp", needs: ["SessionFindAll", "MessageHistory"], tools: [{ tool: "SessionGetChats" }] }],
  telegram: [{ kind: "telegram", needs: ["get_me", "get_history"], tools: [{ tool: "list_chats" }] }],
  slack: [{ kind: "slack", needs: ["slack_read_channel", "slack_read_thread"], tools: [{ tool: "slack_search_public_and_private" }] }],
  // The v2 server: its resources name `cloudId` beside each product's `id` ("jira"), and its search takes `view` and `fields`.
  atlassian: [
    {
      kind: "tracker",
      prepare: { tool: "getAccessibleAtlassianResources", args: {}, pattern: "\"(?:cloudId|id)\"\\s*:\\s*\"([0-9a-f]{8}-[0-9a-f-]{27})\"", as: "cloudId" },
      tools: [{ tool: "searchJiraIssuesUsingJql", args: { cloudId: "{cloudId}", jql: "updated >= -2d ORDER BY updated DESC", view: "full", fields: ["summary", "updated", "created"] } }],
    },
  ],
};

/**
 * Which account `server` reads, as the file tells it: its address (or command), its hosted account, the account it says it acts
 * as and the credential it uses. Never its name: two entries may be one mailbox cut down for two voices. Hashed: the head only
 * compares them.
 */
function accountOf(server) {
  const at = server.transport?.url ?? [server.transport?.command, server.transport?.args, server.transport?.env];
  return createHash("sha256").update(JSON.stringify([at, server.hosted?.account, server.identity, server.auth?.ref])).digest("base64url").slice(0, 16);
}

/**
 * The probes of `server` for one voice, the tools it may not use left out.
 * @param {object} tenant
 * @param {object} voice
 * @param {object} server
 */
function probesOf(tenant, voice, server) {
  const entry = catalogEntry(server, tenant);
  if (server.memory !== undefined || !entry) return [];
  const may = (tool) => held(voice, server, tool) && isRead(server, tool, tenant);
  return (PROBES[entry.id] ?? []).flatMap((probe) => {
    const tools = probe.tools.filter(({ tool }) => may(tool));
    if (tools.length === 0 || (probe.prepare && !may(probe.prepare.tool)) || !(probe.needs ?? []).every(may)) return [];
    const { head, needs: _needs, ...rest } = probe;
    return [{ server: server.name, account: accountOf(server), ...rest, ...(head && may(head.tool) ? { head } : {}), tools }];
  });
}

/** The server a voice reads the web through: a round asks it for `web_search` and `web_fetch`, its own tools aside. */
const WEB = "websearch";

/** Whether the voice's lists hold `tool`: kept under any of its names where it has a list to keep, else denied under none of them. */
export function held(voice, server, tool) {
  const keep = voice.keep?.[server.name] ?? null;
  const connector = { name: server.name, voices: [{ deny: voice.deny?.[server.name] ?? [], keep }] };
  const may = (name) => holdsTool(connector, name);
  return keep === null ? toolNames(server, tool).every(may) : toolNames(server, tool).some(may);
}

/** What a round's maker may do in the voice's own folder: write files, and run code offline. */
function makerOf(voice, mounted) {
  const workspace = mounted.find((server) => server.name === "workspace");
  const may = (tool) => held(voice, workspace, tool) && !isListedUnsafe(workspace, tool);
  if (!workspace || !may("workspace_write")) return null;
  return { run: may("workspace_run"), read: may("workspace_read") };
}

/** The voices the person may use, each with the servers it mounts that they reach. */
function reachedVoices(tenant, email, connectors) {
  const servers = new Map((tenant.servers ?? []).map((server) => [server.name, server]));
  return (tenant.voices ?? [])
    .filter((voice) => voice?.id && canUseVoice(tenant, email, voice.id))
    .map((voice) => ({
      voice,
      mounted: (voice.servers ?? []).flatMap((name) => (servers.has(name) && canReachServer(tenant, { email, connectors }, name) ? [servers.get(name)] : [])),
    }));
}

/**
 * A public search or fetch service rather than the person's own data: what a round asks it leaves for a third party, so it is left out.
 * The catalog names the ones it knows; a remote server that takes no sign-in can hold nothing of anybody's.
 */
const isPublicService = (server, tenant) =>
  catalogEntry(server, tenant)?.publicService === true || (server.auth?.kind === "none" && server.hosted === undefined && !isOwnService(server) && !isLocalService(server));

/** A server whose tools a round may be offered: no memory (recall is its own, tagged), no web, no browser and no public service. */
const readable = (tenant) => (server) => server.memory === undefined && server.name !== WEB && !isBrowserMount(server.name) && !isPublicService(server, tenant);

/** Whether one of the voice's servers is a connector of the service a page is of. */
const connects = (tenant, page, mounted) =>
  mounted.some((server) => !isBrowserMount(server.name)
    && [server.name, catalogEntry(server, tenant)?.id, server.transport?.url, ...(server.transport?.args ?? [])].some((said) => said && page.connector.test(String(said))));

/**
 * The visits of each voice the person may use, by voice id. A profile and service go to the voice whose browser it is: of those
 * that mount the profile, the one with the fewest mounts, and the general voice (the one new chats start on) only where no other
 * mounts it. None where any of them holds a connector of the service: what a page would show is already read, or is an account
 * another voice has.
 */
function visitsOf(tenant, reached, signIns) {
  const profiles = new Map();
  for (const { voice, mounted } of reached) {
    for (const server of mounted) {
      if (!isBrowserMount(server.name) || !Object.hasOwn(signIns, server.name)) continue;
      const { profile, items } = signIns[server.name];
      const found = profiles.get(profile) ?? { items, holders: new Map() };
      if (!found.holders.has(voice.id)) found.holders.set(voice.id, { voice, mounted, server: server.name });
      profiles.set(profile, found);
    }
  }
  const general = (reached.find(({ voice }) => voice.softDefault) ?? reached[0])?.voice.id;
  const visits = new Map();
  for (const [profile, { items, holders }] of profiles) {
    const all = [...holders.values()];
    const others = all.filter(({ voice }) => voice.id !== general);
    // A stable sort, so voices with as many mounts keep the file's order.
    const [owner] = [...(others.length > 0 ? others : all)].sort((a, b) => a.mounted.length - b.mounted.length);
    for (const [service, page] of Object.entries(SERVICE_PAGES)) {
      if (all.some(({ mounted }) => connects(tenant, page, mounted))) continue;
      const signIn = items.find((item) => item.key === service);
      visits.set(owner.voice.id, [...(visits.get(owner.voice.id) ?? []), {
        key: `${profile}|${service}`,
        service,
        name: serviceByKey(service).name,
        server: owner.server,
        profile,
        start: page.start,
        hosts: page.hosts,
        what: page.what,
        signedIn: signIn !== undefined,
        // Changes when the person signs in again: the session's end and when it was first seen.
        ...(signIn ? { stamp: `${signIn.since ?? ""}|${signIn.expiresAt ?? ""}` } : {}),
      }]);
    }
  }
  return visits;
}

/**
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 * @param {Record<string, { profile: string, items: object[] }>} [signIns] by browser mount (`browsers.signInsByMount`)
 */
export function initiativeSources(tenant, caller, signIns = {}) {
  const reached = reachedVoices(tenant, normalizeEmail(caller?.email), caller?.connectors);
  const visits = visitsOf(tenant, reached, signIns);
  const voices = reached.map(({ voice, mounted }) => ({
    id: voice.id,
    sources: mounted.flatMap((server) => probesOf(tenant, voice, server)),
    visits: visits.get(voice.id) ?? [],
    servers: mounted.filter(readable(tenant)).map((server) => server.name),
    memory: mounted
      .filter((server) => server.memory !== undefined && held(voice, server, "recall"))
      .map((server) => ({ server: server.name, tags: voiceTags(tenant, voice.id) ?? [] })),
    web: mounted.some((server) => server.name === WEB) ? WEB : null,
    workspace: makerOf(voice, mounted),
  }));
  return { voices };
}

/**
 * The lists of a `reads` request that are kept: those of the connectors the named voice mounts and the caller reaches, whole as the head got them.
 * A list is kept so that what a server declares is known for a connector only the head can list (a person's own sign-in).
 * @returns {Record<string, { name: string, readOnly: boolean }[]>}
 */
export function listedByRound(tenant, caller, body) {
  const found = reachedVoices(tenant, normalizeEmail(caller?.email), caller?.connectors).find(({ voice }) => voice.id === body?.voice);
  return Object.fromEntries(
    (found?.mounted.filter(readable(tenant)) ?? []).flatMap((server) => {
      const listed = body.tools?.[server.name];
      if (!Array.isArray(listed)) return [];
      return [[server.name, listed.filter((tool) => typeof tool?.name === "string").map(({ name, readOnly }) => ({ name, readOnly: readOnly === true }))]];
    }),
  );
}

/**
 * How many of a connector's tools Vera's rounds use, and why each of the others is skipped, from what was last listed of it (`entry` of the tool watch).
 * A round uses a tool some voice holds that is known to only read (`initiativeReads`).
 *
 * @returns {{ public: true } | { listed: false } | { used: number, writes: number, unheld: number, undeclared: number, unaccepted: number }}
 */
function useOf(tenant, server, entry, watch) {
  if (isPublicService(server, tenant)) return { public: true };
  if (!entry?.present?.length) return { listed: false };
  const voices = (tenant.voices ?? []).filter((voice) => (voice.servers ?? []).includes(server.name));
  const count = { used: 0, writes: 0, unheld: 0, undeclared: 0, unaccepted: 0 };
  for (const name of entry.present) {
    if (isListedUnsafe(server, name)) count.writes += 1;
    else if (!voices.some((voice) => held(voice, server, name))) count.unheld += 1;
    else if (isRead(server, name, tenant)) count.used += 1;
    else if (!entry.declared?.includes(toolWords(name))) count.undeclared += 1;
    else if (acceptedHint(watch, server, name)) count.used += 1;
    else count.unaccepted += 1;
  }
  return count;
}

/** `useOf` for every connector among `servers`: the product's own services, memory and browsers are not connectors. */
export function toolUse(tenant, servers, watch = emptyWatch()) {
  return Object.fromEntries(
    servers
      .filter((server) => isWatchedServer(server) && server.memory === undefined && server.name !== WEB && !isOwnService(server))
      .map((server) => [server.name, useOf(tenant, server, watch.servers[server.name], watch)]),
  );
}

/** A tool that answers a link to a file anyone holding it can open: a round, which nobody watches, is given none. */
export const linksFiles = (server, tool) => LINKS.includes(tool) || toolNames(server, tool).some((name) => (server.fileLinkTools ?? []).includes(name));

/**
 * Whether `tool` of `server` is known to only read: the catalog or the tenant file classifies it as a read, or the server declared
 * `readOnlyHint` (`readOnly`) and somebody accepted it (`shared/tool-watch.mjs`). Never one the file lists as a write, that asks
 * or is refused, or that answers a link to a file anyone can open. A name alone is never evidence.
 */
export const knownRead = (tenant, server, tool, readOnly, watch) =>
  !isListedUnsafe(server, tool) && !linksFiles(server, tool) && (isRead(server, tool, tenant) || (readOnly === true && acceptedHint(watch, server, tool)));

/**
 * Of the tools a voice's servers list, those a round may call: the ones the voice holds that are known to only read (`knownRead`).
 * @param {object} tenant
 * @param {{ email?: string }} caller
 * @param {{ voice?: string, tools?: Record<string, { name?: string, readOnly?: boolean }[]> }} body
 */
export function initiativeReads(tenant, caller, body, watch = emptyWatch()) {
  const found = reachedVoices(tenant, normalizeEmail(caller?.email), caller?.connectors).find(({ voice }) => voice.id === body?.voice);
  const reads = {};
  for (const server of found?.mounted.filter(readable(tenant)) ?? []) {
    const listed = body.tools?.[server.name];
    if (!Array.isArray(listed)) continue;
    reads[server.name] = listed
      .filter(({ name, readOnly } = {}) => typeof name === "string" && held(found.voice, server, name) && knownRead(tenant, server, name, readOnly, watch))
      .map(({ name }) => name);
  }
  return { reads };
}
