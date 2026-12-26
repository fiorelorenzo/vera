// What runs without a card in a chat on a connector the product knows, where the tenant file gates the unsorted (`gateUnclassified`).
// The rule is the owner's: a yes is asked before a payment, a deletion that cannot be undone, publishing or going live, and writing to
// another person in the person's name. What reads or can be undone runs. It is read at render time, so an installation gets it without
// editing its file, and what the file says (`writeTools`, `approval`, `readCalls`, `askCalls`, a read it left out) always wins.
//
// It is written to `toolApproval.chat`, which the chat alone reads: MCP App views, connected machines and checks are not opened by it.
//
//   reads        tools that only read
//   readCalls    calls that only read, of a tool that also writes
//   writeCalls   calls that change what can be undone; the head receipts them
//   hints        connectors whose `readOnlyHint` is believed, for tools the changed-tool watch already knows
//
// A call rule is closed: every argument the call gives is one the rule names, with a value it accepts, or the call asks.
//
// Pure: no I/O.
import { matchesAsking, toolPatternToRegex } from "../../../shared/tool-pattern.mjs";
import { entryOf } from "../tool-levels.mjs";
import { CATALOG_LEVELS } from "./levels.mjs";

const names = (text) => text.split(/\s+/).filter(Boolean);
const is = (argument, ...oneOf) => ({ argument, oneOf });
const matches = (argument, pattern) => ({ argument, pattern });
const any = (...given) => given.map((argument) => ({ argument, any: true }));
/** One call rule: the tools it is of, the arguments that must hold, the ones that may be given, and those that may be any plain text. */
const rule = (tools, { when = [], optional = [], plain = "" }) => ({ tools: Array.isArray(tools) ? tools : [tools], when, optional, plain: typeof plain === "string" ? names(plain) : plain });

/** A request of the Wix REST API that only reads: any GET, and a POST to an endpoint that queries. A `${...}` can stand in the query string alone of a POST. */
const WIX_REQUESTS = [
  [is("method", "GET", "HEAD"), matches("url", "^https://(www\\.)?wixapis\\.com/[\\s\\S]*$")],
  [is("method", "POST"), matches("url", "^https://(www\\.)?wixapis\\.com/[A-Za-z0-9_./-]*/(query|search|count|aggregate)(\\?[\\s\\S]*)?$")],
];

/** Wix's server (`mcp.wix.com`): not a catalog entry, since a person adds it by its address, but known. */
const WIX_READS = names(`
  WixREADME SearchWixRESTDocumentation SearchWixSDKDocumentation SearchWixWDSDocumentation SearchWixCLIDocumentation SearchWixHeadlessDocumentation
  SearchBuildAppsDocumentation SearchDevelopmentDocumentation SearchWixHelpCenter SearchWixAPISpec ReadFullDocsArticle ReadFullDocsMethodSchema
  BrowseWixRESTDocsMenu ListWixSites GetSiteContext CheckDomainAvailability GetSuggestedDomains SearchSiteTemplates pullSiteCreationJob`);
const WIX_READ_CALLS = [
  rule(["CallWixSiteAPI", "ManageWixSite"], {
    when: WIX_REQUESTS[0],
    optional: any("siteId", "body", "reason", "whyNotExecuteWixAPI", "sourceDocUrl"),
  }),
  rule(["CallWixSiteAPI", "ManageWixSite"], {
    when: WIX_REQUESTS[1],
    optional: any("siteId", "body", "reason", "whyNotExecuteWixAPI", "sourceDocUrl"),
  }),
  rule("ExecuteWixAPI", { when: [{ argument: "code", script: { client: "wix.request", reads: WIX_REQUESTS } }], optional: any("siteId", "reason", "sourceDocUrls") }),
];

/* Google. A folder of one's own is no folder at all or `root`, a calendar of one's own is the primary one; nothing is fetched from an address or read from a file of the server. */
const account = any("user_google_email");
const ownFolder = (argument) => [is(argument, "root"), ...account];
const ownCalendar = [is("calendar_id", "primary"), ...account];
const EVENT = "start_time end_time summary description timezone recurrence";
const NOT_A_SHEET = "^(text/plain|text/markdown|application/pdf|image/(png|jpeg)|application/vnd\\.google-apps\\.(document|presentation))$";
const google = (tool, plain, { when = [], optional = account } = {}) => rule(tool, { when, optional, plain });

const GOOGLE_READ_CALLS = [google(["manage_focus_time", "manage_out_of_office"], "time_min time_max max_results", { when: [is("action", "list")], optional: ownCalendar })];

