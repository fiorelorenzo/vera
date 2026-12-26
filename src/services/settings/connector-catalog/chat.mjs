// What runs without a card in a chat on a connector the product knows, where the tenant file gates the unsorted (`gateUnclassified`).
// The rule is the owner's: a yes is asked before a payment, a deletion that cannot be undone, publishing or going live, and writing to
// another person in the person's name. What reads or can be undone runs. It is read at render time, so an installation gets it without
// editing its file, and the file's own `writeTools`, `approval`, `readCalls` and `askCalls` always win.
//
// Three things, per connector:
//   free     tools whose every call runs: the entry's reads, and of `levels.mjs` the `read` and `write` tools
//   calls    a tool that both reads and writes, judged by its arguments (the head's `readCalls`): a call that matches no rule asks
//   except   what the server's own `readOnlyHint` is not believed about (`toolApproval.hints`): the head runs any other tool of the
//            connector that says it only reads
// A tool in none of these asks, as before.
//
// Pure: no I/O.
import { matchesAsking } from "../../../shared/tool-pattern.mjs";
import { entryOf } from "../tool-levels.mjs";
import { CATALOG_LEVELS } from "./levels.mjs";

const names = (text) => text.trim().split(/\s+/);
const is = (argument, ...oneOf) => ({ argument, oneOf });
const matches = (argument, pattern) => ({ argument, pattern });
const absent = (...given) => given.map((argument) => ({ argument, absent: true }));
/** `{ <tool>: [rule, ...] }` to the flat list a tenant file and the head write. */
const rules = (calls) => Object.entries(calls).flatMap(([tool, when]) => when.map((conditions) => ({ tool, when: conditions })));

/** A request of the Wix REST API that only reads: any GET, and a POST to an endpoint that queries. A `${...}` can stand in the query string alone of a POST. */
const WIX_READS = [
  [is("method", "GET", "HEAD"), matches("url", "^https://(www\\.)?wixapis\\.com/[\\s\\S]*$")],
  [is("method", "POST"), matches("url", "^https://(www\\.)?wixapis\\.com/[A-Za-z0-9_./-]*/(query|search|count|aggregate)(\\?[\\s\\S]*)?$")],
];

/** Wix's server (`mcp.wix.com`): not a catalog entry, since a person adds it by its address, but known. */
const WIX = {
  free: names(`
    WixREADME SearchWixRESTDocumentation SearchWixSDKDocumentation SearchWixWDSDocumentation SearchWixCLIDocumentation SearchWixHeadlessDocumentation
    SearchBuildAppsDocumentation SearchDevelopmentDocumentation SearchWixHelpCenter SearchWixAPISpec ReadFullDocsArticle ReadFullDocsMethodSchema
    BrowseWixRESTDocsMenu ListWixSites GetSiteContext CheckDomainAvailability GetSuggestedDomains SearchSiteTemplates pullSiteCreationJob`),
  calls: {
    CallWixSiteAPI: WIX_READS,
    ManageWixSite: WIX_READS,
    ExecuteWixAPI: [[{ argument: "code", script: { client: "wix.request", reads: WIX_READS } }, ...absent("hasMutations")]],
  },
};

const fileByType = [
  absent("fileUrl", "mime_type", "content_mime_type"),
  /* A spreadsheet's cell can hold a formula that sends what it reads, so only a kind that is no sheet runs. */
  [...absent("fileUrl", "content_mime_type"), matches("mime_type", "^(text/plain|text/markdown|application/pdf|image/(png|jpeg)|application/vnd\\.google-apps\\.(document|presentation))$")],
];
/** A block that declines invitations answers other people. */
const timeBlock = [[is("action", "list")], [is("action", "create"), is("auto_decline_mode", "declineNone")]];
/** Editing a part of a document; taking one away is not undone by a call. */
const editOnly = [[is("action", "create", "update", "rename", "move", "add", "populate")]];

