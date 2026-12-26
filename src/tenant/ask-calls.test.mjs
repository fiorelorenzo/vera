// `servers[].askCalls`: the inverse of `readCalls`. One generic tool (a Wix site's `CallWixSiteAPI` and `ExecuteWixAPI`) that is a
// delete only for some of its calls runs without a card, except for the calls its rules name. The schema holds the rules to what the
// head can honour (the same matcher as `readCalls`), and the render hands them to the head with the tool allowed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";
import { unclassifiedTools } from "../shared/tool-pattern.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const REMOVE_URL = "^[\\s\\S]*/([rR][eE][mM][oO][vV][eE]|[dD][eE][lL][eE][tT][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])/?([?#][\\s\\S]*)?$";
const CODE = "^[\\s\\S]*([dD][eE][lL][eE][tT][eE]|[rR][eE][mM][oO][vV][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])[\\s\\S]*$";

const wixAskCalls = () => [
  { tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["DELETE"] }] },
  { tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: REMOVE_URL, decode: true }] },
  { tool: "ExecuteWixAPI", when: [{ argument: "code", pattern: CODE }] },
];

function loadWith(mutate) {
  const raw = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  const wix = raw.servers.find((s) => s.name === "gws-personal");
  // A server the product knows nothing of, so the file's rules are the only ones.
  delete wix.hosted;
  delete wix.fileLinks;
  wix.gateUnclassified = false;
  wix.readTools = [];
  wix.writeTools = [];
  wix.readCalls = [];
  wix.approval = { ask: [], deny: [] };
  wix.askCalls = wixAskCalls();
  mutate?.(wix);
  const dir = mkdtempSync(join(tmpdir(), "ask-calls-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const toolApproval = (tenant) => parseYaml(renderLibrechat(tenant)).endpoints.agents.toolApproval;

test("an open server renders its rules under the full tool name, with no ask entry, and stays open by its own allow entry", () => {
  const rendered = toolApproval(loadWith());
  // Another server of the tenant gates its unlisted tools, so the block is in `default` mode and each open server is allowed whole.
  assert.ok(rendered.allow.includes("*_mcp_gws-personal"));
  assert.ok(!rendered.ask.some((pattern) => /Call|Execute/.test(pattern)));
  assert.deepEqual(
    rendered.askCalls.map((rule) => rule.tool),
    ["CallWixSiteAPI_mcp_gws-personal", "CallWixSiteAPI_mcp_gws-personal", "ExecuteWixAPI_mcp_gws-personal"],
  );
  assert.deepEqual(rendered.askCalls[0].when, [{ argument: "method", oneOf: ["DELETE"] }]);
  assert.deepEqual(rendered.askCalls[1].when, [{ argument: "url", pattern: REMOVE_URL, decode: true }]);
  assert.equal(rendered.askCalls[2].when[0].pattern, CODE);
  assert.ok(!("readCalls" in rendered));
});

test("a tenant with no askCalls renders no askCalls key", () => {
  assert.ok(!("askCalls" in toolApproval(loadWith((wix) => { wix.askCalls = []; }))));
});

test("on a server that also gates unlisted tools the tool is not given an allow entry: the head allows it from the rules", () => {
  const rendered = toolApproval(loadWith((wix) => { wix.gateUnclassified = true; }));
  assert.equal(rendered.mode, "default");
  assert.ok(!rendered.allow.some((pattern) => /gws-personal/.test(pattern)));
  assert.equal(rendered.askCalls.length, 3);
});

test("a tool with askCalls counts as classified for doctor", () => {
  const wix = loadWith((server) => { server.gateUnclassified = true; }).servers.find((s) => s.name === "gws-personal");
  assert.deepEqual(unclassifiedTools(wix, [{ name: "CallWixSiteAPI" }, { name: "ExecuteWixAPI" }, { name: "SearchSiteApiDocs" }]).map((t) => t.name), ["SearchSiteApiDocs"]);
});

test("askCalls works without gateUnclassified and alongside it", () => {
  assert.doesNotThrow(() => loadWith());
  assert.doesNotThrow(() => loadWith((wix) => { wix.gateUnclassified = true; }));
});

test("a tool in both readCalls and askCalls is refused", () => {
  assert.throws(
    () => loadWith((wix) => {
      wix.gateUnclassified = true;
      wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["GET"] }] }];
    }),
    /"CallWixSiteAPI" in both readCalls and askCalls/,
  );
  assert.doesNotThrow(() => loadWith((wix) => {
    wix.gateUnclassified = true;
    wix.readCalls = [{ tool: "SearchSiteApiDocs", when: [{ argument: "method", oneOf: ["GET"] }] }];
  }));
});

test("a tool also classified by name in readTools, writeTools or approval is refused", () => {
  for (const mutate of [
    (wix) => { wix.gateUnclassified = true; wix.readTools = ["Call*"]; },
    (wix) => { wix.writeTools = ["CallWixSiteAPI"]; },
    (wix) => { wix.approval = { ask: [], deny: ["ExecuteWixAPI"] }; },
  ]) {
    assert.throws(() => loadWith(mutate), /askCalls.*(CallWixSiteAPI|ExecuteWixAPI).*classify by name/);
  }
});

test("an unanchored pattern, a bad one and one that backtracks without end are refused, naming the argument", () => {
  const withPattern = (pattern) => loadWith((wix) => { wix.askCalls = [{ tool: "ExecuteWixAPI", when: [{ argument: "code", pattern }] }]; });
  for (const pattern of ["delete", "^delete", "delete$"]) assert.throws(() => withPattern(pattern), /"code".*anchored/, pattern);
  assert.throws(() => withPattern("^https://x/[a$"), /does not compile/);
  for (const pattern of ["^(a+)+$", "^(a|a)+$", "^(a*)*$", "^(a)\\1$", "^(?=a)a$", "^((a|b)c)?$"]) {
    assert.throws(() => withPattern(pattern), /"code"/, pattern);
  }
});

test("a condition sets exactly one of oneOf and pattern, and a rule needs a plain tool name", () => {
  assert.throws(() => loadWith((wix) => { wix.askCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "method" }] }]; }), /exactly one of oneOf and pattern/);
  assert.throws(() => loadWith((wix) => { wix.askCalls = [{ tool: "Call*", when: [{ argument: "method", oneOf: ["DELETE"] }] }]; }), /tool name/);
});

test("a server lists at most 32 askCalls rules", () => {
  const rule = { tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["DELETE"] }] };
  assert.doesNotThrow(() => loadWith((wix) => { wix.askCalls = Array.from({ length: 32 }, () => rule); }));
  assert.throws(() => loadWith((wix) => { wix.askCalls = Array.from({ length: 33 }, () => rule); }));
});

test("decode applies to a pattern, for a url: a oneOf with decode is refused, and it renders to the head", () => {
  assert.throws(() => loadWith((wix) => { wix.askCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["DELETE"], decode: true }] }]; }), /decode without a pattern|decode/);
  assert.throws(() => loadWith((wix) => { wix.askCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: REMOVE_URL, decode: "yes" }] }]; }));
  assert.equal(toolApproval(loadWith()).askCalls[1].when[0].decode, true);
});
