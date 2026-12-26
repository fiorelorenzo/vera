// The watch on a connector's rules (`tool-watch.mjs`): a maker who renames or adds tools between two looks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "../tenant/tenant.mjs";
import { matchesAsking, respelled, toolPatternToRegex, unclassifiedTools } from "./tool-pattern.mjs";
import { acceptDigests, acceptedHint, changedOutside, changesOf, digestsUnreadable, markSeen, needsLooking, observe, readWatch, recordListed, rulesOf, seen, updateWatch } from "./tool-watch.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(join(HERE, "tool-words.cases.json"), "utf8"));

const server = (over = {}) => ({ name: "tracker", approval: { ask: ["delete_*", "merge_diff"], deny: [] }, writeTools: [], readTools: ["get_*", "list_*"], gateUnclassified: false, ...over });
const names = (...list) => list.map((name) => ({ name }));
const BEFORE = names("get_issue", "list_issues", "create_issue", "delete_issue", "merge_diff");
const RENAMED = names("GetIssue", "ListIssues", "CreateIssue", "DeleteIssue", "MergeDiff");

test("a rule that asks covers the same words written another way, and nothing else", () => {
  for (const { pattern, name, matches } of CASES) assert.equal(matchesAsking(pattern, name), matches, `${pattern} ${name}`);
});

test("a renamed tool that a rule asks for stays classified; a renamed read does not count as read", () => {
  assert.deepEqual(unclassifiedTools(server(), RENAMED).map((t) => t.name), ["GetIssue", "ListIssues", "CreateIssue"]);
});

test("the first look takes what is listed as known", () => {
  const entry = observe(undefined, server(), [], [...BEFORE, { name: "move_issue" }]);
  assert.equal(needsLooking(entry), false);
});

test("a rule that already matches nothing at the first look is named until somebody looks, and holds nothing", () => {
  const first = observe(undefined, server(), [], names("get_issue", "create_issue", "RemoveIssue"));
  assert.deepEqual(first.quiet.map((q) => q.rule), ["delete_*", "merge_diff"]);
  assert.equal(first.hold, false);
  assert.deepEqual(first.unclassified, []);
  assert.equal(needsLooking(observe(first, server(), [], names("get_issue", "create_issue"))), true);
  assert.equal(needsLooking(observe(seen(first), server(), [], names("get_issue", "create_issue"))), false);
});

test("a rename that only changes how the names are written holds nothing, and the reads that stopped matching are named", () => {
  const entry = observe(observe(undefined, server(), [], BEFORE), server(), [], RENAMED);
  assert.deepEqual(entry.quiet.map((q) => q.rule), ["get_*", "list_*"]);
  assert.equal(entry.hold, false);
  assert.deepEqual(entry.unclassified, []);
});

test("a rule that asks and matches nothing any more holds the server: every tool nobody sorted asks, until somebody looks", () => {
  const first = observe(undefined, server(), [], BEFORE);
  const second = observe(first, server(), [], names("get_issue", "list_issues", "create_issue", "remove_issue", "merge_diff"));
  assert.deepEqual(second.quiet.map((q) => q.rule), ["delete_*"]);
  assert.equal(second.hold, true);
  assert.deepEqual(second.unclassified, ["create_issue", "remove_issue"]);
  // A later look changes nothing by itself.
  assert.equal(observe(second, server(), [], names("create_issue", "remove_issue", "merge_diff", "get_issue")).hold, true);
  const after = observe(seen(second), server(), [], names("get_issue", "list_issues", "create_issue", "remove_issue", "merge_diff"));
  assert.equal(needsLooking(after), false);
});

test("a connector whose maker only adds a read asks nothing more; a read in name alone or in its own claim alone does", () => {
  const first = observe(undefined, server({ readTools: ["get_issue"] }), [], BEFORE);
  const add = (tool) => observe(first, server({ readTools: ["get_issue"] }), [], [...BEFORE, tool]).unclassified;
  assert.deepEqual(add({ name: "search_issues", readOnly: true }), []);
  assert.deepEqual(add({ name: "search_issues" }), ["search_issues"]);
  assert.deepEqual(add({ name: "archive_issue", readOnly: true }), ["archive_issue"]);
  assert.deepEqual(add({ name: "tracker_search_issues", readOnly: true }), [], "the server's own name in front is not the verb");
});

test("a connector with no rule that asks is never held, and a gated one already asks", () => {
  const open = server({ approval: { ask: [], deny: [] } });
  const gated = server({ gateUnclassified: true });
  for (const each of [open, gated]) assert.equal(observe(observe(undefined, each, [], BEFORE), each, [], names("other_tool")).hold, false);
});

