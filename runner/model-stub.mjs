// A model on loopback for the contract lane: an OpenAI Chat Completions endpoint that streams whatever the caller's `reply` function says, so a real omp can be driven
// through a whole turn (text, a tool call, a slow stream, a priced usage) without any model, account or network beyond this machine.
//
//   reply(request) -> { text?, toolCalls?: [{ name, arguments }], hang?: boolean, chunkDelayMs?: number, usage?: { prompt_tokens, completion_tokens } }
//
// `request` is the parsed body omp sent (`messages`, `tools`, `model`, ...). Every request is also kept in `requests`, with the `authorization` header it came with, which is
// how a test reads what reached the model and under whose key.
// `hang` streams one piece of the text and then nothing until the client goes away (what an abort needs); `chunkDelayMs` streams `text` in pieces with that pause between them.
import { createServer } from "node:http";

export const STUB_PROVIDER = "stub";
export const STUB_MODEL = "stub-model";
/** The name of the environment variable the run's `models.yml` reads the (meaningless) key from. */
export const STUB_KEY_ENV = "VERA_STUB_KEY";

/** The `models.yml` that points omp at a stub listening on `url` (`http://host:port`). `cost` is in dollars per million tokens, so a cost cap has something to count. */
export function stubModelsYml(url, { cost = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } } = {}) {
  return [
    "providers:",
    `  ${STUB_PROVIDER}:`,
    `    baseUrl: ${url}/v1`,
    `    apiKey: ${STUB_KEY_ENV}`,
    "    api: openai-completions",
    "    models:",
    `      - id: ${STUB_MODEL}`,
    "        name: Stub model",
    // `reasoning: false`: for a model it does not know, omp otherwise probes which thinking levels it takes with requests of its own.
    "        reasoning: false",
    "        contextWindow: 200000",
    "        maxTokens: 8192",
    `        cost: ${JSON.stringify(cost)}`,
    "",
  ].join("\n");
}

const readBody = async (req) => {
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) text += chunk;
  return JSON.parse(text);
};

/** The content of the newest message of `role`, as text. */
export function lastText(request, role) {
  const message = request.messages?.findLast((m) => m.role === role);
  if (!message) return "";
  return typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("");
}

async function stream(res, spec, id, model) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
  const send = (choice, extra = {}) => res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model, choices: choice ? [choice] : [], ...extra })}\n\n`);
  send({ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null });
  const text = spec.text ?? "";
  const pieces = spec.chunkDelayMs ? text.match(/.{1,8}/gs) ?? [] : text ? [text] : [];
  for (const [index, piece] of pieces.entries()) {
    if (res.destroyed) return;
    send({ index: 0, delta: { content: piece }, finish_reason: null });
    if (spec.hang && index === 0) return new Promise((resolve) => res.once("close", resolve));
    if (spec.chunkDelayMs) await new Promise((resolve) => setTimeout(resolve, spec.chunkDelayMs));
  }
  if (spec.hang) return new Promise((resolve) => res.once("close", resolve));
  const calls = spec.toolCalls ?? [];
  calls.forEach((call, index) => {
    send({ index: 0, delta: { tool_calls: [{ index, id: `call_${id}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }] }, finish_reason: null });
  });
  send({ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" });
  const usage = spec.usage ?? { prompt_tokens: 100, completion_tokens: 20 };
  send(null, { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } });
  res.end("data: [DONE]\n\n");
}

/** Starts the stub on `host` (loopback by default) and a port of the system's choosing. `close()` also ends the streams it left hanging. */
export async function startModelStub(reply, { host = "127.0.0.1", port = 0 } = {}) {
  const requests = [];
  let count = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: STUB_MODEL, object: "model" }] }));
      }
      if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
        res.writeHead(404);
        return res.end();
      }
      const request = await readBody(req);
      requests.push(Object.assign(request, { authorization: req.headers.authorization }));
      await stream(res, await reply(request), `stub-${++count}`, request.model);
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return {
    url: `http://${host}:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
