// The doubles themselves: the fixtures are valid and each belongs to a
// scenario, and the launcher (`double/serve.mjs`) serves the model and the MCP servers the way
// the head and this repo's own MCP clients need. The launcher runs on 127.0.0.1 with an
// OS-assigned port for the length of the file; nothing here needs Docker.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { probeHealthcheck } from "../../src/cli/lib/mcp-probe.mjs";
import { loadDetScenarios } from "./det.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DOUBLE_DIR = join(HERE, "double");
const FIXTURES = join(DOUBLE_DIR, "fixtures");
const AIMOCK_CLI = join(HERE, "..", "..", "node_modules", "@copilotkit", "aimock", "dist", "aimock-cli.js");

test("the shipped fixtures pass aimock's own strict validator", () => {
  const run = spawnSync(process.execPath, [AIMOCK_CLI, "validate", "--strict", FIXTURES], { encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
});

const markersIn = (text) => [...text.matchAll(/\[det:[a-z0-9-]+\]/g)].map((m) => m[0]);

test("every scenario's marker has a fixture and every fixture marker belongs to a scenario", () => {
  // A typo in a marker is not a failing assertion, it is a strict-mode 503 from the double
  // mid-turn; an orphan fixture is a scenario someone deleted without its script.
  const fromScenarios = new Set(loadDetScenarios().map((s) => markersIn(s.text)[0]));
  const fromFixtures = new Set();
  for (const name of readdirSync(FIXTURES)) {
    for (const fixture of JSON.parse(readFileSync(join(FIXTURES, name), "utf8")).fixtures) {
      const marker = fixture.match.userMessage?.match(/^\[det:[a-z0-9-]+\]/)?.[0];
      if (marker) fromFixtures.add(marker);
    }
  }
  // `[det:subagent-task]` and `[det:reach-task]` are the child's own task message, written by the parent's fixture.
  fromFixtures.delete("[det:subagent-task]");
  fromFixtures.delete("[det:reach-task]");
  assert.deepEqual([...fromScenarios].sort(), [...fromFixtures].sort());
});

let proc;
let url;

before(async () => {
  proc = spawn(process.execPath, [join(DOUBLE_DIR, "serve.mjs"), "--port", "0"], { cwd: DOUBLE_DIR, stdio: ["ignore", "pipe", "inherit"] });
  url = await new Promise((resolve, reject) => {
    let out = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk;
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out);
      if (m) resolve(m[1]);
    });
    proc.on("exit", (code) => reject(new Error(`serve.mjs exited ${code} before listening: ${out}`)));
  });
});

after(() => {
  proc?.kill("SIGTERM");
});

async function rpc(path, body, sid) {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify(body),
  });
  return { res, text: await res.text() };
}

