// What Vera's check is allowed to ask, on an invented tenant: each voice its own mounts, only tools known to read and that the voice holds.
import test from "node:test";
import assert from "node:assert/strict";
import { initiativeReads, initiativeSources, listedByRound, toolUse } from "./initiative-sources.mjs";
import { ENTRIES } from "./connector-catalog/entries.mjs";
import { observe } from "../../shared/tool-watch.mjs";

const google = { name: "post", hosted: { kind: "google-workspace" }, transport: { url: "http://127.0.0.1:9001/mcp" } };
const tracker = { name: "board", transport: { url: "https://mcp.linear.app/mcp" } };
const tenant = (voices, servers = [google, tracker]) => ({ access: { owner: "owner@example.com" }, servers, voices });
const kinds = (answer, id) => answer.voices.find((voice) => voice.id === id).sources.map((source) => `${source.server}:${source.kind}`);
const ask = (doc) => initiativeSources(doc, { email: "owner@example.com" });

test("each voice is asked only about the connectors it mounts", () => {
  const answer = ask(tenant([{ id: "chat", servers: ["post"] }, { id: "acme", servers: ["board"] }]));
  assert.deepEqual(kinds(answer, "chat"), ["post:mail", "post:calendar"]);
  assert.deepEqual(kinds(answer, "acme"), ["board:tracker"]);
});

test("a tool the voice does not hold, or that the file says asks or writes, is never named", () => {
  const denied = ask(tenant([{ id: "chat", servers: ["post"], deny: { post: ["search_gmail_messages"] } }]));
  assert.deepEqual(kinds(denied, "chat"), ["post:calendar"]);
  const asks = ask(tenant([{ id: "chat", servers: ["post"] }], [{ ...google, approval: { ask: ["get_events"] } }]));
  assert.deepEqual(kinds(asks, "chat"), ["post:mail"]);
  const writes = ask(tenant([{ id: "chat", servers: ["board"] }], [{ ...tracker, writeTools: ["ListInboxNotifications"] }]));
  assert.deepEqual(kinds(writes, "chat"), []);
});

test("a server the catalog does not know gives no probe", () => {
  assert.deepEqual(kinds(ask(tenant([{ id: "chat", servers: ["own"] }], [{ name: "own", transport: { url: "http://127.0.0.1:1/mcp" } }])), "chat"), []);
});

test("a round is offered only tools classified as reads or declared read only when accepted, never one that writes or asks", () => {
  const own = { name: "own", transport: { url: "http://127.0.0.1:1/mcp" }, writeTools: ["sync_*"], approval: { ask: ["peek"] } };
  const doc = tenant([{ id: "acme", servers: ["board", "own", "browser-acme"], deny: { own: ["look_denied"] } }], [tracker, own, { name: "browser-acme" }]);
  const listed = [
    { name: "get_quietly" },
    { name: "declared", readOnly: true },
    { name: "declared_later", readOnly: true },
    { name: "sync_all", readOnly: true },
    { name: "peek", readOnly: true },
    { name: "look_denied", readOnly: true },
    { name: "claims_nothing", readOnly: false },
  ];
  const watch = { version: 1, servers: { own: { hinted: ["declared", "sync_all", "peek", "look_denied"] } } };
  const answer = initiativeReads(doc, { email: "owner@example.com" }, { voice: "acme", tools: { own: listed, board: [{ name: "list_issues" }, { name: "save_issue" }], "browser-acme": [{ name: "snapshot", readOnly: true }] } }, watch);
  assert.deepEqual(answer.reads, { board: ["list_issues"], own: ["declared"] });
});

