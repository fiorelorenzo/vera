// The cases of the contract: what the runner relies on omp to do over RPC. Each has the model's part (`reply`, what the loopback stub answers) and the runner's (`run`).
// `ctx` comes from `harness.mjs`: `launch()` starts omp (the real one, or the fake replaying this case's golden transcript) and `requests` holds what reached the stub,
// null when there is no model behind the process.
import assert from "node:assert/strict";
import { lastText } from "../model-stub.mjs";

export const SESSION_ID = "00000000-0000-4000-8000-000000000001";

const TURN_MS = 90_000;

/** Resolves with the first frame that matches, or fails after `ms`. Register it before the command that provokes the frame. */
export function nextFrame(client, match, ms = TURN_MS) {
  return new Promise((resolve, reject) => {
    const done = (error, frame) => {
      clearTimeout(timer);
      client.off("frame", onFrame);
      error ? reject(error) : resolve(frame);
    };
    const onFrame = (frame) => match(frame) && done(null, frame);
    const timer = setTimeout(() => done(new Error(`no such frame in ${ms} ms`)), ms);
    client.on("frame", onFrame);
  });
}

const settled = (client) => nextFrame(client, (f) => f.type === "session_settled");
const firstDelta = (client) => nextFrame(client, (f) => f.type === "message_update" && f.assistantMessageEvent?.type === "text_delta");

export function askOwnerTool(calls = []) {
  return {
    name: "ask_owner",
    description: "Ask the owner a question. The answer arrives later as a message.",
    parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    execute: async (input) => {
      calls.push(input);
      return "Sent to the owner; end your turn.";
    },
  };
}

/** A started omp with the run's session open, the event filter set and the host tools registered. */
async function opened(ctx, tools = [askOwnerTool()]) {
  const client = await ctx.launch();
  await client.start();
  const session = await client.openSession(ctx.sessionDir, SESSION_ID);
  await client.setEventFilter();
  await client.setHostTools(tools);
  return { client, session };
}

const SLOW_TEXT = "one two three four five six seven eight nine ten eleven twelve";

