// Who pays for a memory call (`payer.mjs`), through the real relay and the real person jobs: Settings, the head and the models are doubles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTHROPIC, CHATGPT_PLAN, CLAUDE_PLAN, serviceTenant } from "../../tenant/tenant-service-models.fixture.mjs";
import { ADA, GRACE, personJobsDouble } from "../../providers/person-jobs.fixture.mjs";
import { startModelRelay } from "./model-relay.mjs";
import { createHeadPeople, createMemoryPayer } from "./payer.mjs";

// Built at run time so the secret scan does not read a test value as a key (AGENTS.md, "A secret-shaped literal").
const KEY = `hindsight-key-${"h".repeat(10)}`;
const PREFIX = { ada: "a0000000000000000000000001", grace: "a0000000000000000000000002", memory: "a0000000000000000000000003" };
const PEOPLE = { ada: ADA, grace: GRACE, nothing: { userId: "c".repeat(24), email: "none@example.com" }, held: { userId: "d".repeat(24), email: "held@example.com" }, keyed: { userId: "e".repeat(24), email: "keyed@example.com" } };
const RESET = "2099-01-01T00:00:00.000Z";
const bankOf = (name) => `vera-${PEOPLE[name].userId}`;

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));

/** The subscription proxy and an Anthropic API, both of which answer every call and keep what they were asked. */
async function models() {
  const seen = [];
  const refusing = {};
  const server = await listen(createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(refusing.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(refusing.status ? { error: { message: "refused: sk-part-of-the-key" } } : { usage: { input_tokens: 7, output_tokens: 2 } }));
    });
  }));
  return { seen, refusing, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }) };
}