test("a public search or fetch service is left out of a round", () => {
  const docs = { name: "docs", transport: { url: "https://mcp.context7.com/mcp/oauth", kind: "streamable-http" }, auth: { kind: "oauth" } };
  const open = { name: "lookup", transport: { url: "https://mcp.example.com/mcp", kind: "streamable-http" }, auth: { kind: "none" } };
  const mine = { name: "mine", transport: { url: "http://127.0.0.1:2/mcp", kind: "streamable-http" }, auth: { kind: "none" } };
  assert.deepEqual(ask(tenant([{ id: "chat", servers: ["docs", "lookup", "mine"] }], [docs, open, mine])).voices[0].servers, ["mine"]);
});

test("a voice's round gets its own servers, its memory with its own tag and the web only where it mounts it", () => {
  const memory = { name: "memory", memory: "user" };
  const doc = tenant(
    [
      { id: "acme", client: "acme", servers: ["board", "memory", "websearch"] },
      { id: "chat", servers: ["post"] },
    ],
    [google, tracker, memory, { name: "websearch" }],
  );
  const [acme, chat] = ask(doc).voices;
  assert.deepEqual([acme.servers, acme.memory, acme.web], [["board"], [{ server: "memory", tags: ["client:acme"] }], "websearch"]);
  assert.deepEqual([chat.servers, chat.memory, chat.web], [["post"], [], null]);
});

test("the maker obeys a list that names a workspace tool with or without the server's own name", () => {
  const workspace = (extra = {}) => ({ name: "workspace", transport: { url: "http://127.0.0.1:8330/mcp", kind: "streamable-http" }, auth: { kind: "header" }, ...extra });
  const maker = (server, voice = {}) => ask(tenant([{ id: "chat", servers: ["workspace"], ...voice }], [server])).voices[0].workspace;
  assert.deepEqual(maker(workspace()), { run: true, read: true });
  for (const name of ["run", "workspace_run"]) assert.equal(maker(workspace({ writeTools: [name] })).run, false, name);
  for (const name of ["write", "workspace_write"]) {
    assert.equal(maker(workspace({ approval: { ask: [name] } })), null, name);
    assert.equal(maker(workspace(), { deny: { workspace: [name] } }), null, name);
  }
  assert.equal(maker(workspace(), { keep: { workspace: ["write_mcp_workspace"] } }).run, false);
});

const own = { name: "board", transport: { url: "https://mcp.example.com/mcp", kind: "streamable-http" }, auth: { kind: "oauth" }, approval: { ask: ["send_note"], deny: [] }, writeTools: [], readTools: [] };

test("what a round listed is kept only for the connectors its voice mounts, so a declaration is known for one only the head can list", () => {
  const doc = tenant([{ id: "chat", servers: ["board"] }], [own, { name: "other", transport: { url: "https://mcp.example.org/mcp" } }]);
  const body = { voice: "chat", tools: { board: [{ name: "declared", readOnly: true }, { name: "silent" }, { name: 7 }], other: [{ name: "not_mounted", readOnly: true }] } };
  assert.deepEqual(listedByRound(doc, { email: "owner@example.com" }, body), { board: [{ name: "declared", readOnly: true }, { name: "silent", readOnly: false }] });
});

test("a connector's tools are counted as used or skipped, each skipped one for one reason", () => {
  const doc = tenant([{ id: "chat", servers: ["board"], deny: { board: ["kept_from_it"] } }], [own]);
  const first = observe(undefined, own, doc.voices, ["declared", "unsaid", "send_note", "silent", "kept_from_it", "later"].map((name) => ({ name, readOnly: name === "declared" })));
  const entry = observe(first, own, doc.voices, ["declared", "unsaid", "send_note", "silent", "kept_from_it", "later"].map((name) => ({ name, readOnly: name === "declared" || name === "later" })));
  const watch = { version: 1, servers: { board: entry } };
  assert.deepEqual(toolUse(doc, [own], watch), { board: { used: 1, writes: 1, unheld: 1, undeclared: 2, unaccepted: 1 } });
  assert.deepEqual(toolUse(doc, [own]), { board: { listed: false } });
});

