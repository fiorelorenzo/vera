// The client and the lane's comparison, without a binary: the fake omp plays the recorded transcripts back.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { goldenPath, runScenario } from "./contract/harness.mjs";
import { SCENARIOS } from "./contract/scenarios.mjs";
import { compare, readTranscript, writeTranscript } from "./contract/transcript.mjs";
import { FrameDecoder, OmpRpcClient } from "./rpc.mjs";

const dir = mkdtempSync(join(tmpdir(), "vera-rpc-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

for (const name of Object.keys(SCENARIOS)) {
  test(`the client drives the ${name} case`, { timeout: 60_000 }, async () => {
    const entries = await runScenario(name, { fake: goldenPath(name) });
    assert.deepEqual(compare(readTranscript(goldenPath(name)), entries).problems, []);
  });
}

/** An omp whose frames changed shape: the golden transcript with `change` applied to every frame of one type, played back. */
async function problemsWith(name, type, change) {
  const altered = readTranscript(goldenPath(name)).map((entry) => (entry.dir === "out" && entry.frame.type === type ? { ...entry, frame: change(structuredClone(entry.frame)) } : entry));
  const path = join(dir, `${name}-${type}.jsonl`);
  writeTranscript(path, altered);
  return compare(readTranscript(goldenPath(name)), await runScenario(name, { fake: path })).problems;
}

test("a field of an event under another name fails the comparison", { timeout: 60_000 }, async () => {
  const problems = await problemsWith("prompt-order", "message_update", (frame) => {
    const { delta, ...rest } = frame.assistantMessageEvent;
    return { ...frame, assistantMessageEvent: delta === undefined ? rest : { ...rest, text: delta } };
  });
  assert.ok(problems.includes("message_update:text_delta: missing assistantMessageEvent.delta: string"), problems.join("\n"));
});

test("a field that changes its type fails the comparison, and so does an event under another type", { timeout: 60_000 }, async () => {
  const retyped = await problemsWith("host-tool", "tool_execution_end", (frame) => ({ ...frame, result: JSON.stringify(frame.result) }));
  assert.ok(retyped.includes("tool_execution_end: missing result: object"), retyped.join("\n"));
  const renamed = await problemsWith("prompt-order", "turn_end", (frame) => ({ ...frame, type: "turn_finished" }));
  assert.ok(renamed.includes("turn_end: no such frame"), renamed.join("\n"));
});

test("a field omp adds is reported and fails nothing", { timeout: 60_000 }, async () => {
  const golden = readTranscript(goldenPath("prompt-order"));
  const added = golden.map((entry) => (entry.dir === "out" && entry.frame.type === "agent_start" ? { ...entry, frame: { ...entry.frame, agentId: "main" } } : entry));
  assert.deepEqual(compare(golden, added), { problems: [], additions: ["agent_start: new agentId: string"] });
});

/** An omp that is a few lines of JavaScript. */
function scripted(source, timeouts) {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, `const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");\n${source}`);
  return new OmpRpcClient({ command: process.execPath, args: [file], env: { PATH: process.env.PATH }, timeouts });
}

test("an omp that dies before ready is an error that says why, and no account reads as such", { timeout: 30_000 }, async () => {
  const client = scripted(`process.stderr.write("No default model selected. Use /login, set an API key environment variable\\n"); process.exitCode = 1;`);
  await assert.rejects(client.start(), (error) => error.exited && error.authRequired);
});

test("a dialog is refused, an unknown frame is passed on, and a turn ends when omp goes away", { timeout: 30_000 }, async () => {
  const client = scripted(`
    send({ type: "ready", supportedProtocolVersions: [1] });
    send({ type: "extension_ui_request", id: "u1", method: "confirm", title: "?" });
    process.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split("\\n").filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.type === "extension_ui_response") send({ type: "something_new", answer: message });
        else if (message.type === "prompt") { send({ id: message.id, type: "response", command: "prompt", success: true }); setImmediate(() => process.exit(1)); }
      }
    });
  `);
  const unknown = new Promise((resolve) => client.on("frame", (frame) => frame.type === "something_new" && resolve(frame)));
  await client.start();
  assert.equal((await unknown).answer.cancelled, true);
  const result = await client.prompt("work");
  assert.equal(result.status, "error");
  assert.equal(result.exited, true);
});

test("what omp said last is read before it counts as gone, even when a process it left holds its output open", { timeout: 30_000 }, async () => {
  const client = scripted(`
    import { spawn } from "node:child_process";
    spawn("sleep", ["30"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
    send({ type: "ready", supportedProtocolVersions: [1] });
    for (let n = 0; n < 3000; n++) send({ type: "notice", n });
    send({ type: "the_last_word" });
    process.exitCode = 0;
  `, { drain: 500 });
  const frames = [];
  client.on("frame", (frame) => frames.push(frame.type));
  await new Promise((resolve) => client.on("exit", resolve));
  assert.equal(frames.at(-1), "the_last_word");
  await client.close();
});

test("a frame sent in chunks is put together, and a broken sequence is refused", () => {
  const frame = { type: "big", filler: "x".repeat(1_100_000) };
  const bytes = Buffer.from(JSON.stringify(frame));
  const size = 256 * 1024;
  const count = Math.ceil(bytes.length / size);
  const chunks = Array.from({ length: count }, (_, index) => ({ type: "rpc_chunk", chunkId: "c", index, count, byteLength: bytes.length, data: bytes.subarray(index * size, (index + 1) * size).toString("base64") }));
  const decoder = new FrameDecoder();
  assert.deepEqual(chunks.map((chunk) => decoder.push(chunk)).at(-1), frame);
  const broken = new FrameDecoder();
  broken.push(chunks[0]);
  assert.throws(() => broken.push(chunks[2]), /mismatch/);
});
