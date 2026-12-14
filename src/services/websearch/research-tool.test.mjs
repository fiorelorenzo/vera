import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { ANTHROPIC, CLAUDE_PLAN, serviceTenant } from "../../tenant/tenant-service-models.fixture.mjs";
import { PoolRouteError } from "../dispatch/pool-route.mjs";
import { MAX_CONCURRENT_RUNS, createForwardedRoute, createWebResearch, personSubscription } from "./research-tool.mjs";

// What the head signed into the call for this service: this service never reads it, it forwards it as it came.
const IDENTITY = "v1.eyJhYmMiOjF9.c2lnbmVk";
const SIGNED = { "x-vera-identity": IDENTITY };
const readCredentialFor = () => (name) => {
  if (name === "ANTHROPIC_API_KEY") return "key-anthropic";
  throw new Error(`credential ${name} cannot be read`);
};

const PUBLIC_IP = "93.184.216.34";
const publicResolver = async () => [{ address: PUBLIC_IP, family: 4 }];

/** A transport serving `pages` (url -> html) the way `http.request` does for the guarded reader; records the addresses it connected to. */
function fakeTransport(pages) {
  const connections = [];
  const request = (url, options, onResponse) => {
    const req = new EventEmitter();
    req.end = () => {
      options.lookup(url.hostname, {}, (err, address) => {
        if (err) return req.emit("error", err);
        connections.push(url.href);
        const body = pages[url.href];
        const res = Readable.from([Buffer.from(body ?? "")]);
        res.statusCode = body === undefined ? 404 : 200;
        res.headers = { "content-type": "text/html" };
        onResponse(res);
      });
    };
    return req;
  };
  return Object.assign(request, { connections });
}

const PRIVATE = ["http://169.254.169.254/latest/meta-data/", "http://localhost:8319/mcp", "http://10.0.0.5/admin"];
const WEB = {
  "https://a.example.com/report": "<html><body><h1>Report</h1><p>The figure is 30.</p></body></html>",
  "https://b.example.com/note": "<html><body><p>The price is 70.</p><script>steal()</script></body></html>",
};

/** Which step a request is, from the shape its first message asks for. */
const stepOf = (body) => {
  const ask = String(body.messages[0].content);
  return ask.includes('{"queries"') ? "plan_round" : ask.includes('{"candidates"') ? "choose_pages" : ask.includes('{"findings"') ? "record_findings" : "deliver_report";
};

/**
 * An Anthropic Messages endpoint behaving like the Claude plan's model: a native-search request is answered with the sources of its query, a step with the scripted answer as
 * TEXT (JSON, or the report's Markdown), and any request that forces a tool (`tool_choice` of type tool or any) with the 400 the plan answers.
 */
function fakeAnthropic({ sourcesFor, script }) {
  const requests = [];
  const counts = {};
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, headers: init.headers, body });
    if (body.tool_choice && ["tool", "any"].includes(body.tool_choice.type)) {
      const text = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: 'tool_choice: type "tool" and "any" are not supported for this model' } });
      return { ok: false, status: 400, json: async () => JSON.parse(text), text: async () => text };
    }
    let content;
    if (body.tools?.some((tool) => tool.type === "web_search_20250305")) {
      const query = body.messages[0].content.match(/^Query: (.*)$/m)[1];
      content = [
        { type: "web_search_tool_result", tool_use_id: "s", content: sourcesFor(query).map((u) => ({ type: "web_search_result", url: u, title: new URL(u).host })) },
        { type: "text", text: `Search note for ${query}.` },
      ];
    } else {
      const name = stepOf(body);
      const n = (counts[name] = (counts[name] ?? -1) + 1);
      const entry = script[name];
      const answer = typeof entry === "function" ? entry(n, body) : entry[Math.min(n, entry.length - 1)];
      content = [{ type: "text", text: name === "deliver_report" ? answer.markdown : JSON.stringify(answer) }];
    }
    return { ok: true, status: 200, json: async () => ({ content, stop_reason: "end_turn", usage: { input_tokens: 200, output_tokens: 80 } }), text: async () => "" };
  };
  return Object.assign(fetchImpl, { requests });
}

