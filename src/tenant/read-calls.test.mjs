// `servers[].readCalls`: one generic tool (a Wix site's `CallWixSiteAPI`, an HTTP method and a URL) whose calls are
// a read or a write by their arguments. The schema holds the rules to what the head can honour, and the render
// hands them to the head with the tool allowed by name: the head asks for any call of the tool that is no listed read.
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

const QUERY = "^https://www\\.wixapis\\.com/(wix-data/v2/items|blog/v3/posts)/query(\\?[^#]*)?$";

const wixReadCalls = () => [
  { tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["GET"] }] },
  { tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["POST"] }, { argument: "url", pattern: QUERY }] },
];

function loadWith(mutate) {
  const raw = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  const wix = raw.servers.find((s) => s.name === "gws-personal");
  // A server the product knows nothing of, so the file's rules are the only ones.
  delete wix.hosted;
  delete wix.fileLinks;
  wix.gateUnclassified = true;
  wix.readTools = [];
  wix.writeTools = [];
  wix.approval = { ask: [], deny: [] };
  wix.readCalls = wixReadCalls();
  mutate?.(wix);
  const dir = mkdtempSync(join(tmpdir(), "read-calls-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw));
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the render hands the head its rules under the full tool name and writes no allow entry for the tool", () => {
  const rendered = parseYaml(renderLibrechat(loadWith())).endpoints.agents.toolApproval;
  // The head allows the tool itself from the rules it loaded: a head without them finds the tool unlisted and asks.
  assert.ok(!rendered.allow.some((pattern) => pattern.startsWith("CallWixSiteAPI")));
  assert.ok(!rendered.ask.some((pattern) => pattern.startsWith("CallWixSiteAPI")));
  assert.deepEqual(
    rendered.readCalls.map((rule) => rule.tool),
    ["CallWixSiteAPI_mcp_gws-personal", "CallWixSiteAPI_mcp_gws-personal"],
  );
  assert.deepEqual(rendered.readCalls[0].when, [{ argument: "method", oneOf: ["GET"] }]);
  assert.equal(rendered.readCalls[1].when[1].pattern, QUERY);
});

test("a tenant with no readCalls renders no readCalls key", () => {
  const rendered = parseYaml(renderLibrechat(loadWith((wix) => { wix.readCalls = []; }))).endpoints.agents.toolApproval;
  assert.ok(!("readCalls" in rendered));
});

test("doctor counts a tool with readCalls as classified", () => {
  const wix = loadWith().servers.find((s) => s.name === "gws-personal");
  assert.deepEqual(unclassifiedTools(wix, [{ name: "CallWixSiteAPI" }, { name: "SearchSiteApiDocs" }]).map((t) => t.name), ["SearchSiteApiDocs"]);
});

test("an unanchored pattern is refused, naming the argument", () => {
  for (const pattern of ["wixapis\\.com/items/query", "^https://x/items/query", "https://x/items/query$"]) {
    assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern }] }]; }), /"url".*anchored/, pattern);
  }
});

test("a pattern ending in an escaped dollar, one that does not compile and one that backtracks without end are refused", () => {
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: "^https://x/a\\$" }] }]; }), /unescaped/);
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: "^https://x/[a$" }] }]; }), /does not compile/);
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: "^(a+)+$" }] }]; }), /quantified group/);
});

test("a pattern that can backtrack without end is refused: a quantified group, an optional group holding an alternation or a group, a backreference, a lookahead", () => {
  for (const pattern of ["^(a|a)+$", "^((a+))+$", "^(a*)*$", "^(a|b){2,}$", "^((a|b)c)?$", "^(a|b)?$", "^(a)\\1$", "^(?=a)a$", "^[]a]$"]) {
    assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern }] }]; }), /"url"/, pattern);
  }
  assert.doesNotThrow(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "url", pattern: QUERY }] }]; }));
});

test("a condition sets exactly one of oneOf and pattern", () => {
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "method" }] }]; }), /exactly one of oneOf and pattern/);
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["GET"], pattern: "^GET$" }] }]; }), /exactly one of oneOf and pattern/);
});

test("a rule needs a condition, a plain tool name and a plain argument name", () => {
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [] }]; }));
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "Call*", when: [{ argument: "method", oneOf: ["GET"] }] }]; }), /tool name/);
  assert.throws(() => loadWith((wix) => { wix.readCalls = [{ tool: "CallWixSiteAPI", when: [{ argument: "meth od", oneOf: ["GET"] }] }]; }), /plain identifier/);
});

test("a server lists at most 32 rules", () => {
  const rule = { tool: "CallWixSiteAPI", when: [{ argument: "method", oneOf: ["GET"] }] };
  assert.doesNotThrow(() => loadWith((wix) => { wix.readCalls = Array.from({ length: 32 }, () => rule); }));
  assert.throws(() => loadWith((wix) => { wix.readCalls = Array.from({ length: 33 }, () => rule); }));
});

test("readCalls needs gateUnclassified, since nothing would ask for the other calls", () => {
  assert.throws(() => loadWith((wix) => { wix.gateUnclassified = false; }), /readCalls.*gateUnclassified/);
});

test("a tool also classified by name in readTools, writeTools or approval is refused rather than silently gated or opened", () => {
  for (const mutate of [
    (wix) => { wix.gateUnclassified = true; wix.readTools = ["Call*"]; },
    (wix) => { wix.writeTools = ["CallWixSiteAPI"]; },
    (wix) => { wix.approval = { ask: ["CallWixSiteAPI"], deny: [] }; },
  ]) {
    assert.throws(() => loadWith(mutate), /readCalls.*CallWixSiteAPI.*classify by name/);
  }
});
