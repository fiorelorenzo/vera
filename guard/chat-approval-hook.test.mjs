// The PreToolUse hook, loaded the way the head's `hookLoader.ts` loads it (import, `default`,
// `builder(options)`, `factory(context)`, `hook(input)`) and driven against a real loopback
// server standing in for the escalation service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_FILE = join(HERE, "chat-approval-hook.mjs");
// `yaml` is a dependency of `core`, which renders the file the matcher comes from; this package declares none.
const parseYaml = createRequire(join(HERE, "../package.json"))("yaml").parse;

/** What `hookLoader.ts` does with a module: the default export, one extra level for transpiled CJS, then `(options)`, then `(context)`. */
async function load(options, context) {
  const mod = await import(pathToFileURL(HOOK_FILE).href);
  let builder = mod && typeof mod === "object" && "default" in mod ? mod.default : mod;
  if (builder != null && typeof builder === "object" && "default" in builder && typeof builder.default === "function") builder = builder.default;
  assert.equal(typeof builder, "function", "the default export is a hook builder");
  const factory = builder(options);
  assert.equal(typeof factory, "function", "the builder returns a factory");
  const hook = factory(context);
  assert.equal(typeof hook, "function", "the factory returns a hook");
  return hook;
}

async function escalation(t, handler) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, body: body ? JSON.parse(body) : null });
      handler(req, res, seen.at(-1));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { gateUrl: `http://127.0.0.1:${server.address().port}/browser-gate`, seen };
}

const json = (res, value, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

// What the head's env carries from `secrets.env`: the default export reads it from `process.env`.
const KEY = "k".repeat(64);
process.env.BROWSER_GATE_KEY = KEY;

const CONTEXT = { userId: "user-1", conversationId: "conv-1" };
const call = (toolName, toolInput = { uid: "1_3" }, toolUseId = "toolu_1") => ({ hook_event_name: "PreToolUse", toolName, toolInput, toolUseId });

test("it abstains for a read of a browser mount, a gated tool of another server, and a name that is no MCP tool, and asks nobody", async (t) => {
  const { gateUrl, seen } = await escalation(t, (req, res) => json(res, { decision: "deny", reason: "must not be asked" }));
  const hook = await load({ gateUrl, servers: { browser: 9391 } }, CONTEXT);
  for (const name of ["take_snapshot_mcp_browser", "list_pages_mcp_browser", "take_screenshot_mcp_browser-acme", "click_mcp_dispatch", "fill_mcp_gws-personal", "navigate_page_mcp_browserish", "click", "_mcp_browser", "click_mcp_", undefined, 5]) {
    assert.deepEqual(await hook(call(name)), {}, String(name));
  }
  assert.equal(seen.length, 0);
});

test("a gated call of a browser mount is sent to preflight with its port, ids and arguments, and each verdict maps to the hook output", async (t) => {
  let answer = { decision: "allow" };
  const { gateUrl, seen } = await escalation(t, (req, res) => json(res, answer));
  const noted = [];
  const noteAsk = (id, ask) => noted.push([id, ask]);
  const hook = await load({ gateUrl, servers: { browser: 9391, "browser-acme": 9392 } }, { ...CONTEXT, noteAsk });

  assert.deepEqual(await hook(call("click_mcp_browser-acme", { uid: "1_3" }, "toolu_7")), {});
  assert.deepEqual(seen[0], {
    url: "/browser-gate/preflight",
    method: "POST",
    body: { server: "browser-acme", cdpPort: 9392, tool: "click", args: { uid: "1_3" }, toolUseId: "toolu_7", conversationId: "conv-1", userId: "user-1", initiator: "person" },
  });

  answer = { decision: "ask", reason: "It involves a refund, so I am checking with you first.", class: "refund", host: "dashboard.example.test" };
  assert.deepEqual(await hook(call("fill_mcp_browser")), {
    decision: "ask",
    reason: "It involves a refund, so I am checking with you first.",
    allowedDecisions: ["approve", "reject"],
  });
  assert.deepEqual(noted, [["toolu_1", { class: "refund", host: "dashboard.example.test" }]], "the head learns what it was asked about, for the second read and the card");
  answer = { decision: "ask", reason: "Paying.", class: "purchase", host: "shop.example.test", label: "Paga ora", context: "Riepilogo", amount: "12,00 €" };
  await hook(call("click_mcp_browser", { uid: "1_3" }, "toolu_2"));
  assert.deepEqual(noted.at(-1), ["toolu_2", { class: "purchase", host: "shop.example.test", label: "Paga ora", context: "Riepilogo", amount: "12,00 €" }]);

  answer = { decision: "deny", reason: "The owner already declined this action." };
  assert.deepEqual(await hook(call("navigate_page_mcp_browser", { url: "https://bank.example" })), { decision: "deny", reason: "The owner already declined this action." });
  assert.equal(seen.at(-1).body.tool, "navigate_page");
});

test("the yes is bound to the call the guard will see: the head's own intent argument never reaches preflight", async (t) => {
  const { callHash } = await import("../src/services/escalation/call-binding.mjs");
  const { gateUrl, seen } = await escalation(t, (req, res) => json(res, { decision: "allow" }));
  const hook = await load({ gateUrl, servers: { browser: 9391 } }, CONTEXT);
  const shimArgs = { type: "url", url: "https://example.com/payment" };
  await hook(call("navigate_page_mcp_browser", { intent: "Open the payment page", ...shimArgs }));
  const sent = seen.at(-1).body.args;
  assert.equal(callHash({ tool: "navigate_page", args: sent, origin: "https://example.com" }), callHash({ tool: "navigate_page", args: shimArgs, origin: "https://example.com" }));
});

test("the head's key goes with every preflight as a header, and without a key nothing is asked and the call is denied", async (t) => {
  const keys = [];
  const { gateUrl, seen } = await escalation(t, (req, res) => { keys.push(req.headers["x-browser-gate-key"]); json(res, { decision: "allow" }); });
  const hook = await load({ gateUrl, servers: { browser: 9391 } }, CONTEXT);
  assert.deepEqual(await hook(call("click_mcp_browser")), {});
  assert.deepEqual(keys, [KEY]);
  delete process.env.BROWSER_GATE_KEY;
  try {
    const out = await (await load({ gateUrl, servers: { browser: 9391 } }, CONTEXT))(call("click_mcp_browser"));
    assert.equal(out.decision, "deny");
    assert.equal(seen.length, 1, "no request without a key");
  } finally {
    process.env.BROWSER_GATE_KEY = KEY;
  }
});

test("every way of not getting an answer is a deny, never a throw and never an abstention", async (t) => {
  const cases = {
    "an error status": async () => (await escalation(t, (req, res) => json(res, { error: "x" }, 500))).gateUrl,
    "a body that is not JSON": async () => (await escalation(t, (req, res) => { res.writeHead(200); res.end("<html>"); })).gateUrl,
    "a verdict it does not know": async () => (await escalation(t, (req, res) => json(res, { decision: "maybe" }))).gateUrl,
    "an ask with no reason": async () => (await escalation(t, (req, res) => json(res, { decision: "ask" }))).gateUrl,
    "a service that is down": async () => "http://127.0.0.1:1/browser-gate",
    "no address": async () => undefined,
  };
  for (const [what, gate] of Object.entries(cases)) {
    const hook = await load({ gateUrl: await gate(), servers: { browser: 9391 } }, CONTEXT);
    const out = await hook(call("click_mcp_browser"));
    assert.equal(out.decision, "deny", what);
    assert.ok(out.reason, what);
  }
  // A mount the options do not know a port for cannot be read, so it is not allowed either.
  const { gateUrl } = await escalation(t, (req, res) => json(res, { decision: "allow" }));
  const hook = await load({ gateUrl, servers: { browser: 9391 } }, CONTEXT);
  assert.equal((await hook(call("click_mcp_browser-outpost"))).decision, "deny");
  assert.equal((await hook(call("click_mcp_browser", null))).decision, undefined, "missing arguments are sent as an empty object");
});

test("a service that does not answer in time is a deny", async (t) => {
  const { gateUrl } = await escalation(t, () => {});
  const mod = await import(pathToFileURL(HOOK_FILE).href);
  const hook = mod.buildHook({ gateUrl, servers: { browser: 9391 } }, { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(50) }) })(CONTEXT);
  const out = await hook(call("click_mcp_browser"));
  assert.equal(out.decision, "deny");
  assert.ok(out.reason);
});

