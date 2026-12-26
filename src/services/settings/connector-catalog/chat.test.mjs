// What a chat runs without a card on a connector the product knows (`chat.mjs`), where the tenant file gates the unsorted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withChatRules } from "./chat.mjs";
import { ENTRIES } from "./entries.mjs";

const gated = (url, fields = {}) => ({
  name: "app",
  transport: { kind: "streamable-http", url },
  gateUnclassified: true,
  readTools: [],
  writeTools: [],
  approval: { ask: [], deny: [] },
  ...fields,
});
const catalog = (id, fields) => {
  const entry = ENTRIES.find((each) => each.id === id);
  return gated(entry.url ?? "http://127.0.0.1:8771/mcp", { ...(entry.url ? {} : { hosted: { kind: entry.auth.hosted } }), readTools: [...entry.readTools], ...fields });
};
const ruled = (server) => new Set((server.readCalls ?? []).map((rule) => rule.tool));

test("a deletion that goes to a trash runs, one that cannot be undone and anything that reaches a person asks", () => {
  const linear = withChatRules(catalog("linear"));
  for (const tool of ["DeleteIssue", "DeleteProject", "DeleteDocument", "UpdateProject", "List*"]) assert.ok(linear.readTools.includes(tool), tool);
  for (const tool of ["DeleteIssueLabel", "DeleteComment", "PostComment", "ShareDocument", "MergePullRequest"]) {
    assert.ok(!linear.readTools.includes(tool), tool);
    assert.ok(linear.hintsExcept.includes(tool), `${tool} is not believed read-only`);
  }
  assert.ok(ruled(linear).has("CreateIssue"), "a card is judged by its arguments");

  const google = withChatRules(catalog("google-workspace"));
  for (const tool of ["create_doc", "modify_gmail_message_labels", "create_drive_folder"]) assert.ok(google.readTools.includes(tool), tool);
  for (const tool of ["send_gmail_message", "set_publish_settings", "manage_gmail_filter", "manage_event", "create_drive_file"]) assert.ok(!google.readTools.includes(tool), tool);
  assert.ok(ruled(google).has("manage_event") && ruled(google).has("create_drive_file"));

  const whatsapp = withChatRules(catalog("whatsapp", { hosted: { kind: "openwa" }, transport: { kind: "streamable-http", url: "http://127.0.0.1:2785/mcp" }, auth: { kind: "header" } }));
  assert.ok(!whatsapp.readTools.some((tool) => /^Message(Send|Reply|Forward)/.test(tool)), "no message leaves without a yes");
});

test("Wix added by its address is known: its documentation runs, its generic tools are judged by what they call", () => {
  const wix = withChatRules(gated("https://mcp.wix.com/mcp"));
  assert.ok(wix.readTools.includes("SearchWixRESTDocumentation"));
  for (const tool of ["CallWixSiteAPI", "ExecuteWixAPI", "UploadImageToWixSite"]) assert.ok(!wix.readTools.includes(tool), tool);
  assert.deepEqual([...ruled(wix)].sort(), ["CallWixSiteAPI", "ExecuteWixAPI", "ManageWixSite"]);
});

test("what the tenant file says of a tool wins, and a server that is open or unknown is left as it is", () => {
  const spoken = withChatRules(
    gated("https://mcp.wix.com/mcp", { writeTools: ["Search*"], askCalls: [{ tool: "ExecuteWixAPI", when: [{ argument: "code", pattern: "^x$" }] }] }),
  );
  assert.ok(!spoken.readTools.includes("SearchWixRESTDocumentation"));
  assert.ok(!ruled(spoken).has("ExecuteWixAPI"));
  assert.ok(spoken.hintsExcept.includes("ExecuteWixAPI"));

  const open = gated("https://mcp.wix.com/mcp", { gateUnclassified: false });
  assert.equal(withChatRules(open), open);
  const unknown = gated("https://mcp.example.com/mcp");
  assert.equal(withChatRules(unknown), unknown);
});
