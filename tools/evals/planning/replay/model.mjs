// The model behind a replay, as one call: `complete(role, { system, messages, tools, maxTokens })` answers what the Anthropic
// Messages API answers. A role (planner, research, overlap, owner, judge) says which model is asked and where its tokens,
// money and time are counted. Two ways to reach one: omp's auth gateway on stdio, which uses the credentials and the plan of
// whoever runs the replay (no key is read or written here), and any Messages endpoint over HTTP, which the model double is.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";

const MODELS = Object.freeze({
  planner: "anthropic/claude-opus-5-5",
  research: "anthropic/claude-sonnet-5-6",
  overlap: "anthropic/claude-sonnet-5-6",
  owner: "anthropic/claude-sonnet-5-6",
  judge: "anthropic/claude-sonnet-5-6",
});

const RETRIES = 4;
/** A call that has not answered by then never will: the run stops and says so. */
const ANSWER_MS = 10 * 60_000;
const RETRIED = new Set([408, 429, 500, 502, 503, 504, 529]);

export class ReplayBudgetError extends Error {
  constructor(used, most) {
    super(`the input tokens of this step are spent: ${used} of ${most}`);
    this.name = "ReplayBudgetError";
  }
}

const emptyUsage = () => ({ calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, ms: 0 });

/** Every input token a call read, cached or not. */
export const inputOf = (usage) => usage.input + usage.cacheRead + usage.cacheWrite;

export function sumUsage(byRole) {
  const total = emptyUsage();
  for (const usage of Object.values(byRole)) for (const key of Object.keys(total)) total[key] += usage[key];
  return total;
}

/**
 * @param {object} deps
 * @param {(body: object) => Promise<{ status: number, body: object }>} deps.send one Messages request.
 * @param {Partial<typeof MODELS>} [deps.models]
 * @param {Map<string, { input: number, output: number, cacheRead: number, cacheWrite: number }>} [deps.prices] dollars per million tokens
 * @param {number} [deps.maxInputTokens] past it, no further call is made.
 * @param {() => Promise<void> | void} [deps.close]
 */
export function createModel({ send, models, prices = new Map(), maxInputTokens = Infinity, close = () => {}, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const chosen = { ...MODELS, ...models };
  const usage = {};
  let spent = 0;

  return {
    models: chosen,
    usage,
    close,
    /** @returns {Promise<{ content: object[], stopReason: string | null, usage: object, costUsd: number | null }>} */
    async complete(role, { system, messages, tools, maxTokens = 4_000 }) {
      if (spent >= maxInputTokens) throw new ReplayBudgetError(spent, maxInputTokens);
      const model = chosen[role];
      const body = { model, max_tokens: maxTokens, system, messages, ...(tools?.length ? { tools } : {}) };
      const started = Date.now();
      let answer;
      for (let attempt = 0; ; attempt += 1) {
        answer = await send(body);
        if (answer.status === 200) break;
        if (attempt >= RETRIES || !RETRIED.has(answer.status)) throw new Error(`the model answered ${answer.status}: ${JSON.stringify(answer.body).slice(0, 400)}`);
        await wait(5_000 * 2 ** attempt);
      }
      const said = answer.body.usage ?? {};
      const call = { calls: 1, input: said.input_tokens ?? 0, cacheRead: said.cache_read_input_tokens ?? 0, cacheWrite: said.cache_creation_input_tokens ?? 0, output: said.output_tokens ?? 0, usd: 0, ms: Date.now() - started };
      const price = prices.get(model);
      if (price) call.usd = (call.input * price.input + call.cacheRead * price.cacheRead + call.cacheWrite * price.cacheWrite + call.output * price.output) / 1e6;
      const into = (usage[role] ??= emptyUsage());
      for (const key of Object.keys(into)) into[key] += call[key];
      spent += inputOf(call);
      return { content: answer.body.content ?? [], stopReason: answer.body.stop_reason ?? null, usage: call, costUsd: price ? call.usd : null };
    },
  };
}

/** The Messages endpoint at `url`, as the model double serves it. */
export function httpSend(url) {
  return async (body) => {
    const res = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "double", "anthropic-version": "2023-06-01" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ANSWER_MS) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
}

/** The list price of each model omp knows, or none when it cannot say. */
function ompPrices(command) {
  try {
    const listed = JSON.parse(execFileSync(command, ["models", "--json"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
    return new Map((listed.models ?? listed).filter((each) => each.cost).map((each) => [each.selector, each.cost]));
  } catch {
    return new Map();
  }
}

/** `omp auth-gateway stdio`: JSON lines in, JSON lines out, one process for the whole run. */
export function gatewayModel({ models, maxInputTokens, command = "omp", answerMs = ANSWER_MS } = {}) {
  const child = spawn(command, ["auth-gateway", "stdio"], { stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let next = 0;
  let gone = null;
  const fail = (error) => {
    gone = error;
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  child.on("error", fail);
  child.on("exit", (code) => fail(new Error(`the model gateway ended (${code})`)));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let answer;
    try {
      answer = JSON.parse(line);
    } catch {
      return;
    }
    waiting.get(answer.id)?.resolve(answer);
    waiting.delete(answer.id);
  });
  const send = (body) =>
    new Promise((resolve, reject) => {
      if (gone) return reject(gone);
      next += 1;
      const id = next;
      // Also what a line that does not parse comes to.
      const late = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`the model gateway did not answer within ${Math.ceil(answerMs / 1000)} seconds`));
      }, answerMs);
      const settled = (settle) => (value) => {
        clearTimeout(late);
        settle(value);
      };
      waiting.set(id, { resolve: settled(resolve), reject: settled(reject) });
      child.stdin.write(`${JSON.stringify({ id, path: "/v1/messages", body })}\n`);
    });
  return createModel({ send, models, maxInputTokens, prices: ompPrices(command), close: () => child.stdin.end() });
}