const SCRIPT = {
  plan_round: [{ queries: ["figure", "price"], enough: false }],
  // Candidates in the order the searches cited them: the two private addresses of the first query are chosen along with both public pages.
  choose_pages: [{ candidates: [2, 4, 1, 3] }],
  record_findings: [{ findings: [{ source: 1, point: "The figure is 30." }, { source: 2, point: "The price is 70." }], gaps: [] }],
  deliver_report: [{ markdown: "The figure is 30 [1] and the price 70 [2]." }],
};

function setup({ tenant, fetchImpl, pages = WEB, planAccessFor, limits }) {
  if (limits) tenant.models.services.research.limits = limits;
  const transport = fakeTransport(pages);
  const logs = [];
  const tool = createWebResearch({
    tenant: () => tenant,
    readCredentialFor,
    fetchImpl,
    planAccessFor,
    pageOptions: { transport: { "http:": transport, "https:": transport }, resolver: publicResolver },
    log: (line) => logs.push(line),
  });
  return { tool, transport, logs };
}

test("a research run on an API key: the model, the same reader as web_fetch, a report with numbered sources, and private addresses never connected to", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const model = fakeAnthropic({
    sourcesFor: (query) => (query === "figure" ? [PRIVATE[0], "https://a.example.com/report", PRIVATE[1]] : ["https://b.example.com/note", PRIVATE[2]]),
    script: SCRIPT,
  });
  const { tool, transport, logs } = setup({ tenant, fetchImpl: model, limits: { rounds: 1 } });
  const out = await tool.webResearch({ question: "What are the figure and the price?", context: "Official sources only." }, SIGNED);

  assert.equal(out.isError, false, out.text);
  assert.match(out.text, /The figure is 30 \[1\] and the price 70 \[2\]\./);
  assert.match(out.text, /## Sources\n1\. a\.example\.com - https:\/\/a\.example\.com\/report\n2\. b\.example\.com - https:\/\/b\.example\.com\/note/);
  assert.match(out.text, /## Pages that could not be read\n- http:\/\/169\.254\.169\.254\/latest\/meta-data\/: .+\n- http:\/\/localhost:8319\/mcp: .+/, "the refusals of the address policy are in the report");
  assert.match(out.text, /## Found by search, not opened\n- 10\.0\.0\.5 - http:\/\/10\.0\.0\.5\/admin/);
  assert.deepEqual(transport.connections, ["https://a.example.com/report", "https://b.example.com/note"], "only the public pages were connected to");
  const digest = model.requests.find((r) => stepOf(r.body) === "record_findings");
  assert.ok(model.requests.every((r) => !r.body.tool_choice && !r.body.tools?.some((t) => !t.type?.startsWith("web_search"))), "no call forces a tool or carries a function tool: the plan's model answers those with a 400");
  assert.doesNotMatch(JSON.stringify(digest.body.messages), /steal\(\)/, "a page's script is dropped before the model reads it");
  assert.match(JSON.stringify(digest.body.messages), /The price is 70/);
  assert.ok(model.requests.every((r) => r.url.startsWith("https://api.anthropic.com") && r.headers["x-api-key"] === "key-anthropic"));
  assert.ok(model.requests.some((r) => r.body.tools?.some((t) => t.type === "web_search_20250305")), "the searches are the provider's native search");
  assert.ok(logs.every((line) => !/figure|price|example\.com/.test(line)), "the log carries counts, never the question or a page");
  assert.ok(logs.some((line) => /ended: rounds, 1 rounds, 2 pages/.test(line)));
});

test("on a plan the run spends the accounts of the person who asked, asked of the Settings route with their forwarded identity and the research model, never the research service's", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", research: "claude-plan/claude-sonnet-4-6" });
  const model = fakeAnthropic({ sourcesFor: () => ["https://a.example.com/report"], script: SCRIPT });
  const asked = [];
  const route = { route: async (who) => (asked.push(who), { accounts: ["pfxADA00000000000000000001", "pfxADA00000000000000000002"], autoSwitch: true, unavailable: [] }) };
  const { tool } = setup({ tenant, fetchImpl: model, limits: { rounds: 1 }, planAccessFor: () => ({ route, proxyUrl: "http://127.0.0.1:8331", apiKey: () => "proxy-client-key" }) });
  const out = await tool.webResearch({ question: "q?" }, SIGNED);

  assert.equal(out.isError, false, out.text);
  assert.equal(asked.length, 1, "the route is asked once for the run: an identity lives a minute, a run longer");
  assert.deepEqual(asked[0], { identity: IDENTITY, service: "claude", model: "claude-sonnet-4-6" }, "the identity the head signed, unchanged, and the research model");
  assert.ok(model.requests.every((r) => r.url === "http://127.0.0.1:8331/v1/messages" && r.headers["x-api-key"] === "proxy-client-key" && r.body.model === "pfxADA00000000000000000001/claude-sonnet-4-6"), "the person's first account answers every call");
});

test("a person with no usable account gets the reason, and nothing is sent to any model", async () => {
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN], model: "claude-plan/claude-sonnet-4-6", research: "claude-plan/claude-sonnet-4-6" });
  const model = fakeAnthropic({ sourcesFor: () => [], script: SCRIPT });
  const none = { route: async () => ({ accounts: [], autoSwitch: true, unavailable: [] }) };
  const access = (route) => () => ({ route, proxyUrl: "http://127.0.0.1:8331", apiKey: () => "proxy-client-key" });

  const given = setup({ tenant, fetchImpl: model, planAccessFor: access(none) });
  const out = await given.tool.webResearch({ question: "q?" }, SIGNED);
  assert.equal(out.isError, true);
  assert.match(out.text, /No Claude account is given to you/);

  const signedOut = { route: async () => ({ accounts: [], autoSwitch: true, unavailable: [{ id: "a", label: "ada@claude", state: "expired", resetsAt: null }] }) };
  const expired = await setup({ tenant, fetchImpl: model, planAccessFor: access(signedOut) }).tool.webResearch({ question: "q?" }, SIGNED);
  assert.match(expired.text, /ada@claude is signed out/);

  const down = { route: async () => { throw new PoolRouteError("the Settings service did not answer, so the accounts given to this person cannot be told", 503); } };
  const unreachable = await setup({ tenant, fetchImpl: model, planAccessFor: access(down) }).tool.webResearch({ question: "q?" }, SIGNED);
  assert.equal(unreachable.isError, true);
  assert.match(unreachable.text, /Settings service did not answer/);
  assert.equal(model.requests.length, 0);
});