test("the voices' own lists are compared too, and a voice's denied tool is still named after a rename of its case", () => {
  const voices = [{ deny: { tracker: ["create_issue"] }, eager: ["get_issue_mcp_tracker", "get_x_mcp_other"] }];
  assert.deepEqual(rulesOf(server({ approval: { ask: [], deny: [] }, readTools: [] }), voices).map((r) => r.id), ["deny:create_issue", "eager:get_issue"]);
  const second = observe(observe(undefined, server(), voices, BEFORE), server(), voices, RENAMED);
  assert.ok(second.quiet.some((q) => q.list === "eager"));
  assert.ok(!second.quiet.some((q) => q.list === "deny"));
});

test("the file keeps a connector that was not listed, forgets one the tenant lost, and looking settles it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-watch-"));
  try {
    const tenant = { servers: [server({ transport: { kind: "streamable-http" } })], voices: [] };
    updateWatch({ stateDir: dir, tenant, listed: { tracker: BEFORE } });
    updateWatch({ stateDir: dir, tenant, listed: { tracker: names("get_issue", "move_issue", "merge_diff", "delete_issue", "list_issues") } });
    assert.deepEqual(updateWatch({ stateDir: dir, tenant, listed: {} }).servers.tracker.unclassified, ["move_issue"]);
    markSeen(dir, "tracker");
    assert.equal(needsLooking(readWatch(dir).servers.tracker), false);
    assert.equal(markSeen(dir, "nothing"), undefined);
    assert.deepEqual(updateWatch({ stateDir: dir, tenant: { servers: [], voices: [] }, listed: {} }).servers, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Matching by words only adds tools to the rules that ask: on the tenants this repository carries, no name their files write changes side.
function tenantOf(file) {
  const dir = mkdtempSync(join(tmpdir(), "tool-watch-tenant-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(parseYaml(readFileSync(file, "utf8"))));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("on the fixtures and the example tenant, no rule that matches today matches anything else", () => {
  const files = [join(HERE, "../tenant/tenant.homebase.fixture.yaml"), join(HERE, "../tenant/tenant.acme.fixture.yaml")];
  const tenants = [...files.map(tenantOf), loadTenant(join(HERE, "../../examples/tenants/example"))];
  for (const tenant of tenants) {
    for (const each of tenant.servers) {
      // Every name the file writes for this server, and a name for every pattern of it.
      const universe = rulesOf(each, tenant.voices).map(({ rule }) => rule.replaceAll("*", "thing"));
      for (const pattern of [...each.approval.ask, ...each.approval.deny, ...each.writeTools]) {
        for (const name of universe) assert.equal(matchesAsking(pattern, name), toolPatternToRegex(pattern).test(name), `${tenant.id} ${each.name}: ${pattern} ${name}`);
      }
    }
  }
});
test("an eager tool the file names the former way is still the one mounted under the new spelling", () => {
  assert.deepEqual(respelled(["list_issues_mcp_tracker", "get_issue_mcp_tracker"], ["ListIssues_mcp_tracker", "get_issue_mcp_tracker", "CreateIssue_mcp_tracker"], ["get_issue_mcp_tracker"]), ["ListIssues_mcp_tracker"]);
});

test("a readOnlyHint is believed only where it was declared when the connector was accepted", () => {
  const server = { name: "crm", approval: { ask: [], deny: [] }, writeTools: [], readTools: [] };
  const first = observe(undefined, server, [], [{ name: "lookup_contact", readOnly: true }, { name: "export", readOnly: false }]);
  const later = observe(first, server, [], [{ name: "lookup_contact", readOnly: true }, { name: "export", readOnly: true }]);
  const state = { version: 1, servers: { crm: later } };
  assert.equal(acceptedHint(state, server, "lookup_contact"), true);
  assert.equal(acceptedHint(state, server, "export"), false);
  assert.deepEqual([later.unclassified, later.hinting], [[], ["export"]], "listed apart: it goes on as before in a chat");
  assert.equal(acceptedHint({ version: 1, servers: { crm: seen(later) } }, server, "export"), true);
  assert.equal(acceptedHint({ version: 1, servers: {} }, server, "lookup_contact"), false);
});

test("the first annotated look at a connector looked at without annotations speaks for the tools known then, and no new one", () => {
  const crm = server({ name: "crm", approval: { ask: [], deny: [] }, readTools: [] });
  const bare = observe(undefined, crm, [], names("lookup_contact"));
  const annotated = observe(bare, crm, [], [{ name: "lookup_contact", readOnly: true }, { name: "get_secrets", readOnly: true }]);
  const state = { version: 1, servers: { crm: annotated } };
  assert.equal(acceptedHint(state, crm, "lookup_contact"), true);
  assert.equal(acceptedHint(state, crm, "get_secrets"), false);
});

const account = (dir, listed) => recordListed({ stateDir: dir, tenant: { servers: [{ ...server({ name: "crm", approval: { ask: ["delete_*"], deny: [] }, readTools: [] }), transport: { kind: "streamable-http", url: "https://mcp.example.com/mcp" } }], voices: [] }, listed: { crm: listed } }).servers.crm;

test("one account's list adds to a connector and decides nothing: no hold, no tool made known or read, no declaration accepted for a tool nobody looked at", () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-round-"));
  try {
    const none = account(dir, [{ name: "lookup_contact", readOnly: true }]);
    assert.deepEqual([none.hinted, none.hinting, none.reads], [[], ["lookup_contact"], []], "a connector nothing had looked at accepts nothing");

    const before = observe(undefined, server({ name: "crm", approval: { ask: ["delete_*"], deny: [] }, readTools: [] }), [], names("delete_contact", "lookup_contact"));
    writeFileSync(join(dir, "tool-watch", "tool-watch.json"), JSON.stringify({ version: 1, servers: { crm: before } }));
    // This account has no `delete_contact`, and one tool the look never saw.
    const after = account(dir, [{ name: "lookup_contact", readOnly: true }, { name: "get_secrets", readOnly: true }]);
    assert.deepEqual([after.hold, after.quiet, after.known, after.reads], [false, [], before.known, []]);
    assert.deepEqual(after.present, ["delete_contact", "get_secrets", "lookup_contact"]);
    assert.deepEqual([after.hinted, after.hinting], [["lookup_contact"], ["get_secrets"]]);

    writeFileSync(join(dir, "tool-watch", "tool-watch.json"), JSON.stringify({ version: 1, servers: { crm: { ...after, hold: true } } }));
    assert.equal(account(dir, [{ name: "delete_contact", readOnly: false }]).hold, true, "nor does it clear one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("looking keeps what was known of tools the last list did not have", () => {
  const crm = server({ name: "crm" });
  const first = observe(undefined, crm, [], names("get_issue", "create_issue"));
  assert.deepEqual(seen(observe(first, crm, [], names("get_issue"))).known, ["create_issue", "get_issue"]);
});

test("a tool that says something else of itself is changed until somebody accepts the form they read", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "outside-digests-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const list = (digest, name = "list_events") => ({ connector: "calendar", name, digest, description: `says ${digest}`, inputs: "{}" });
  assert.deepEqual(changedOutside(stateDir, [list("a"), list("x", "constructor")]), [false, false]);
  assert.deepEqual(changesOf(stateDir, ["calendar"]), {});
  assert.deepEqual(changedOutside(stateDir, [list("b"), list("x", "constructor")]), [true, false]);
  const changed = [{ name: "list_events", digest: "b", description: "says b", inputs: "{}", before: { description: "says a", inputs: "{}" } }];
  assert.deepEqual(changesOf(stateDir, ["calendar", "other"]), { calendar: { quiet: [], tools: [], changed } });
  // It changed again after it was shown: what was read is not what it says now.
  assert.deepEqual(changedOutside(stateDir, [list("c")]), [true]);
  assert.equal(acceptDigests(stateDir, "calendar", { list_events: "b", other: "x", constructor: "x" }), 0);
  assert.equal(acceptDigests(stateDir, "constructor", { list_events: "c" }), 0);
  assert.equal(acceptDigests(stateDir, "calendar", { list_events: "c" }), 1);
  assert.deepEqual(changedOutside(stateDir, [list("c"), list("a"), list("b")]), [false, false, true]);
});

test("a digest file that cannot be read keeps every tool closed and is left as it is", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "outside-digests-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const tool = { connector: "calendar", name: "list_events", digest: "a" };
  changedOutside(stateDir, [tool]);
  const file = join(stateDir, "tool-watch", "outside-digests.json");
  writeFileSync(file, "{ half a");
  t.mock.method(console, "error", () => {});
  assert.deepEqual(changedOutside(stateDir, [tool]), [true]);
  assert.equal(readFileSync(file, "utf8"), "{ half a");
  assert.deepEqual(changesOf(stateDir, ["calendar"]), {});
  assert.equal(digestsUnreadable(stateDir), true);
  assert.throws(() => acceptDigests(stateDir, "calendar", { list_events: "a" }));
});