export const SCENARIOS = {
  ready: {
    reply: () => ({ text: "unused" }),
    async run(ctx) {
      const client = await ctx.launch();
      const { protocolVersion } = await client.start();
      assert.equal(protocolVersion, 2);
      const first = await client.openSession(ctx.sessionDir, SESSION_ID);
      assert.equal(first.resumed, false);
      assert.equal(first.sessionId, SESSION_ID);
      const again = await client.openSession(ctx.sessionDir, SESSION_ID);
      assert.equal(again.sessionFile, first.sessionFile, "opening the open session changes nothing");
      await client.setEventFilter();
      await client.setHostTools([askOwnerTool()]);
      const state = await client.getState();
      assert.equal(`${state.model.provider}/${state.model.id}`, "stub/stub-model");
      assert.ok(state.dumpTools.some((tool) => (tool.name ?? tool) === "ask_owner"), "the host tool is a tool of its own");
    },
  },

  reopen: {
    reply: (request) => (lastText(request, "user").includes("HANG") && !lastText(request, "user").includes("again") ? { text: "streaming until killed", hang: true } : { text: "back again" }),
    async run(ctx) {
      const first = await opened(ctx);
      const delta = firstDelta(first.client);
      void first.client.prompt("HANG");
      await delta;
      await ctx.kill(first.client);
      const second = await opened(ctx);
      assert.equal(second.session.resumed, true, "the killed run's session is continued");
      assert.equal(second.session.sessionId, SESSION_ID);
      const over = settled(second.client);
      assert.equal((await second.client.prompt("carry on again")).status, "completed");
      await over;
      if (ctx.requests) assert.ok(ctx.requests.at(-1).messages.some((m) => JSON.stringify(m.content).includes("HANG")), "the turn before the kill is in the conversation");
    },
  },

  "host-tool": {
    reply: (request) => (request.messages.at(-1).role === "tool" ? { text: "asked" } : { toolCalls: [{ name: "ask_owner", arguments: { question: "which?" } }] }),
    async run(ctx) {
      const calls = [];
      const { client } = await opened(ctx, [askOwnerTool(calls)]);
      const over = settled(client);
      assert.equal((await client.prompt("ASK")).status, "completed");
      await over;
      assert.deepEqual(calls, [{ question: "which?" }], "the runner executed the call");
      if (ctx.requests) {
        assert.equal(ctx.requests.length, 2);
        assert.match(lastText(ctx.requests[1], "tool"), /end your turn/, "the runner's answer reached the model");
      }
    },
  },

  "prompt-order": {
    reply: () => ({ text: "hello from the stub" }),
    async run(ctx) {
      const { client } = await opened(ctx);
      const seen = [];
      client.on("received", (f) => seen.push(f.type === "response" ? `response:${f.command}` : f.type));
      const over = settled(client);
      const result = await client.prompt("hello");
      await over;
      assert.equal(result.status, "completed");
      assert.equal(result.sessionSettled, true);
      const order = ["response:prompt", "agent_start", "agent_end", "prompt_result", "session_settled"];
      assert.deepEqual(seen.filter((kind) => order.includes(kind)), order);
      const stats = await client.getSessionStats();
      assert.ok(stats.cost > 0 && stats.tokens.total > 0, "a priced model reports what the turn cost");
    },
  },

  abort: {
    reply: () => ({ text: "a stream that never ends", hang: true }),
    async run(ctx) {
      const { client } = await opened(ctx);
      const delta = firstDelta(client);
      const turn = client.prompt("HANG");
      await delta;
      const over = settled(client);
      const at = Date.now();
      await client.abort();
      assert.equal((await turn).status, "aborted");
      assert.ok(Date.now() - at < 15_000, "a hanging stream is let go within 15 seconds");
      await over;
    },
  },

  steer: {
    reply: (request) => (request.messages.at(-1).role === "user" && lastText(request, "user").includes("STEERED") ? { text: "steered" } : { text: SLOW_TEXT, chunkDelayMs: 200 }),
    async run(ctx) {
      const { client } = await opened(ctx);
      const delta = firstDelta(client);
      const over = settled(client);
      const turn = client.prompt("SLOW");
      await delta;
      await client.steer("STEERED");
      assert.equal((await turn).status, "completed");
      await over;
      if (ctx.requests) assert.match(lastText(ctx.requests.at(-1), "user"), /STEERED/, "the steering message reached the model in this turn");
    },
  },

  "follow-up": {
    reply: (request) => (lastText(request, "user") === "FOLLOW" ? { text: "followed" } : { text: SLOW_TEXT, chunkDelayMs: 200 }),
    async run(ctx) {
      const { client } = await opened(ctx);
      const results = [];
      client.on("received", (f) => f.type === "prompt_result" && results.push(f.status));
      const delta = firstDelta(client);
      const over = settled(client);
      const turn = client.prompt("SLOW");
      await delta;
      await client.followUp("FOLLOW");
      await turn;
      await over;
      assert.deepEqual(results, ["completed"], "the follow-up is part of the prompt's work");
      if (ctx.requests) {
        assert.equal(ctx.requests.length, 2);
        assert.equal(lastText(ctx.requests[1], "user"), "FOLLOW");
      }
    },
  },

  "cost-cap": {
    maxCostUsd: 0.05,
    // 100,000 tokens in at 1,000 dollars a million: the first answer is already 100 dollars.
    reply: () => ({ toolCalls: [{ name: "bash", arguments: { command: "true" } }], usage: { prompt_tokens: 100_000, completion_tokens: 1000 } }),
    async run(ctx) {
      const { client } = await opened(ctx);
      const over = settled(client);
      const result = await client.prompt("COST");
      await over;
      assert.equal(result.status, "error");
      assert.equal(result.error.code, "cost_cap");
      if (ctx.requests) assert.equal(ctx.requests.length, 1, "no request is sent past the cap");
    },
  },

  "quiet-start": {
    reply: () => ({ text: "quiet" }),
    async run(ctx) {
      const frames = [];
      const { client } = await opened(ctx);
      client.on("frame", (f) => frames.push(f.type));
      await client.getState();
      if (ctx.requests) assert.equal(ctx.requests.length, 0, "nothing asked the model anything before the first prompt");
      const over = settled(client);
      assert.equal((await client.prompt("hello")).status, "completed");
      await over;
      assert.deepEqual(frames.filter((type) => type === "notice" || type === "extension_ui_request"), []);
      if (ctx.requests) {
        assert.equal(ctx.requests.length, 1, "one turn, one request");
        // The model catalog is the one host omp 19.8.6 still asks for; the lane's proxy answers it with an error and records it.
        assert.deepEqual(ctx.outbound().filter((call) => call !== "CONNECT catalog.stencil.so:443"), [], "no update, telemetry or catalog call beside it");
      }
    },
  },
};