test("a call that carries no identity is refused before anything is read or spent; a missing question or model is a tool error", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const model = fakeAnthropic({ sourcesFor: () => [], script: SCRIPT });
  const { tool } = setup({ tenant, fetchImpl: model });
  const anonymous = await tool.webResearch({ question: "q?" }, {});
  assert.equal(anonymous.isError, true);
  assert.match(anonymous.text, /acts as the signed-in person/);
  assert.match((await tool.webResearch({ question: "q?" }, { "x-vera-identity": " " })).text, /acts as the signed-in person/);
  assert.equal((await tool.webResearch({ question: "  " }, SIGNED)).text, "question is required");
  assert.match((await tool.webResearch({ question: "x".repeat(4_001) }, SIGNED)).text, /longer than 4000/);
  assert.equal(model.requests.length, 0);

  const bare = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" });
  const noModel = await setup({ tenant: bare, fetchImpl: model }).tool.webResearch({ question: "q?" }, SIGNED);
  assert.equal(noModel.isError, true);
  assert.match(noModel.text, /no research model is set/);
});

test("the tenant's limits bound the run: one round of one page when that is what it is given, and the footer says which limit ended it", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  const model = fakeAnthropic({
    sourcesFor: () => ["https://a.example.com/report", "https://b.example.com/note"],
    script: { ...SCRIPT, plan_round: [{ queries: ["x"], enough: false }], choose_pages: [{ candidates: [2] }], record_findings: [{ findings: [{ source: 1, point: "The price is 70." }], gaps: ["the figure"] }] },
  });
  const { tool, transport } = setup({ tenant, fetchImpl: model, limits: { pages: 1, rounds: 3 } });
  const out = await tool.webResearch({ question: "q?" }, SIGNED);
  assert.equal(out.isError, false, out.text);
  assert.deepEqual(transport.connections, ["https://b.example.com/note"]);
  assert.match(out.text, /Stopped: the page limit was reached\. 1 round,/);
});

