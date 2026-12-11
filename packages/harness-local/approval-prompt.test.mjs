// LOR-1120: omp's approval prompt as the supervisor reads it. The samples are the text of `requestApproval` in omp 19.4.1 (`tools/approval.ts`) for a host with no approval dialog (RPC).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseApprovalPrompt } from "./approval-prompt.mjs";

const prompt = (title, options) => parseApprovalPrompt({ method: "select", title, options });

test("the mode's own prompt: the tool, no reason, the command; a yes for this call, one for the session, and a no", () => {
  assert.deepEqual(prompt("Allow tool: bash\nCommand: pnpm test", ["Approve", "Approve bash for this session", "Deny"]), {
    tool: "bash", source: "mode", rule: "", detail: "Command: pnpm test", choices: { once: "Approve", deny: "Deny", session: "Approve bash for this session" },
  });
});

test("a bash.patterns rule, a restricted folder and a critical command say what made omp ask, and offer a yes for this call and a no only", () => {
  const pattern = prompt("Allow tool: bash\nReason: Prompt required by bash pattern: git push*\nCommand: git push origin HEAD", ["Approve", "Deny"]);
  assert.deepEqual([pattern.source, pattern.rule, pattern.detail, pattern.choices], ["pattern", "git push*", "Command: git push origin HEAD", { once: "Approve", deny: "Deny" }]);
  const folder = prompt("Allow tool: read\nReason: Restricted folder: ~/private-notes\nArguments:\n{\n  \"path\": \"~/private-notes/a\"\n}", ["Approve", "Deny"]);
  assert.deepEqual([folder.source, folder.rule], ["restricted", "~/private-notes"]);
  assert.equal(folder.detail, 'Arguments:\n{\n  "path": "~/private-notes/a"\n}');
  assert.deepEqual(prompt("Allow tool: bash\nReason: Critical pattern detected\nCommand: rm -rf /", ["Approve", "Deny"]).source, "critical");
  const other = prompt("Allow tool: ssh\nReason: a tool's own reason\nCommand: x", ["Approve", "Deny"]);
  assert.deepEqual([other.source, other.rule], ["other", "a tool's own reason"]);
  assert.equal(prompt("Allow tool: read\nReason: target not yet approved", ["Approve", "Deny"]).source, "target");
});

test("an MCP tool's origin row is not its detail, and its arguments are", () => {
  const mcp = prompt("Allow tool: mcp__assistant_tell_owner\nOrigin: MCP server tool\nArguments:\n{\n  \"text\": \"hi\"\n}", ["Approve", "Approve mcp__assistant_tell_owner for this session", "Deny"]);
  assert.equal(mcp.tool, "mcp__assistant_tell_owner");
  assert.equal(mcp.detail, 'Arguments:\n{\n  "text": "hi"\n}');
});

test("ask and remember: a folder grant, the exact target, this call only; the across-sessions answers are read past, never chosen", () => {
  const read = prompt("Allow tool: read\nArguments:\n{ \"path\": \"/w/a.txt\" }", ["Approve Directory: /w", "Approve File", "Always Approve Directory: /w", "Always Approve File", "Approve Once", "Deny"]);
  assert.deepEqual(read.choices, { once: "Approve Once", deny: "Deny", folder: "Approve Directory: /w", target: "Approve File" });
  const web = prompt("Allow tool: read\nArguments:\n{ \"path\": \"http://localhost:3000\" }", ["Approve", "Always Approve", "Approve Once", "Deny"]);
  assert.deepEqual(web.choices, { once: "Approve Once", deny: "Deny", target: "Approve" }, "for a directory or URL target the exact grant is called Approve beside Approve Once");
});

test("anything that is not that prompt is not one: another select, no Deny, no yes, no header", () => {
  assert.equal(prompt("Which colour?", ["red", "blue"]), null);
  assert.equal(prompt("Allow tool: bash\nCommand: ls", ["Approve"]), null, "no way to say no");
  assert.equal(prompt("Allow tool: bash\nCommand: ls", ["Deny"]), null, "no way to say yes");
  assert.equal(prompt("allow tool: bash", ["Approve", "Deny"]), null);
  assert.equal(prompt(undefined, undefined), null);
  assert.equal(parseApprovalPrompt(null), null);
});
