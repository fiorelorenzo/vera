import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contractOf, contractProblems, installationSkillTexts, rememberContracts, reportToolContracts } from "./tool-contracts.mjs";

const schema = (args, required = [], results = null) => ({
  inputSchema: { type: "object", properties: Object.fromEntries(args.map((a) => [a, { type: "string" }])), required },
  ...(results ? { outputSchema: { type: "object", properties: Object.fromEntries(results.map((a) => [a, { type: "string" }])) } } : {}),
});
const tools = (map) => Object.fromEntries(Object.entries(map).map(([key, t]) => [key, { server: key.split("_mcp_")[1], contract: contractOf(t) }]));
const SITE = { CallSiteAPI_mcp_site: schema(["method", "url", "body", "reason", "sourceDocUrl"], ["method", "url", "reason"]) };
const problems = (text, memory) => contractProblems({ where: "skill", text }, memory).map((p) => `${p.line} ${p.tool}: ${p.problem}`);
const now = (map, before = {}, read = ["site", "mail", "drive"]) => rememberContracts(before, tools(map), new Set(read));

test("an explicit call that names an argument the tool does not take, or leaves out a required one, is named with its line", () => {
  const memory = now(SITE);
  assert.deepEqual(problems('Intro.\n\n`CallSiteAPI { method: "GET", url: "https://x.test/a,b", siteUrl: "x", reason: "why" }`', memory), ["3 CallSiteAPI: it takes no `siteUrl`"]);
  assert.deepEqual(problems('Call `CallSiteAPI({ "method": "GET", "url": "/v1" })`.', memory), []);
  assert.deepEqual(problems('Call `CallSiteAPI(method: "GET", url: "/v1")`.', memory), ["1 CallSiteAPI: the call leaves out `reason`, which it requires"]);
  assert.deepEqual(problems("Call `CallSiteAPI { method, url, ... }` with `CallSiteAPI (a write asks first)`.", memory), []);
});

test("prose that writes a real argument wrongly next to the tool is named, and the same words about another tool are not", () => {
  const memory = now({ ...SITE, send_file_mcp_mail: schema(["sourceDocUrls", "to"]) });
  assert.deepEqual(problems("- `CallSiteAPI` with a `sourceDocUrls` list, one per page", memory), ["1 CallSiteAPI: it takes `sourceDocUrl`, not `sourceDocUrls`"]);
  assert.deepEqual(problems("- `CallSiteAPI`: method, url, `reason`\n- `send_file` takes `sourceDocUrls`", memory), []);
  assert.deepEqual(problems("`CallSiteAPI` answers `{ siteId, name }` and a `source_doc_url`; 2CallSiteAPI is no tool", memory), [], "what a tool answers is no argument");
  assert.deepEqual(problems("Put what `CallSiteAPI` found into `send_file`'s `sourceDocUrls`.", memory), []);
});

test("an argument, a declared result or a tool the server dropped is remembered across syncs and named where a text still describes it", () => {
  const first = now({ find_files_mcp_drive: schema(["query", "corpus_id"], [], ["link", "name"]), old_door_mcp_drive: schema(["id"]) });
  const later = now({ find_files_mcp_drive: schema(["query"], [], ["name"]) }, first);
  const again = now({ find_files_mcp_drive: schema(["query"], [], ["name"]) }, later);
  const text = "Pass `corpus_id` to `find_files`.\n\nThen `old_door`.\n\nNothing about corpus_id here.";
  for (const memory of [later, again]) assert.deepEqual(problems(text, memory), ["1 find_files: it no longer takes `corpus_id`", "3 old_door: the tool is gone from its server"]);
  assert.deepEqual(problems("`find_files` answers a `file_link`", later), []);
  const back = now({ find_files_mcp_drive: schema(["query", "corpus_id"]), old_door_mcp_drive: schema(["id"]) }, again);
  assert.deepEqual(problems(text, back), [], "what came back is no longer lost");
});

test("a server that did not answer loses nothing, and one the tenant no longer has is forgotten", () => {
  const first = now({ old_door_mcp_drive: schema(["id"]) });
  const silent = rememberContracts(first, {}, new Set(), new Set(["drive"]));
  assert.deepEqual(problems("Use `old_door`.", silent), []);
  assert.deepEqual(rememberContracts(first, {}, new Set(), new Set(["site"])).tools, {});
});