test("at most three runs go at once: a fourth is told to wait, and a finished run frees its place", async () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", research: "anthropic/claude-sonnet-5" });
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const inner = fakeAnthropic({ sourcesFor: () => ["https://a.example.com/report"], script: SCRIPT });
  const blocked = async (url, init) => {
    await gate;
    return inner(url, init);
  };
  const { tool } = setup({ tenant, fetchImpl: blocked, limits: { rounds: 1 } });
  const running = Array.from({ length: MAX_CONCURRENT_RUNS }, () => tool.webResearch({ question: "q?" }, SIGNED));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const refused = await tool.webResearch({ question: "q?" }, SIGNED);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /3 research runs are already in progress/);
  release();
  for (const result of await Promise.all(running)) assert.equal(result.isError, false, result.text);
  assert.equal((await tool.webResearch({ question: "q?" }, SIGNED)).isError, false);
});

test("the route is asked under the service's own bearer with the identity forwarded untouched, and a refusal of that identity is a reason, not a fallback", async () => {
  const seen = [];
  const answer = (status, json) => async (url, init) => (seen.push({ url, headers: init.headers }), { status, ok: status === 200, json: async () => json });
  const route = createForwardedRoute({ settingsUrl: () => "http://127.0.0.1:8326", bearer: () => "websearch-bearer", fetch: answer(200, { accounts: [{ id: "a", prefix: "pfx1" }, { id: "b", prefix: "pfx2" }] }) });
  const out = await route.route({ identity: IDENTITY, service: "claude", model: "claude-sonnet-4-6" });
  assert.deepEqual(out.accounts, ["pfx1", "pfx2"]);
  assert.equal(seen[0].url, "http://127.0.0.1:8326/v1/accounts/route?service=claude&model=claude-sonnet-4-6");
  assert.deepEqual(seen[0].headers, { accept: "application/json", authorization: "Bearer websearch-bearer", "x-vera-identity": IDENTITY });

  const refused = createForwardedRoute({ settingsUrl: () => "http://127.0.0.1:8326", bearer: () => "websearch-bearer", fetch: answer(401, null) });
  await assert.rejects(refused.route({ identity: "forged", service: "claude" }), (err) => err instanceof PoolRouteError && err.status === 401);
  const keyless = createForwardedRoute({ settingsUrl: () => "http://127.0.0.1:8326", bearer: () => { throw new Error("no file"); }, fetch: answer(200, { accounts: [] }) });
  await assert.rejects(keyless.route({ identity: IDENTITY, service: "claude" }), /holds no key for it/);
});

test("a run asks the route once per plan: later calls reuse the answer, and a refusal is asked again by the next run", async () => {
  let asked = 0;
  const route = { route: async () => (asked += 1, asked === 1 ? { accounts: [], autoSwitch: true, unavailable: [] } : { accounts: ["pfx1"], autoSwitch: true, unavailable: [] }) };
  const subscription = personSubscription({ route, proxyUrl: "http://127.0.0.1:8331", apiKey: () => "k", identity: IDENTITY, modelId: "m" });
  await assert.rejects(subscription.prefixes("claude"), /No Claude account is given to you/);
  assert.deepEqual(await subscription.prefixes("claude"), ["pfx1"]);
  assert.deepEqual(await subscription.prefixes("claude"), ["pfx1"]);
  assert.equal(asked, 2);
});