test("two entries of one account are told by the file as one, never by their names, and mail says how to describe an item", () => {
  const same = { ...google, name: "drive", identity: "personal" };
  const other = { ...google, name: "work", identity: "work" };
  const answer = ask(tenant([{ id: "chat", servers: ["post", "drive", "work"] }], [{ ...google, identity: "personal" }, same, other]));
  const mails = answer.voices[0].sources.filter((source) => source.kind === "mail");
  assert.equal(mails[0].account, mails[1].account);
  assert.notEqual(mails[0].account, mails[2].account);
  assert.equal(mails[0].head.tool, "get_gmail_messages_content_batch");
});

test("two local servers with the same command and another environment are two accounts", () => {
  const local = (name, ACCOUNT) => ({ ...google, name, identity: "personal", transport: { command: "gws", args: [], env: { ACCOUNT } } });
  const hosted = [local("a", "one"), local("b", "two")].map((server) => ({ ...server, hosted: { kind: "google-workspace" } }));
  const [a, b] = ask(tenant([{ id: "chat", servers: ["a", "b"] }], hosted)).voices[0].sources.filter((source) => source.kind === "mail");
  assert.notEqual(a.account, b.account);
});

test("the Jira probe takes the site's cloud id, never a product's id, and asks with the arguments the v2 search has", () => {
  const jira = { name: "jira", transport: { url: "https://mcp.atlassian.com/v2/mcp" }, auth: { kind: "oauth" }, identity: "acme" };
  const [probe] = ask(tenant([{ id: "chat", servers: ["jira"] }], [jira])).voices[0].sources;
  const answer = JSON.stringify({ data: { resources: [{ products: [{ id: "jira" }], cloudId: "5d400393-6bc5-48c4-af18-58916206bbbd" }] } });
  assert.equal(new RegExp(probe.prepare.pattern).exec(answer)[1], "5d400393-6bc5-48c4-af18-58916206bbbd");
  assert.deepEqual(Object.keys(probe.tools[0].args), ["cloudId", "jql", "view", "fields"]);
});

test("a hosted account that asks no sign-in of its own is the person's, not a public service: its reads are a round's", () => {
  const mailbox = { ...google, auth: { kind: "none" } };
  const doc = tenant([{ id: "chat", servers: ["post"] }], [mailbox]);
  const caller = { email: "owner@example.com" };
  assert.deepEqual(initiativeSources(doc, caller).voices[0].servers, ["post"]);
  const listed = [{ name: "search_gmail_messages" }, { name: "get_gmail_message_content" }, { name: "send_gmail_message" }];
  assert.deepEqual(initiativeReads(doc, caller, { voice: "chat", tools: { post: listed } }).reads.post, ["search_gmail_messages", "get_gmail_message_content"]);
});

test("a tool that answers a link to a file anyone holding it can open is no round's", () => {
  const doc = tenant([{ id: "chat", servers: ["post"] }], [{ ...google, fileLinkTools: ["search_drive_files"] }]);
  const listed = [{ name: "get_gmail_message_content" }, { name: "get_gmail_attachment_content" }, { name: "get_drive_file_download_url" }, { name: "search_drive_files" }];
  assert.deepEqual(initiativeReads(doc, { email: "owner@example.com" }, { voice: "chat", tools: { post: listed } }).reads.post, ["get_gmail_message_content"]);
});

test("a messaging account is a source only where every read it takes is the voice's", () => {
  const chat = { name: "wa", hosted: { kind: "openwa" }, transport: { kind: "streamable-http", url: "http://127.0.0.1:2785/mcp" }, auth: { kind: "header", ref: "K" }, readTools: ["SessionFindAll", "SessionGetChats", "MessageHistory"] };
  const [probe] = ask(tenant([{ id: "chat", servers: ["wa"] }], [chat])).voices[0].sources;
  assert.deepEqual([probe.kind, probe.server, probe.needs], ["whatsapp", "wa", undefined]);
  assert.deepEqual(ask(tenant([{ id: "chat", servers: ["wa"], deny: { wa: ["MessageHistory"] } }], [chat])).voices[0].sources, []);
});