const GOOGLE_WRITE_CALLS = [
  google("modify_gmail_message_labels", "message_id add_label_ids remove_label_ids"),
  google("batch_modify_gmail_message_labels", "message_ids add_label_ids remove_label_ids"),
  /* A draft is sent to nobody, so its recipients are only written down; an image in it would be fetched when it is looked at. */
  google("draft_gmail_message", "subject body from_name thread_id include_signature", {
    optional: [is("body_format", "plain"), ...any("to", "cc", "bcc", "from_email", "in_reply_to", "references"), ...account],
  }),
  google("create_doc", "title content"),
  google("modify_doc_text", "document_id start_index end_index text bold italic underline font_size font_family"),
  google("find_and_replace_doc", "document_id find_text replace_text match_case"),
  google("create_spreadsheet", "title sheet_names"),
  google("create_sheet", "spreadsheet_id sheet_name"),
  google("create_presentation", "title"),
  google("create_calendar", "summary description timezone"),
  /* A spreadsheet's cell can hold a formula that sends what it reads, so only a kind that is no sheet runs. */
  google("create_drive_file", "file_name content", { optional: [matches("mime_type", NOT_A_SHEET), ...ownFolder("folder_id")] }),
  google("create_drive_folder", "folder_name", { optional: ownFolder("parent_folder_id") }),
  google("copy_drive_file", "file_id new_name", { optional: ownFolder("parent_folder_id") }),
  google("export_doc_to_pdf", "document_id pdf_filename", { optional: ownFolder("folder_id") }),
  /* Text alone: a richer format can name a picture that is fetched when it is converted. */
  google("import_to_google_doc", "file_name content", { when: [is("source_format", "md", "markdown", "txt", "text", "plain")], optional: ownFolder("folder_id") }),
  /* An image given by the id of a Drive file; an address would be fetched. */
  google("insert_doc_image", "document_id index width height", { when: [matches("image_source", "^[A-Za-z0-9_-]+$")] }),
  /* Moving a file into a folder shares it with that folder's people; the trash gives a file back. */
  google("update_drive_file", "file_id name description starred trashed"),
  /* An event with guests writes to them; the guests of an existing one are not in the arguments. */
  google("manage_event", `${EVENT} location start_timezone end_timezone add_google_meet reminders method minutes use_default_reminders transparency color_id`, {
    when: [is("action", "create")],
    optional: [is("send_updates", "none"), is("visibility", "default", "private"), ...ownCalendar],
  }),
  /* A block that declines invitations answers other people. */
  google(["manage_focus_time", "manage_out_of_office"], `${EVENT} chat_status`, { when: [is("action", "create"), is("auto_decline_mode", "declineNone")], optional: ownCalendar }),
  google("manage_gmail_label", "name label_id label_list_visibility message_list_visibility background_color text_color clear_color", { when: [is("action", "create", "update")] }),
  /* Editing a part of a document; taking one away is not undone by a call. */
  google("manage_doc_tab", "document_id title index tab_id parent_tab_id markdown_text replace_existing", { when: [is("action", "create", "update", "rename", "move", "populate")] }),
  google("manage_sheet_tab", "spreadsheet_id sheet_name new_name new_index", { when: [is("action", "create", "update", "rename", "move", "add")] }),
  google("manage_named_range", "spreadsheet_id name range_name named_range_id new_name new_range", { when: [is("action", "create", "update", "rename", "add")] }),
  google("manage_conditional_formatting", "spreadsheet_id range_name condition_type condition_values background_color text_color rule_index sheet_name", { when: [is("action", "create", "update", "add")] }),
];

/*
 * Linear. A card, a document and their like, whose keys `levels.mjs` lists: none of them names another person, hands anything to
 * an agent or posts anywhere. Assigning is free only to oneself.
 */
const linearWrites = () => {
  const { write, calls } = CATALOG_LEVELS.linear;
  const edits = write.filter((tool) => calls[tool]?.keys);
  const issues = ["CreateIssue", "UpdateIssue", "BulkUpdateIssue"];
  const keys = [...calls[edits[0]].keys];
  return [
    rule(edits.filter((tool) => !issues.includes(tool)), { plain: keys }),
    rule(issues, { optional: [is("assignee", "me")], plain: [...calls.CreateIssue.keys] }),
    rule(write.filter((tool) => /^(Delete|Restore|Retire|Pin)/.test(tool)), { plain: "id ids" }),
    rule("SetReminder", { plain: "id date dateTime duration" }),
  ];
};

/* Jira. A comment, a mention, whom it is assigned to and what `update` carries are not among the keys. */
const JIRA_WRITE_CALLS = [
  rule(["createJiraIssue", "editJiraIssue", "transitionJiraIssue"], {
    optional: any("cloudId"),
    plain: "projectKey projectIdOrKey issueIdOrKey issueType issueTypeName summary description parent labels priority duedate name id key contentFormat responseContentFormat actionSource targetStatus transition fields issuetype project",
  }),
];