async function install(payerDeps = {}) {
  const upstream = await models();
  const tenant = serviceTenant({ providers: [CLAUDE_PLAN, CHATGPT_PLAN, { ...ANTHROPIC, baseURL: upstream.url }], model: "claude-plan/claude-sonnet-4-6" });
  tenant.access.owner = ADA.email;
  tenant.servers = [{ name: "memory", memory: "personal", identity: "vera" }, { name: "team-memory", memory: "group", identity: "vera-team" }];
  const settingsPeople = {};
  const double = personJobsDouble({
    tenant,
    aud: "memory",
    model: () => assert.fail("the relay sends the calls itself"),
    vendors: [{ id: "vendor-anthropic", kind: "anthropic", baseURL: upstream.url, models: [{ id: "claude-opus-5" }, { id: "claude-haiku-4-5" }] }],
    people: Object.assign(settingsPeople, {
      [ADA.email]: { ref: "claude-plan/claude-sonnet-4-6", accounts: [{ id: "claude-ada.json", prefix: PREFIX.ada }] },
      [GRACE.email]: { ref: "chatgpt-plan/gpt-5-codex", accounts: [{ id: "codex-grace.json", prefix: PREFIX.grace }] },
      [PEOPLE.held.email]: { ref: "claude-plan/claude-sonnet-4-6", accounts: [], waiting: { resetsAt: RESET } },
      [PEOPLE.keyed.email]: { ref: "anthropic/claude-sonnet-4-6" },
    }),
  });
  // Where the person jobs reach the proxy: the test's own.
  double.env.VERA_SUBSCRIPTION_PROXY_PORT = new URL(upstream.url).port;
  let headUp = true;
  let ownerOutside = false;
  const asked = [];
  const people = createHeadPeople({
    token: () => "gate-key",
    fetch: async (url, init) => {
      if (!headUp) throw new Error("connect ECONNREFUSED");
      assert.equal(init.headers.authorization, "Bearer gate-key");
      const query = new URL(url).searchParams;
      asked.push(Object.fromEntries(query));
      const person = Object.values(PEOPLE).find((each) => each.userId === query.get("id") || each.email === query.get("email"));
      /* `7…` is a person account: the head names no person of the installation, and says who it is beside. */
      if (query.get("id") === "7".repeat(24) || (ownerOutside && query.get("email") === ADA.email)) return { ok: true, status: 200, json: async () => ({ person: null, outside: true, account: { userId: "7".repeat(24), address: "pat@outside.test" } }) };
      return { ok: true, status: 200, json: async () => ({ person: person ?? null }) };
    },
  });
  const payer = createMemoryPayer({ tenant: () => tenant, jobs: double.jobs, people, ...payerDeps });
  const rows = [];
  const dir = mkdtempSync(join(tmpdir(), "relay-payer-"));
  const path = join(dir, "model-relay.sock");
  const relay = await startModelRelay({
    path,
    plan: "claude",
    key: KEY,
    apiKey: () => "proxy-client-key",
    accounts: async () => [{ id: "claude-memory.json", prefix: PREFIX.memory }],
    proxyUrl: upstream.url,
    payer,
    readKey: (provider) => `api-key-of-${provider.id}`,
    record: async (row) => void rows.push(row),
  });
  const post = (route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: route, method: "POST", headers: { "content-type": "application/json", "x-api-key": KEY, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
  return {
    upstream,
    rows,
    asked,
    post,
    keep: (address, key) => {
      settingsPeople[address] = { ownKey: { own: true, key } };
    },
    ask: async (bank, background = true) => (await post("/v1/payer", { bank, background })).json,
    headDown: () => {
      headUp = false;
    },
    ownerOutside: () => {
      ownerOutside = true;
    },
    async done() {
      await relay.close();
      await upstream.close();
      double.done();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("two people on different providers each pay for their own archive, on their own account, and the row names them", async () => {
  const i = await install();
  try {
    assert.deepEqual(await i.ask(bankOf("ada")), { payer: "person", format: "anthropic", model: "claude-sonnet-4-6" });
    assert.deepEqual(await i.ask(bankOf("grace")), { payer: "person", format: "openai", model: "gpt-5-codex" });
    const call = (name, route, model) => i.post(route, { model, messages: [] }, { "x-vera-bank": bankOf(name), "x-vera-background": "1" });
    assert.equal((await call("ada", "/v1/messages", "claude-sonnet-4-6")).status, 200);
    // Whatever model the request names, the one settled for the person is the one asked for.
    assert.equal((await call("grace", "/v1/chat/completions", "claude-opus-4-8")).status, 200);
    assert.deepEqual(i.upstream.seen.map((seen) => [seen.url, seen.body.model]), [["/v1/messages", `${PREFIX.ada}/claude-sonnet-4-6`], ["/v1/chat/completions", `${PREFIX.grace}/gpt-5-codex`]]);
    assert.ok(i.upstream.seen.every((seen) => !("x-vera-bank" in seen.headers) && !JSON.stringify(seen.headers).includes(KEY)), "neither the mark nor Hindsight's key leaves the relay");
    assert.deepEqual(i.rows.map((row) => [row.userId, row.provider.id, row.accountId, row.usage.inputTokens]), [[ADA.userId, "claude-plan", "claude-ada.json", 7], [GRACE.userId, "chatgpt-plan", "codex-grace.json", 7]]);
  } finally {
    await i.done();
  }
});

test("a person on an API key is paid with that provider's key, at its API", async () => {
  const i = await install();
  try {
    assert.equal((await i.ask(bankOf("keyed"))).format, "anthropic");
    await i.post("/v1/messages", { model: "x", messages: [] }, { "x-vera-bank": bankOf("keyed") });
    assert.equal(i.upstream.seen[0].headers["x-api-key"], "api-key-of-anthropic");
    assert.equal(i.upstream.seen[0].body.model, "claude-sonnet-4-6");
    assert.deepEqual([i.rows[0].userId, i.rows[0].provider.id, i.rows[0].accountId], [PEOPLE.keyed.userId, "anthropic", undefined]);
  } finally {
    await i.done();
  }
});

test("the group's archive and a bank that is nobody's are the installation's, on the memory role's account", async () => {
  const i = await install();
  try {
    for (const bank of ["vera-team", "scratch", "vera-project-alpha"]) assert.deepEqual(await i.ask(bank), { payer: "installation" }, bank);
    await i.post("/v1/messages", { model: "claude-haiku-5-5", messages: [] });
    assert.equal(i.upstream.seen[0].body.model, `${PREFIX.memory}/claude-haiku-5-5`);
    assert.equal(i.rows[0].userId, undefined);
    assert.deepEqual(i.asked, [], "nobody is looked up for them");
  } finally {
    await i.done();
  }
});

test("the owner's archive is found by the owner's address", async () => {
  const i = await install();
  try {
    assert.equal((await i.ask("vera")).payer, "person");
    assert.deepEqual(i.asked, [{ email: ADA.email }]);
  } finally {
    await i.done();
  }
});

test("the owner's address held by an account in a team only is not the owner: their key never works on the owner's memories", async () => {
  const i = await install();
  try {
    i.ownerOutside();
    i.keep("pat@outside.test", "pat-own-key");
    const answer = await i.ask("vera");
    assert.equal(answer.payer, "wait");
    assert.match(answer.reason, /no account in the installation any more/);
    assert.deepEqual(i.upstream.seen, []);
  } finally {
    await i.done();
  }
});

test("a person's own key refused makes their work wait instead of reaching Hindsight, is told once, and works again when it answers", async () => {
  const told = [];
  const tried = [];
  let at = Date.now();
  let code = "auth";
  const i = await install({
    now: () => at,
    tryKey: async (call) => (tried.push(call.key), code),
    notice: { refused: async ({ userId, reason }) => void told.push([userId, reason]), works: () => void told.push("works") },
  });
  const pat = { userId: "7".repeat(24), address: "pat@outside.test" };
  const bank = `vera-${pat.userId}`;
  const call = () => i.post("/v1/messages", { model: "claude-haiku-4-5", messages: [] }, { "x-vera-bank": bank });
  try {
    i.keep(pat.address, "pat-own-key");
    assert.equal((await i.ask(bank)).payer, "person");
    for (const status of [401, 402, 403]) {
      i.upstream.refusing.status = status;
      i.keep(pat.address, `key-${status}`);
      const answer = await call();
      // Not the provider's own status, which Hindsight would give up on: a failure it tries again, when it is told the work waits.
      assert.equal(answer.status, 503, String(status));
      assert.doesNotMatch(JSON.stringify(answer.json), /sk-part/);
      const waits = await i.ask(bank);
      assert.equal(waits.payer, "wait");
      assert.match(waits.reason, status === 402 ? /no credit or quota/ : /refused the person's own API key/);
      // Nothing more is sent to the provider while it waits.
      const sent = i.upstream.seen.length;
      assert.equal((await call()).status, 503);
      assert.equal(i.upstream.seen.length, sent);
    }
    assert.deepEqual(told.filter(Array.isArray).map((each) => each[1]), ["auth", "no_credit", "auth"]);
    assert.deepEqual(tried, [], "not asked again before its time");
    at += 11 * 60_000;
    assert.equal((await i.ask(bank)).payer, "wait", "still refused");
    at += 11 * 60_000;
    code = null;
    assert.equal((await i.ask(bank)).payer, "person", "the same key answers again");
    assert.deepEqual(tried, ["key-403", "key-403"]);
    assert.equal(told.at(-1), "works");
  } finally {
    await i.done();
  }
});

test("a person with nothing, a held plan, a person who is gone and a head that does not answer all wait, and no call is made", async () => {
  const i = await install();
  try {
    const nothing = await i.ask(bankOf("nothing"));
    assert.equal(nothing.payer, "wait");
    assert.match(nothing.reason, /no account or key is given/);
    const held = await i.ask(bankOf("held"));
    assert.deepEqual([held.payer, held.retryAt], ["wait", RESET]);
    assert.match((await i.ask(`vera-${"f".repeat(24)}`)).reason, /no account in the installation any more/);
    // A call that arrives all the same is refused, never sent on the installation's account.
    const call = await i.post("/v1/messages", { model: "x", messages: [] }, { "x-vera-bank": bankOf("nothing"), "x-vera-background": "1" });
    assert.equal(call.status, 503);
    i.headDown();
    const unasked = await i.ask(`vera-${"9".repeat(24)}`);
    assert.equal(unasked.payer, "wait");
    assert.ok(Date.parse(unasked.retryAt) - Date.now() < 2 * 60_000, "soon: nothing says the person has nothing");
    assert.deepEqual(i.upstream.seen, []);
  } finally {
    await i.done();
  }
});

test("a call in another dialect than the person's is refused", async () => {
  const i = await install();
  try {
    assert.equal((await i.post("/v1/chat/completions", { model: "x", messages: [] }, { "x-vera-bank": bankOf("ada") })).status, 503);
    assert.deepEqual(i.upstream.seen, []);
  } finally {
    await i.done();
  }
});

test("what a person account retains is worked on with their own key at the vendor, and waits without it while a member's goes on", async () => {
  const i = await install();
  const pat = { userId: "7".repeat(24), address: "pat@outside.test" };
  const bank = `vera-${pat.userId}`;
  try {
    assert.equal((await i.ask(bank)).payer, "wait", "no key of theirs");
    assert.equal((await i.ask(bankOf("ada"))).payer, "person", "a member's work is not held up");
    i.keep(pat.address, "pat-own-key");
    assert.deepEqual(await i.ask(bank, false), { payer: "person", format: "anthropic", model: "claude-haiku-4-5" });
    const answer = await i.post("/v1/messages", { model: "claude-haiku-4-5", messages: [] }, { "x-vera-bank": bank });
    assert.equal(answer.status, 200);
    const call = i.upstream.seen.at(-1);
    assert.equal(call.headers["x-api-key"], "pat-own-key");
    assert.equal(call.body.model, "claude-haiku-4-5");
    assert.deepEqual([i.rows.at(-1).userId, i.rows.at(-1).ownKey, i.rows.at(-1).provider.id], [pat.userId, true, "vendor-anthropic"]);
  } finally {
    await i.done();
  }
});

test("a person account's archive waits for a key of their own: nothing of the installation's pays it", async () => {
  const people = createHeadPeople({ token: () => "gate-key", fetch: async () => ({ ok: true, status: 200, json: async () => ({ person: null, outside: true }) }) });
  await assert.rejects(people({ id: "f".repeat(24) }), { name: "JobWaitingError", reason: "own_key_needed" });
});
