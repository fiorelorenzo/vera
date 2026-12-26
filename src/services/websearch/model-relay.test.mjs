import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { test } from "node:test";
import { ADA, GRACE, IDENTITY_KEY, identityHeaders, personJobsDouble } from "../../providers/person-jobs.fixture.mjs";
import { ANTHROPIC, serviceTenant } from "../../tenant/tenant-service-models.fixture.mjs";
import { RELAY_LIMITS, RELAY_PATH, createModelRelay } from "./model-relay.mjs";

const KEY = "r".repeat(64);
const PROJECT = "f".repeat(24);
const CALL = { system: "You read code.", messages: [{ role: "user", content: "What does it do?" }], maxTokens: 1_000, timeoutMs: 30_000 };

/** The relay on a socket of its own, over the person jobs of the websearch service and a provider that answers `answer`. */
async function relayed(t, { answer, research } = {}) {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  if (research) tenant.codeReader.research = { ...tenant.codeReader.research, ...research };
  const sent = [];
  const given = { ref: "anthropic/claude-sonnet-5" };
  const paid = personJobsDouble({
    tenant,
    aud: "websearch",
    people: { [ADA.email]: given, [GRACE.email]: given },
    model: async (_url, init) => {
      sent.push({ body: JSON.parse(init.body), signal: init.signal });
      await answer?.(init.signal);
      return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: "It refunds." }], stop_reason: "end_turn", usage: { input_tokens: 900, output_tokens: 100 } }), text: async () => "" };
    },
  });
  const relay = createModelRelay({ tenant: () => tenant, jobs: paid.jobs, key: () => KEY, identityKey: () => IDENTITY_KEY });
  const server = createServer((req, res) => relay(req, res));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    paid.done();
  });
  const url = `http://127.0.0.1:${server.address().port}${RELAY_PATH}`;
  const headersOf = (person = ADA, { bearer = KEY, aud = "code-read", project = PROJECT } = {}) => ({ authorization: `Bearer ${bearer}`, ...identityHeaders(person, aud, project ? { project } : {}) });
  const post = async (body = CALL, person, options) => {
    const res = await fetch(url, { method: "POST", headers: headersOf(person, options), body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { post, sent, paid, url, headersOf, relay };
}

test("only the relay's key with the identity of a person in a project's chat gets a call made", async (t) => {
  const { post, sent } = await relayed(t);
  for (const [what, options] of [["another key", { bearer: "x".repeat(64) }], ["another service's identity", { aud: "websearch" }], ["no project", { project: null }]]) {
    assert.equal((await post(CALL, ADA, options)).status, 401, what);
  }
  assert.equal(sent.length, 0);
});

test("it makes one plain call as that person, and passes on nothing else the body asks for", async (t) => {
  const { post, sent, paid } = await relayed(t);
  const answer = await post({ ...CALL, maxTokens: 500_000, model: "anthropic/other", tools: [{ name: "write_file" }], toolChoice: "write_file", webSearch: { maxUses: 9 }, person: GRACE });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { content: [{ type: "text", text: "It refunds." }], stopReason: "end_turn", usage: answer.body.usage, costUsd: null, plan: false });
  const [{ body }] = sent;
  assert.equal(body.max_tokens, RELAY_LIMITS.maxTokens);
  assert.equal(body.model, "claude-sonnet-5");
  assert.ok(!("tools" in body) && !("tool_choice" in body), JSON.stringify(body));
  assert.deepEqual(paid.rows.map((row) => [row.job, row.userId, row.projectId]), [["research", ADA.userId, PROJECT]]);
  for (const bad of [{ system: "s" }, { ...CALL, messages: [{ role: "user", content: [{ type: "image" }] }] }, { ...CALL, messages: [] }]) {
    assert.equal((await post(bad)).status, 400);
  }
});

test("a person's calls at once are bounded, and another person's are not held up by them", async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let waiting = true;
  const { post, sent } = await relayed(t, { answer: () => (waiting ? held : undefined) });
  const running = Array.from({ length: RELAY_LIMITS.atOnce }, () => post());
  while (sent.length < RELAY_LIMITS.atOnce) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await post()).status, 429);
  waiting = false;
  assert.equal((await post(CALL, GRACE)).status, 200);
  release();
  assert.deepEqual((await Promise.all(running)).map((each) => each.status), Array(RELAY_LIMITS.atOnce).fill(200));
});

test("a person's money in an hour is bounded here, an unpriced call counted dear", async (t) => {
  // Four runs of one reader at one cent; a call of 900 tokens in and 100 out, unpriced, counts 2.1 cents.
  const { post, relay } = await relayed(t, { research: { readers: 1, usd: 0.01 } });
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  const third = await post();
  assert.equal(third.status, 429);
  assert.match(third.body.message, /an hour allows/);
  assert.equal((await post(CALL, GRACE)).status, 200);
  // Erasing a person drops what is held of them here.
  relay.erasePerson(ADA.userId);
  assert.equal((await post()).status, 200);
});

test("the provider's call is given up when the connection closes", async (t) => {
  let aborted;
  const given = new Promise((resolve) => (aborted = resolve));
  const { sent, url, headersOf } = await relayed(t, { answer: (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => (aborted(true), reject(new Error("aborted"))))) });
  const req = httpRequest(url, { method: "POST", headers: headersOf() });
  req.on("error", () => {});
  req.end(JSON.stringify(CALL));
  while (!sent.length) await new Promise((resolve) => setTimeout(resolve, 5));
  req.destroy();
  assert.equal(await given, true);
});