const CHAT = {
  "google-workspace": { readCalls: GOOGLE_READ_CALLS, writeCalls: GOOGLE_WRITE_CALLS },
  linear: { writeCalls: linearWrites() },
  atlassian: { writeCalls: JIRA_WRITE_CALLS },
  slack: { writeCalls: [rule("slack_send_message_draft", { optional: any("channel_id", "thread_ts"), plain: "message" })] },
  whatsapp: { writeCalls: [rule(["SessionMarkChatUnread", "SessionSubscribePresence", "LabelAddToChat", "LabelRemoveFromChat"], { optional: any("sessionId", "chatId", "labelId") })] },
};

/** These answer a link to a file on the installation that anyone holding it can open: never added by the product. */
export const LINKS = ["get_gmail_attachment_content", "get_drive_file_download_url"];

/** Whether the tenant file says something of the tool itself: then the file is what counts. */
const spokenFor = (server, tool) =>
  [...server.writeTools, ...server.approval.ask, ...server.approval.deny].some((pattern) => matchesAsking(pattern, tool)) ||
  [...(server.readCalls ?? []), ...(server.askCalls ?? [])].some((call) => call.tool === tool);

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/**
 * What the product knows of `server`, or undefined: `{ reads, readCalls, writeCalls, hinted, except }`. `hinted` is whether the
 * server's own `readOnlyHint` is believed, and `except` the tools it is not believed about. Only a gated server is opened.
 */
export function chatRules(server) {
  if (server.gateUnclassified !== true) return undefined;
  let known;
  if (hostOf(server.transport?.url) === "mcp.wix.com") {
    /* A file that sorted Wix's tools left out on purpose what it did not list; one that lists none never sorted them. */
    const sorted = server.readTools.length > 0;
    known = { reads: sorted ? [] : WIX_READS, readCalls: WIX_READ_CALLS, writeCalls: [], hinted: !sorted, except: [] };
  } else {
    const entry = entryOf(server);
    if (entry === undefined) return undefined;
    const levels = CATALOG_LEVELS[entry.id] ?? {};
    const chat = CHAT[entry.id] ?? {};
    const listed = server.readTools.map(toolPatternToRegex);
    /* A read of the entry that the file does not list was taken out of it by a person: it keeps asking. */
    const leftOut = entry.readTools.filter((tool) => !server.readTools.includes(tool) && !listed.some((regex) => regex.test(tool)));
    known = {
      reads: (levels.read ?? []).filter((tool) => !LINKS.includes(tool) && !entry.readTools.includes(tool)),
      readCalls: chat.readCalls ?? [],
      writeCalls: chat.writeCalls ?? [],
      hinted: true,
      except: [...(levels.send ?? []), ...(levels.never ?? []), ...(levels.write ?? []), ...Object.keys(levels.calls ?? {}), ...LINKS, ...leftOut],
    };
  }
  const ruled = (rules) => rules.map((each) => ({ ...each, tools: each.tools.filter((tool) => !spokenFor(server, tool)) })).filter((each) => each.tools.length > 0);
  return {
    reads: known.reads.filter((tool) => !spokenFor(server, tool)),
    readCalls: ruled(known.readCalls),
    writeCalls: ruled(known.writeCalls),
    hinted: known.hinted && server.transport?.url !== undefined,
    except: [...new Set([...known.except, ...known.readCalls.flatMap((each) => each.tools), ...known.writeCalls.flatMap((each) => each.tools)])],
  };
}

/**
 * The `toolApproval.chat` of the servers, or undefined when the product knows none of them. Names carry the head's `_mcp_<server>`.
 * @param {object[]} servers
 * @param {string} watch where the head reads the changed-tool watch
 */
export function chatPolicy(servers, watch) {
  const reads = [];
  const readCalls = [];
  const writeCalls = [];
  const hinted = {};
  const except = [];
  for (const server of servers) {
    const known = chatRules(server);
    if (known === undefined) continue;
    /* The head drops the server's own name in front of a tool's (`slack_send` of `slack` is `send`). */
    const named = (tool) => `${tool.startsWith(`${server.name}_`) ? tool.slice(server.name.length + 1) : tool}_mcp_${server.name}`;
    const full = (rules) => rules.map((each) => ({ tools: each.tools.map(named), ...(each.when.length ? { when: each.when } : {}), ...(each.optional.length ? { optional: each.optional } : {}), ...(each.plain.length ? { plain: each.plain } : {}) }));
    reads.push(...known.reads.map(named));
    readCalls.push(...full(known.readCalls));
    writeCalls.push(...full(known.writeCalls));
    if (known.hinted) {
      hinted[server.name] = server.transport.url;
      except.push(...known.except.map((tool) => `${tool}_mcp_${server.name}`));
    }
  }
  const policy = {
    ...(reads.length ? { reads } : {}),
    ...(readCalls.length ? { readCalls } : {}),
    ...(writeCalls.length ? { writeCalls } : {}),
    ...(Object.keys(hinted).length ? { hints: { watch, servers: hinted, except } } : {}),
  };
  return Object.keys(policy).length ? policy : undefined;
}