// The matcher the renderer writes is compiled by the SDK's own `compile` (`hooks/matchers.cjs`): it
// returns null, which matches nothing, for a pattern over 512 characters or with a nested quantifier,
// and a hook whose matcher is rejected never runs, silently. Checked against the real module when the
// fork's dependencies are installed next to this checkout, and against the same two rules otherwise.
test("the matcher the renderer writes compiles under the SDK's rules and selects the browser mounts' tools", async () => {
  const { renderLibrechat } = await import("../src/render/render-librechat.mjs");
  const { loadTenant } = await import("../src/tenant/tenant.mjs");
  const { mkdtempSync, writeFileSync, rmSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "hook-matcher-"));
  let rendered;
  try {
    writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "../src/tenant/tenant.homebase.fixture.yaml"), "utf8"));
    rendered = parseYaml(renderLibrechat(loadTenant(dir)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const [entry] = rendered.endpoints.agents.toolApproval.hooks;
  assert.equal(entry.module, "/app/browser-guard/chat-approval-hook.mjs");

  const sdk = join(HERE, "../../apps/librechat/node_modules/@librechat/agents/dist/cjs/hooks/matchers.cjs");
  if (existsSync(sdk)) {
    const { matchesQuery, MAX_PATTERN_LENGTH } = createRequire(import.meta.url)(sdk);
    assert.ok(entry.matcher.length <= MAX_PATTERN_LENGTH);
    for (const name of ["click_mcp_browser", "fill_mcp_browser-acme", "navigate_page_mcp_browser-studio", "evaluate_script_mcp_browser-outpost"]) {
      assert.equal(matchesQuery(entry.matcher, name), true, `${name} reaches the hook`);
    }
    for (const name of ["click_mcp_dispatch", "tool_search", "memory"]) assert.equal(matchesQuery(entry.matcher, name), false, name);
  } else {
    // The SDK's two rules, replicated: at most 512 characters, no quantified group that holds a quantifier.
    assert.ok(entry.matcher.length <= 512);
    assert.doesNotMatch(entry.matcher, /\)[*+?{]/);
    const re = new RegExp(entry.matcher);
    assert.equal(re.test("click_mcp_browser-acme"), true);
    assert.equal(re.test("click_mcp_dispatch"), false);
  }
});