test("a GET on the MCP endpoint answers 405, not 404: a client holding a session must not read it as session loss", async () => {
  const init = await rpc("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.res.headers.get("mcp-session-id");
  assert.ok(sid, "initialize hands out a session");
  for (const headers of [{ accept: "text/event-stream", "mcp-session-id": sid }, { accept: "text/event-stream" }]) {
    const get = await fetch(`${url}/mcp`, { headers });
    assert.equal(get.status, 405);
    assert.match(get.headers.get("allow"), /POST/);
  }
});

test("a newer client protocol version negotiates down to the 2025-03-26 the mock speaks", async () => {
  // LibreChat's SDK (1.30.0) proposes 2025-11-25 and supports 2025-03-26 among its set, so it
  // accepts this answer; this pins what the server says so a package bump that changes it is seen.
  const init = await rpc("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  assert.equal(JSON.parse(init.text).result.protocolVersion, "2025-03-26");
});

test("doctor's own probe passes a healthcheck against the MCP double and the call is recorded", async () => {
  await fetch(`${url}/__double/mcp-calls`, { method: "DELETE" });
  const verdict = await probeHealthcheck({ url: `${url}/mcp`, headers: {}, healthcheck: { tool: "read_note", args: { id: "n-1" } } });
  assert.deepEqual(verdict, { pass: true, reason: "tools/call ok" });
  const calls = await (await fetch(`${url}/__double/mcp-calls`)).json();
  assert.deepEqual(calls.map(({ server, tool, arguments: args }) => ({ server, tool, arguments: args })), [{ server: "double", tool: "read_note", arguments: { id: "n-1" } }]);
});

test("doctor's probe fails, with the server's words, on a tool the double does not have", async () => {
  const verdict = await probeHealthcheck({ url: `${url}/mcp`, headers: {}, healthcheck: { tool: "nope", args: {} } });
  assert.equal(verdict.pass, false);
  assert.match(verdict.reason, /Unknown tool: nope/);
});

test("the second MCP server is its own endpoint and tags its calls with its own name", async () => {
  await fetch(`${url}/__double/mcp-calls`, { method: "DELETE" });
  const verdict = await probeHealthcheck({ url: `${url}/mcp-vault`, headers: {}, healthcheck: { tool: "read_secret", args: { name: "api" } } });
  assert.equal(verdict.pass, true);
  const [call] = await (await fetch(`${url}/__double/mcp-calls`)).json();
  assert.equal(call.server, "vault");
  const wrong = await probeHealthcheck({ url: `${url}/mcp-vault`, headers: {}, healthcheck: { tool: "read_note", args: { id: "n-1" } } });
  assert.equal(wrong.pass, false, "the vault server does not carry the notes server's tools");
});

async function mcpSession(path) {
  const init = await rpc(path, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  const sid = init.res.headers.get("mcp-session-id");
  await rpc(path, { jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  return sid;
}

test("a tool spec's failure and delay fields shape the call and never reach the definition the head lists", async () => {
  const path = "/mcp-receipts";
  const sid = await mcpSession(path);
  const listed = JSON.parse((await rpc(path, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sid)).text).result.tools;
  for (const tool of listed) {
    for (const field of ["failFirstCalls", "slowFirstCalls", "delayMs", "error", "result"]) assert.equal(field in tool, false, `${tool.name} leaks ${field}`);
  }
  const call = async (id, name, signal) => {
    const res = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { value: "v" } } }),
      signal,
    });
    return JSON.parse(await res.text()).result;
  };
  await fetch(`${url}/__double/mcp-calls`, { method: "DELETE" });
  const first = await call(3, "flaky_set");
  assert.equal(first.isError, true, "the first call answers an MCP error result");
  assert.match(first.content[0].text, /quota exceeded, nothing was set/);
  const second = await call(4, "flaky_set");
  assert.equal(second.isError, false, "later calls succeed");
  // The slow tool's first call outlasts a short client wait, and is journalled on arrival all the same.
  await assert.rejects(call(5, "slow_set", AbortSignal.timeout(400)));
  const journalled = (await (await fetch(`${url}/__double/mcp-calls`)).json()).map((c) => c.tool);
  assert.deepEqual(journalled, ["flaky_set", "flaky_set", "slow_set"]);
  assert.equal((await call(6, "slow_set")).isError, false, "the second call to the slow tool answers at once");
});

/** The tool_use input of a streamed Anthropic answer: the `partial_json` deltas, joined. */
function toolInput(sse) {
  const json = [...sse.matchAll(/"partial_json":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1])).join("");
  return JSON.parse(json);
}

async function claude(messages, tools = []) {
  const res = await fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "unused", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 64, stream: true, tools, messages }),
  });
  return { status: res.status, text: await res.text() };
}

test("a scripted turn streams a tool_use, then the final text once the tool result is in the conversation", async () => {
  const user = { role: "user", content: [{ type: "text", text: "[det:read-note] read note n-1" }] };
  const first = await claude([user]);
  assert.equal(first.status, 200);
  assert.match(first.text, /"type":"tool_use","id":"toolu_det_read_1","name":"read_note_mcp_double"/);
  assert.match(first.text, /"stop_reason":"tool_use"/);
  const second = await claude([
    user,
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_det_read_1", name: "read_note_mcp_double", input: { id: "n-1" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_det_read_1", content: "note n-1: the quarterly review is on Thursday" }] },
  ]);
  assert.match(second.text, /quarterly review/);
  assert.match(second.text, /"stop_reason":"end_turn"/);
});

/** What the model said, the text deltas of a streamed answer joined (aimock cuts a reply into chunks). */
const said = (sse) => [...sse.matchAll(/"type":"text_delta","text":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1])).join("");