test("a round's tools of a messaging account hold nothing that sends, marks or says the person is there", () => {
  const listed = {
    openwa: ["SessionFindAll", "SessionGetChats", "MessageHistory", "MessageList", "MessageSendText", "MessageReply", "MessageReact", "MessageForward", "SessionSendSeen", "SessionSendTyping", "SessionSubscribePresence", "SessionMarkChatUnread"],
    telegram: ["get_me", "list_chats", "get_history", "send_message", "reply_to_message", "forward_message", "send_reaction", "mark_as_read", "send_typing"],
    slack: ["slack_search_public_and_private", "slack_read_channel", "slack_read_thread", "slack_send_message", "slack_send_message_draft", "slack_schedule_message", "slack_add_reaction"],
  };
  for (const [kind, names] of Object.entries(listed)) {
    const entry = ENTRIES.find((one) => one.auth?.hosted === kind || one.id === kind);
    const server = { name: "box", hosted: kind === "slack" ? undefined : { kind }, transport: { kind: "streamable-http", url: kind === "slack" ? "https://mcp.slack.com/mcp" : "http://127.0.0.1:2785/mcp" }, auth: { kind: "header", ref: "K" }, readTools: entry.readTools };
    const { reads } = initiativeReads(tenant([{ id: "chat", servers: ["box"] }], [server]), { email: "owner@example.com" }, { voice: "chat", tools: { box: names.map((name) => ({ name })) } });
    assert.ok(reads.box.length > 0, kind);
    assert.deepEqual(reads.box.filter((name) => /send|reply|react|forward|mark|typing|presence|draft|schedule/i.test(name)), [], kind);
  }
});

test("a visit goes to the voice whose browser it is, at the table's address, and nowhere the service has a connector", () => {
  const doc = {
    access: { owner: "owner@example.com" },
    servers: [
      { name: "browser-work", transport: { kind: "stdio", command: "node", args: [] } },
      { name: "buffer", transport: { kind: "streamable-http", url: "https://mcp.buffer.com/mcp" } },
      { name: "files", transport: { kind: "streamable-http", url: "https://files.example/mcp" } },
    ],
    voices: [
      { id: "general", servers: ["browser-work"], softDefault: true },
      { id: "wide", servers: ["browser-work", "files"] },
      { id: "acme", servers: ["browser-work"] },
    ],
  };
  const signIns = { "browser-work": { profile: "work", items: [{ key: "buffer", since: "2026-03-01", expiresAt: null }, { key: "slack" }] } };
  const visits = (tenant) => Object.fromEntries(initiativeSources(tenant, { email: "owner@example.com" }, signIns).voices.map((v) => [v.id, v.visits.map((x) => [x.service, x.signedIn])]));
  assert.deepEqual(visits(doc), { general: [], wide: [], acme: [["buffer", true], ["meta", false], ["microsoft", false]] });
  // Alone on the profile, the general voice is the one.
  assert.deepEqual(visits({ ...doc, voices: [doc.voices[0]] }).general.length, 3);
  // Any voice on the profile with the connector, and nobody visits the service there.
  const connected = { ...doc, voices: [...doc.voices.slice(0, 2), doc.voices[2], { id: "social", servers: ["browser-work", "buffer"] }] };
  assert.deepEqual(visits(connected).acme, [["meta", false], ["microsoft", false]]);
  const [first] = initiativeSources(doc, { email: "owner@example.com" }, signIns).voices[2].visits;
  assert.deepEqual([first.start, first.server, first.profile, first.key], ["https://publish.buffer.com/", "browser-work", "work", "work|buffer"]);
  assert.deepEqual(initiativeSources(doc, { email: "owner@example.com" }).voices[2].visits, [], "nothing is known of the profiles");
});