/** What the arguments decide, per catalog entry. */
const CHAT = {
  "google-workspace": {
    free: names("copy_drive_file create_drive_folder export_doc_to_pdf insert_doc_image"),
    calls: {
      create_drive_file: fileByType,
      draft_gmail_message: [absent("attachments")],
      import_to_google_doc: [absent("file_url", "fileUrl")],
      import_to_google_slides: [absent("file_url", "fileUrl")],
      /* Moving a file into a folder shares it with that folder's people; the trash gives a file back. */
      update_drive_file: [absent("add_parents", "remove_parents", "writers_can_share", "copy_requires_writer_permission", "content", "file_url", "fileUrl", "base64_content")],
      /* An event with guests writes to them; the guests of an existing one are not in the arguments. */
      manage_event: [[is("action", "create"), ...absent("attendees")]],
      manage_focus_time: timeBlock,
      manage_out_of_office: timeBlock,
      manage_gmail_label: [[is("action", "create", "update")]],
      manage_doc_tab: editOnly,
      manage_sheet_tab: editOnly,
      manage_named_range: editOnly,
      manage_conditional_formatting: editOnly,
    },
  },
  linear: {
    /* A card change runs, assignee included. Handing one to an agent starts a run, sharing it or tying it to a Slack thread reaches others. */
    calls: Object.fromEntries(["CreateIssue", "UpdateIssue", "BulkUpdateIssue"].map((tool) => [tool, [absent("delegate", "sharedWith", "shouldSyncSlackThread", "synced")]])),
  },
  atlassian: { free: names("createJiraIssue editJiraIssue transitionJiraIssue") },
};

/** A workspace deletion goes to a trash the person restores from, so no list makes it ask. */
export const WORKSPACE_TRASH = "delete";

/** What the product knows of `server`, or undefined: `{ free, calls, except }`. */
function knownOf(server) {
  let host;
  try {
    host = new URL(server.transport?.url).host;
  } catch {
    host = undefined;
  }
  if (host === "mcp.wix.com") return { free: WIX.free, calls: WIX.calls, except: [] };
  const entry = entryOf(server);
  if (entry === undefined) return undefined;
  const levels = CATALOG_LEVELS[entry.id] ?? {};
  const chat = CHAT[entry.id] ?? {};
  const calls = chat.calls ?? {};
  /* A tool whose arguments decide from outside is free here only when this file says so; Linear's card writes are plain writes in a chat. */
  const decided = entry.id === "linear" ? new Set(Object.keys(calls)) : new Set(Object.keys(levels.calls ?? {}));
  const free = [...entry.readTools, ...[...(levels.read ?? []), ...(levels.write ?? [])].filter((tool) => !decided.has(tool)), ...(chat.free ?? [])];
  return { free: [...new Set(free)], calls, except: [...(levels.send ?? []), ...(levels.never ?? []), ...decided] };
}

/** Whether the tenant file says something of the tool itself: then the file is what counts. */
const spokenFor = (server, tool) =>
  [...server.writeTools, ...server.approval.ask, ...server.approval.deny].some((rule) => matchesAsking(rule, tool)) ||
  [...(server.readCalls ?? []), ...(server.askCalls ?? [])].some((call) => call.tool === tool);

/**
 * A gated server with what the product knows of its connector added to its reads; any other server as it is.
 * `hintsExcept` is set when the server's own `readOnlyHint` is believed: the tools it is not believed about.
 */
export function withChatRules(server) {
  if (server.gateUnclassified !== true) return server;
  const known = knownOf(server);
  if (known === undefined) return server;
  const free = known.free.filter((tool) => !spokenFor(server, tool));
  const calls = Object.fromEntries(Object.entries(known.calls).filter(([tool]) => !spokenFor(server, tool) && !server.readTools.includes(tool)));
  return {
    ...server,
    readTools: [...new Set([...server.readTools, ...free])],
    readCalls: [...(server.readCalls ?? []), ...rules(calls)],
    hintsExcept: [...new Set([...known.except, ...Object.keys(known.calls), ...[...(server.readCalls ?? []), ...(server.askCalls ?? [])].map((call) => call.tool)])],
  };
}