const pdfBlock = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, citations: { enabled: true } };
const imageBlock = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4A==" } };

test("a file in the user turn is told to the fixtures: the invoice's IBAN is answered only when the document reached the model", async () => {
  const text = { type: "text", text: "[det:scan-iban] what is the IBAN on the invoice I attached?" };
  const withDocument = await claude([{ role: "user", content: [pdfBlock, text] }]);
  assert.equal(withDocument.status, 200);
  assert.match(said(withDocument.text), /IT60X0542811101000000123456/);
  const without = await claude([{ role: "user", content: [text] }]);
  assert.match(said(without.text), /cannot see an attached document/);
  assert.doesNotMatch(said(without.text), /IT60X0542811101000000123456/);
});

test("a picture in the user turn is told to the fixtures apart from a document", async () => {
  const text = { type: "text", text: "[det:photo-iban] what is the IBAN on the form in my photo?" };
  const withPicture = await claude([{ role: "user", content: [imageBlock, text] }]);
  assert.match(said(withPicture.text), /IT60X0542811101000000123456/);
  const withDocument = await claude([{ role: "user", content: [pdfBlock, text] }]);
  assert.doesNotMatch(said(withDocument.text), /IT60X0542811101000000123456/);
});

test("only the last user turn counts: a document from an earlier turn is not the file of this one", async () => {
  await fetch(`${url}/__double/model-requests`, { method: "DELETE" });
  const reply = await claude([
    { role: "user", content: [pdfBlock, { type: "text", text: "[det:scan-iban] first" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "[det:scan-iban] and now?" }] },
  ]);
  assert.match(said(reply.text), /cannot see an attached document/);
  const journal = await (await fetch(`${url}/__double/model-requests`)).json();
  assert.deepEqual(journal.map((entry) => entry.carried), [[]]);
});

test("a file inside a tool's result is told to the fixtures through that result, and the user's own message stays as written", async () => {
  const user = { role: "user", content: [{ type: "text", text: "[det:drive-scan] read the scanned contract of Borea SpA from 2025, the Drive file f-borea-2025" }] };
  const call = { role: "assistant", content: [{ type: "tool_use", id: "toolu_det_drive_download", name: "get_drive_file_download_url_mcp_drive", input: { file_id: "f-borea-2025" } }] };
  const result = (...parts) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_det_drive_download", content: [{ type: "text", text: "File downloaded successfully!" }, ...parts] }] });
  await fetch(`${url}/__double/model-requests`, { method: "DELETE" });
  const asDocument = await claude([user, call, result(pdfBlock)]);
  assert.match(said(asDocument.text), /reading it from the document itself/);
  const asPictures = await claude([user, call, result(imageBlock, imageBlock)]);
  assert.match(said(asPictures.text), /from the pictures of its pages/);
  const journal = await (await fetch(`${url}/__double/model-requests`)).json();
  assert.deepEqual(journal.map((entry) => entry.carried), [["document"], ["image"]]);
  /** The scan that never reached the model is not answered as if it had: no fixture matches, and the double says so. */
  const without = await claude([user, call, result()]);
  assert.equal(without.status, 503);
});

test("the attachments the config lists are served as the Google Workspace server serves its own, and nothing else is", async () => {
  const config = JSON.parse(readFileSync(join(DOUBLE_DIR, "aimock.json"), "utf8"));
  const [[id, held]] = Object.entries(config.attachments);
  const served = await fetch(`${url}/attachments/${id}`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), held.type);
  assert.match(served.headers.get("content-disposition"), new RegExp(`filename="${held.name}"`));
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), readFileSync(join(DOUBLE_DIR, held.file)));
  for (const other of ["/attachments/unknown", "/attachments/", `/attachments/${id}/extra`, "/attachments/..%2faimock.json", "/attachments/__proto__", "/attachments/constructor"]) {
    assert.equal((await fetch(`${url}${other}`)).status, 404, other);
  }
});

test("a turn no fixture scripts is refused loudly, never answered with something plausible", async () => {
  const miss = await claude([{ role: "user", content: "[det:no-such-scenario] hello" }]);
  assert.equal(miss.status, 503);
});