test("a result the product changed is named where a text still promises the old one", () => {
  const memory = now({ get_gmail_attachment_content_mcp_mail: schema(["message_id", "attachment_id"]) });
  assert.match(problems("`get_gmail_attachment_content` answers a local link: import it.", memory)[0], /a file of the conversation/);
  assert.deepEqual(problems("`get_gmail_attachment_content` answers a file, not a local link.", memory), []);
});

test("a tool whose name is an ordinary word counts only by its full key, and either of two servers' tools may be the one described", () => {
  const memory = now({ run_mcp_site: schema(["code"], ["code"]), get_mail_mcp_mail: schema(["id"]), get_mail_mcp_drive: schema(["message_id"]) });
  assert.deepEqual(problems("Then run { it } again. Call `run_mcp_site { script }`.", memory), ["1 run_mcp_site: it takes no `script`", "1 run_mcp_site: the call leaves out `code`, which it requires"]);
  assert.deepEqual(problems("`get_mail { message_id }`", memory), []);
});

test("every skill a voice gets is read with its references: the product's, the team's and each person's, not one for coding agents alone", () => {
  const root = mkdtempSync(join(tmpdir(), "contracts-"));
  const put = (...path) => {
    mkdirSync(join(root, ...path.slice(0, -1)), { recursive: true });
    writeFileSync(join(root, ...path), path.at(-1) === "SKILL.md" ? `---\nname: ${path.at(-2)}\ndescription: x\nmetadata:\n  voices: [${path.at(-2) === "machine-only" ? "" : "chat"}]\n---\n\nx\n` : "x");
  };
  put("product", "head", "one", "SKILL.md");
  put("skills", "team", "two", "SKILL.md");
  put("skills", "people", "k1", "skills", "three", "SKILL.md");
  put("skills", "people", "k1", "skills", "three", "references", "more.md");
  put("skills", "people", "k1", "skills", "machine-only", "SKILL.md");
  const where = installationSkillTexts({ productDir: join(root, "product"), skillsDir: join(root, "skills") }).map((t) => t.where);
  assert.deepEqual(where, ["product skill head/one", "team skill/two", "library skill k1/three", "library skill k1/three/references/more.md"]);
  assert.equal(installationSkillTexts({ productDir: join(root, "product"), skillsDir: null }).length, 1);
});

test("the report names prompts and shared skills, only counts a person's own, and survives a broken state file and a broken skills directory", () => {
  const root = mkdtempSync(join(tmpdir(), "contracts-"));
  const skill = (dir, name) => {
    mkdirSync(join(root, dir, name), { recursive: true });
    writeFileSync(join(root, dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: x\nmetadata:\n  voices: [chat]\n---\n\n\`CallSiteAPI { nothing }\`\n`);
  };
  skill("product/head", "ours");
  skill("skills/people/person-key-1/skills", "private-matter");
  const stateFile = join(root, "tool-contracts.json");
  writeFileSync(stateFile, '{"tools": {"trunc');
  const run = (extra = {}) => {
    const lines = [];
    reportToolContracts({ tools: tools(SITE), servers: ["site"], prompts: [{ where: "prompt of chat", text: "`CallSiteAPI { method, url, reason }`" }], productDir: join(root, "product"), skillsDir: join(root, "skills"), stateFile, write: true, warn: (l) => lines.push(l), log: (l) => lines.push(l), ...extra });
    return lines.join("\n");
  };
  const said = run();
  assert.match(said, /product skill head\/ours, line 8: describes CallSiteAPI/);
  assert.match(said, /2 line\(s\) of people's own library skills/);
  assert.doesNotMatch(said, /private-matter|person-key-1/);
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).problems.filter((p) => p.where.includes("private-matter")).length, 2);
  symlinkSync(join(root, "nowhere"), join(root, "skills", "people", "person-key-1", "skills", "dangling"));
  assert.match(run(), /were not checked against the tools|2 line\(s\)/);
  assert.doesNotThrow(() => run({ stateFile: join(root, "no", "such", "dir.json") }));
});