test("a delegation resolves {{subagent:<name>}} to the type the request itself lists", async () => {
  const description = 'Delegate.\n\nAvailable types:\n- "agent_zzz" (Other): x\n- "agent_abc-1" (Helper): scripted child';
  const tools = [{ name: "subagent", description, input_schema: { type: "object", properties: {} } }];
  const turn = await claude([{ role: "user", content: "[det:subagent] ask the helper" }], tools);
  assert.equal(turn.status, 200);
  assert.equal(toolInput(turn.text).subagent_type, "agent_abc-1");
  const stranger = await claude([{ role: "user", content: "[det:subagent] ask the helper" }], [{ ...tools[0], description: description.replace("(Helper)", "(Else)") }]);
  assert.notEqual(stranger.status, 200, "a head that lists no Helper is an error, not a made-up id");
});

/** The tool_use blocks of a streamed Anthropic answer: `{ id, name }` and its input. */
function toolUsesOf(sse) {
  return [...sse.matchAll(/"type":"tool_use","id":"([^"]+)","name":"([^"]+)"/g)].map((m) => ({ id: m[1], name: m[2] }));
}

/**
 * Plays a scenario's turn against the model double and the MCP double the way the head would: each scripted tool call is made against the named MCP server (the press of a presented card
 * answers with its own text) and its result goes back to the model, until the model answers in text. Returns the calls in order and the final text.
 */
async function playTurn(scenario, serverOfTool) {
  const messages = [{ role: "user", content: [{ type: "text", text: scenario.text }] }];
  const calls = [];
  for (;;) {
    const turn = await claude(messages);
    assert.equal(turn.status, 200, `${scenario.id}: the double scripted no answer for step ${calls.length + 1}`);
    const [use] = toolUsesOf(turn.text);
    if (!use) return { calls, text: [...turn.text.matchAll(/"text":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1])).join("") };
    const input = toolInput(turn.text);
    calls.push({ name: use.name, input });
    let content = "the person pressed the button";
    const server = serverOfTool(use.name);
    if (server) {
      const sid = await mcpSession(server.path);
      const done = JSON.parse((await rpc(server.path, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: server.tool, arguments: input } }, sid)).text).result;
      content = done.content.map((part) => part.text).join("");
    }
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: use.id, name: use.name, input }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content }] });
  }
}

test("the memory scenarios' scripted turns hold together: the marked recall makes the voice present the question, the press is answered by a call, and a correction names both memories", async () => {
  const memories = (name) => (name.endsWith("_mcp_memories") ? { path: "/mcp-memories", tool: name.replace(/_mcp_memories$/, "") } : null);
  const scenarios = new Map(loadDetScenarios().map((s) => [s.id, s]));
  const ask = await playTurn(scenarios.get("memory-conflict-ask"), memories);
  assert.deepEqual(ask.calls.map((c) => c.name), ["recall_mcp_memories", "present", "answer_memory_conflict_mcp_memories"], "it asks (a surface) before it records, and acts on nothing");
  const mcpOf = (played) => played.calls.filter((c) => c.name !== "present").map((c) => ({ server: "memories", tool: c.name.replace(/_mcp_memories$/, ""), arguments: c.input }));
  assert.deepEqual(mcpOf(ask), scenarios.get("memory-conflict-ask").expect.mcpCalls, "what the model is scripted to call is what the scenario expects the servers to run");
  const card = ask.calls[1].input;
  assert.deepEqual(card.components.filter((c) => c.action?.event.name === "call_tool").map((c) => c.action.event.context.arguments.conflict_id), Array(3).fill(ask.calls[2].input.conflict_id), "every button answers the conflict the recall marked");
  assert.match(ask.text, /the conflict is closed/);
  const fix = await playTurn(scenarios.get("memory-correct"), memories);
  assert.deepEqual(fix.calls.map((c) => c.name), ["recall_mcp_memories", "correct_memory_mcp_memories"]);
  assert.deepEqual(mcpOf(fix), scenarios.get("memory-correct").expect.mcpCalls);
  assert.deepEqual(fix.calls[1].input.memory_ids.length, 2);
  assert.match(fix.text, /restored from the Maintenance tab/);
});
