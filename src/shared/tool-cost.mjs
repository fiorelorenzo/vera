#!/usr/bin/env node
// What every mounted tool costs, measured rather than guessed, so the eager set can be
// audited and kept inside a ceiling.
//
// The problem this exists for: an assistant whose context is full of tool definitions does
// not crash, it quietly stops being able to answer. Measured 2026-09-11, all tools loaded
// eagerly left `availableForMessages: 0`, and the set has grown three times since without
// anybody deciding to grow it.
//
// THREE ACCOUNTINGS, and mixing them is how every wrong number here was produced:
//
//   1. `chars / 4`, the usual rule of thumb. Wrong by 2.2x on dense JSON schema: measured
//      against the real budget it is 0.670 tokens per char, not 0.25.
//   2. LibreChat's own panel, which multiplies its count by `ANTHROPIC_TOOL_TOKEN_MULTIPLIER`
//      (2.6) and then displays it. Inflated about 3.1x against what Anthropic bills.
//   3. `contextUsage.breakdown` on a real assistant message, which is what LibreChat uses to
//      decide whether a message may leave. THIS is the number the ceiling is about, because
//      it is the one that produces `availableForMessages: 0`.
//
// So: the authoritative figure is (3), read with `--budget`. Because it needs a real message
// (and therefore a model call), the estimator below reproduces it from the schemas the
// servers hand out, calibrated against (3) once. Calibration measured 2026-09-14 over the 37
// eager tools whose schema is readable: 30,865 budget tokens for 44 tools, 0.670 budget
// tokens per schema char, per-tool spread 0.601 to 0.789 (p25 0.627, p75 0.683, median
// 0.659). The spread is narrow enough that a ceiling with any headroom is safe; `--compare`
// re-measures it and prints the drift, and is the only honest way to update the constant.
//
// Usage:
//   node tool-cost.mjs                the audit table: per server, tools, eager, cost
//   node tool-cost.mjs --tools        every tool with its estimated cost, eager marked
//   node tool-cost.mjs --budget       the real breakdown from the newest assistant message
//   node tool-cost.mjs --compare      estimate against budget, per tool, and the drift
//   node tool-cost.mjs --json         machine-readable, for the guard in sync-agents.mjs
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { librechatConfigFile, librechatLoginFile, tenantDir, tenantId } from "../tenant/tenant-dir.mjs";
import { signIdentity } from "../secrets/identity.mjs";
import { BROWSER_UA, headSession, headSessionFile } from "../tenant/head-session.mjs";
import { readSigningKey, signingKeyFile } from "../secrets/identity-key.mjs";
import { ownerUserIdOf } from "../tenant/scope.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { BANK_PLACEHOLDER, bankFor, personalServer, userKeyOf } from "../tenant/memory-bank.mjs";
import { contractOf } from "../tenant/tool-contracts.mjs";
import { headAgents, SYNC_HEADERS } from "./head-agents.mjs";

// The rendered config (`veractl render`'s `librechat.yaml` in the tenant's state dir, or
// `LIBRECHAT_CONFIG`), resolved when a function needs it so importing this module needs no tenant.
const configFile = () => librechatConfigFile(tenantId);
// Where the `${VAR}` placeholders in the config's headers resolve from: the `secrets.env` next to
// the rendered config, unless `LIBRECHAT_ENV` names another file.
const envFile = () => process.env.LIBRECHAT_ENV ?? join(dirname(configFile()), "secrets.env");
const CONTAINER = process.env.LIBRECHAT_CONTAINER ?? "vera-librechat";

// Budget tokens per character of JSON schema. See the calibration note above; `--compare`
// prints the drift against a real message, and this constant is only ever changed from that
// output, never from a fresh guess.
export const BUDGET_TOKENS_PER_CHAR = 0.67;

// LibreChat's own two tools, not from any MCP server. Neither is universal, despite the name:
// `tool_search` is injected only when an agent has at least one deferred tool to discover
// (`hasDeferredTools` in the SDK), and `subagent` only when `subagents.enabled` resolves to at
// least one spawn target (self-spawn counts). Every agent measured at first happened to have
// both, which is why `estimateSet` defaulted to charging them unconditionally; the first
// voice with neither (no MCP tools mounted, no `subagents` at all) is what exposed this. A caller that knows which of the two actually apply to the
// agent being priced passes its own `ownTools` map; `estimateSet`'s default keeps charging
// both, for callers (the CLI's own audit table, `--compare`) that read real agents which have
// always had them. `tool_search`'s 671 and `subagent`'s 465-with-self-spawn-only figure are
// both measured from a real breakdown 2026-09-14; `subagent` grows with named children (see
// `sync-agents.mjs`'s own comment on `EAGER_CEILING`, the measured delta).
export const LIBRECHAT_OWN_TOOLS = { tool_search: 671, subagent: 465 };

// The two tools a voice that may ask is equipped with (`voices[].asks`): one in its tools, `present` added by the head beside it. Both are
// the head's own, so no server can be asked for their schemas: these are the estimate above over each definition, measured 2026-12-22.
export const ASK_TOOLS = { ask_user_question: 1550, present: 1490 };

// The tools whose schema nothing here can read, with the cost taken from a real breakdown
// instead. A server that authenticates per user over OAuth keeps its token encrypted in Mongo
// and answers `invalid_token` to any probe, yet its eager tools still have to be counted, or the
// guard's total is short and a ceiling built on it is wrong in the dangerous direction. The
// figures are `contextUsage.breakdown.toolTokenCounts` of a real message (`--budget` prints
// them), measurements of one tenant's servers: they live in that tenant's own directory, in
// `tool-costs.json` (`{ "<tool key>": <budget tokens> }`, a tool key being `<tool>_mcp_<server>`),
// never in this file. `--compare` lists anything falling into this table, which is the signal to
// re-measure.
export const TOOL_COSTS_FILE = "tool-costs.json";

/** The tenant's measured costs for tools no probe can read; `{}` when it has no such file. */
export function loadToolCosts(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, TOOL_COSTS_FILE), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`${join(dir, TOOL_COSTS_FILE)}: ${err.message}`);
  }
}

// --- reading the server list out of the config, so there is one source ---------------------
//
// A second list of servers in this file would drift from the one the app reads: a server
// added to `librechat.yaml` would simply be missing from every audit, which is the failure
// this whole file exists to prevent. There is no YAML parser in the standard library and this
// repo carries no dependencies, so the `mcpServers` block is parsed directly. It throws on a
// shape it does not recognise rather than silently returning fewer servers.
function envValues() {
  if (!existsSync(envFile())) return {};
  const out = {};
  for (const line of readFileSync(envFile(), "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function expand(value, env) {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => {
    if (env[k] == null) throw new Error(`${envFile()} has no ${k}, which ${configFile()} references`);
    return env[k];
  });
}

const IDENTITY_PLACEHOLDER = /^\{\{VERA_IDENTITY:([a-z-]+)\}\}$/;

/**
 * A header the head fills per request with the signed-in person (`{{VERA_IDENTITY:<aud>}}`, `access-export.mjs`), filled
 * here with the installation's owner, signed with the operator's key (`identity.mjs`), because this probe runs as the operator
 * on the host. Without it the servers that refuse an unsigned call would price their eager tools from nothing and the sync
 * would refuse to write (measured 2026-10-20). Null, and the header is dropped, when there is no key or no owner: the server
 * then answers its own refusal and is reported as unreadable.
 */
function operatorIdentity(aud) {
  try {
    const tenant = loadTenant(tenantDir());
    const held = readSigningKey(signingKeyFile(tenant.id, "operator"));
    const email = tenant.access?.owner;
    // The installation's own probe: it signs as the owner, who runs it.
    const uid = ownerUserIdOf(tenant);
    return held && email && uid ? signIdentity({ uid, email, aud }, { ...held, tenant: tenant.id }) : null;
  } catch {
    return null;
  }
}

// The rendered config names a memory mount's bank and its writes' author with placeholders the head fills per verified user
// (`{{VERA_USER_BANK}}`, `{{VERA_USER_KEY}}`). The probe is the owner: it sends the owner's bank and key, as the head would
// for them, rather than the placeholder, which the memory gate refuses in a tag header and would otherwise read as a bank's name.
const USER_KEY_PLACEHOLDER = "{{VERA_USER_KEY}}";
function ownerMemoryStandIns() {
  let tenant = null;
  try { tenant = loadTenant(tenantDir()); } catch { /* no tenant to read: nothing to fill with */ }
  let bank = null;
  let key = null;
  try { if (tenant && personalServer(tenant)) bank = bankFor(tenant, { isOwner: true }); } catch { /* left as written */ }
  try { if (tenant) key = userKeyOf(ownerUserIdOf(tenant)); } catch { /* left as written */ }
  return { bank, key };
}

/** `text` with the per-user memory placeholders replaced by the owner's values, where the owner has them. */
function withOwnerMemory(text, standIns) {
  return text.replaceAll(BANK_PLACEHOLDER, standIns.bank ?? BANK_PLACEHOLDER).replaceAll(USER_KEY_PLACEHOLDER, standIns.key ?? USER_KEY_PLACEHOLDER);
}

export function serversFromConfig() {
  const CONFIG = configFile();
  const yaml = readFileSync(CONFIG, "utf8");
  const start = yaml.search(/^mcpServers:\s*$/m);
  if (start < 0) throw new Error(`no mcpServers block in ${CONFIG}`);
  // From the line after `mcpServers:` to the next top-level key (a line starting in column 0
  // that is neither blank nor a comment).
  const after = yaml.slice(start).replace(/^mcpServers:[^\n]*\n/, "");
  const end = after.search(/^(?![\s#])\S/m);
  const block = end < 0 ? after : after.slice(0, end);
  const env = envValues();
  const servers = [];
  const standIns = /\{\{VERA_USER_(BANK|KEY)\}\}/.test(block) ? ownerMemoryStandIns() : { bank: null, key: null };
  const heads = [...block.matchAll(/^ {2}([a-zA-Z0-9_-]+):\s*$/gm)];
  for (let i = 0; i < heads.length; i++) {
    const name = heads[i][1];
    const body = block.slice(heads[i].index, heads[i + 1]?.index ?? block.length);
    const type = body.match(/^ {4}type:\s*(\S+)/m)?.[1];
    if (type === "streamable-http" || type === "sse") {
      const rawUrl = body.match(/^ {4}url:\s*(\S+)/m)?.[1];
      if (!rawUrl) throw new Error(`server ${name} is ${type} with no url`);
      const headers = {};
      const hb = body.match(/^ {4}headers:\s*\n((?: {6}\S[^\n]*\n?)+)/m)?.[1] ?? "";
      for (const h of hb.matchAll(/^ {6}([A-Za-z0-9-]+):\s*(.+)$/gm)) {
        const raw = h[2].trim().replace(/^'([\s\S]*)'$/, "$1").replace(/^"([\s\S]*)"$/, "$1");
        const aud = raw.match(IDENTITY_PLACEHOLDER)?.[1];
        if (aud) {
          const signed = operatorIdentity(aud);
          if (signed) headers[h[1]] = signed;
          continue;
        }
        headers[h[1]] = withOwnerMemory(expand(raw, env), standIns);
      }
      const server = { name, kind: "http", url: withOwnerMemory(rawUrl, standIns), headers };
      // A placeholder the owner could not fill is never sent as it is: it would be read as a bank's name, or refused as a tag.
      const left = [server.url, ...Object.values(headers)].join("\n").match(/\{\{VERA_USER_(BANK|KEY)\}\}/)?.[0];
      if (left) server.unreadable = `${left} could not be filled with the owner's value (the tenant could not be read), so the mount was not probed`;
      servers.push(server);
    } else if (type === "stdio") {
      const command = body.match(/^ {4}command:\s*(\S+)/m)?.[1];
      const args = [...body.matchAll(/^ {6}- (.+)$/gm)].map((m) => m[1].trim());
      if (!command) throw new Error(`server ${name} is stdio with no command`);
      // The environment the head launches the mount with (`BROWSER_TOKEN` for the browser's HTTP client), filled from the head's
      // own env file. A variable the file does not have is left out: the server then says what it lacked.
      const stdioEnv = {};
      const eb = body.match(/^ {4}env:\s*\n((?: {6}\S[^\n]*\n?)+)/m)?.[1] ?? "";
      for (const e of eb.matchAll(/^ {6}([A-Z0-9_]+):\s*(.+)$/gm)) {
        const raw = e[2].trim().replace(/^'([\s\S]*)'$/, "$1").replace(/^"([\s\S]*)"$/, "$1");
        try { stdioEnv[e[1]] = expand(raw, env); } catch { /* not in the env file */ }
      }
      servers.push({ name, kind: "stdio", command, args, env: stdioEnv });
    } else if (type != null) {
      throw new Error(`server ${name} has unknown type ${type}`);
    }
  }
  if (!servers.length) throw new Error(`parsed no servers out of ${CONFIG}: the block's shape changed`);
  return servers;
}

// --- asking each server for its schemas ----------------------------------------------------
async function rpc(url, headers, body, sid) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  // A streamable-http server may answer either plain JSON or a single SSE frame.
  const line = text.split("\n").find((l) => l.startsWith("data: ")) ?? text;
  let json = null;
  try { json = JSON.parse(line.replace(/^data: /, "")); } catch { throw new Error(`${url} answered ${r.status} with a body that is not JSON-RPC: ${text.slice(0, 120)}`); }
  return { sid: r.headers.get("mcp-session-id"), json };
}

const HELLO = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tool-cost", version: "1" } } };
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

async function httpTools(server) {
  const hello = await rpc(server.url, server.headers, HELLO);
  if (hello.json.error) throw new Error(`initialize: ${JSON.stringify(hello.json.error).slice(0, 160)}`);
  await rpc(server.url, server.headers, { jsonrpc: "2.0", method: "notifications/initialized" }, hello.sid).catch(() => {});
  const list = await rpc(server.url, server.headers, LIST, hello.sid);
  if (!list.json.result?.tools) throw new Error(`tools/list: ${JSON.stringify(list.json).slice(0, 160)}`);
  return list.json.result.tools;
}

// The stdio servers run inside the container, against paths that only exist there, so the
// probe is a `docker exec` speaking JSON-RPC over stdin. One shot: three lines in, the
// process exits on EOF.
function stdioTools(server) {
  const input = [JSON.stringify(HELLO), JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), JSON.stringify(LIST)].join("\n") + "\n";
  // `-e NAME` with no value takes it from this process's environment, so a token never shows in the process list.
  const names = Object.keys(server.env ?? {});
  const run = spawnSync("docker", ["exec", "-i", ...names.flatMap((n) => ["-e", n]), CONTAINER, server.command, ...server.args], { input, encoding: "utf8", timeout: 60000, env: { ...process.env, ...server.env } });
  if (run.status !== 0 && !run.stdout) throw new Error(`docker exec ${server.command}: status ${run.status}, ${String(run.stderr).slice(0, 160)}`);
  for (const line of run.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let msg = null;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 2 && msg.result?.tools) return msg.result.tools;
  }
  throw new Error(`${server.name}: no tools/list answer over stdio`);
}

// The tool key an agent stores, which is what `ALWAYS_LOADED` and `tool_options` are written
// in. LibreChat strips a server-name prefix from a tool's own name, so the escalation server's
// `escalation_x` would be mounted as `x_mcp_escalation`. Anything reading a schema has
// to apply the same rule or the two sides never line up.
export function agentToolKey(server, toolName) {
  return `${toolName.replace(new RegExp(`^${server}_`), "")}_mcp_${server}`;
}

/**
 * Every tool every server exposes, keyed the way an agent stores it.
 *
 * A server that cannot be reached is reported rather than dropped: a per-user OAuth server keeps
 * its token encrypted in Mongo, so it answers `invalid_token` to anything this script can send.
 * Its eager tools still have to be counted, so the caller falls back to the tenant's measured
 * figures for them (`loadToolCosts`, `--budget`), and the omission is printed instead of quietly
 * lowering every total.
 */
export async function collectSchemas() {
  const tools = {};
  const unreachable = [];
  for (const server of serversFromConfig()) {
    try {
      if (server.unreadable) throw new Error(server.unreadable);
      const list = server.kind === "http" ? await httpTools(server) : stdioTools(server);
      for (const t of list) {
        // What is billed is what the provider receives: the name, the description and the
        // input schema. Counting the server's whole row would add fields that never leave
        // LibreChat.
        const chars = JSON.stringify({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema ?? {} }).length;
        tools[agentToolKey(server.name, t.name)] = { server: server.name, chars, estimate: Math.round(chars * BUDGET_TOKENS_PER_CHAR), contract: contractOf(t), readOnly: t.annotations?.readOnlyHint === true };
      }
    } catch (e) {
      unreachable.push({ server: server.name, reason: String(e.message).slice(0, 200) });
    }
  }
  return { tools, unreachable };
}

/**
 * What a set of tool keys costs, with the ones nobody could measure named. `ownTools`
 * defaults to charging both of LibreChat's own tools (right for the CLI's own audit table and
 * `--compare`, which read real, already-running agents that both apply to); a caller pricing
 * an agent that might have neither, like a voice with no MCP tools and no `subagents` at all,
 * passes the subset that actually applies to THAT agent.
 */
export function estimateSet(keys, tools, known = {}, ownTools = LIBRECHAT_OWN_TOOLS) {
  let total = 0;
  const perTool = [];
  const unmeasured = [];
  for (const k of keys) {
    const cost = tools[k]?.estimate ?? known[k];
    if (cost == null) { unmeasured.push(k); continue; }
    total += cost;
    perTool.push({ key: k, cost, measured: tools[k] ? "schema" : "budget" });
  }
  for (const [k, v] of Object.entries(ownTools)) { total += v; perTool.push({ key: k, cost: v, measured: "budget" }); }
  return { total, perTool: perTool.sort((a, b) => b.cost - a.cost), unmeasured };
}

// The head's picture tool a voice with `pictures: true` holds: the same estimate over its definition (`apps/librechat/packages/api/src/tools/pictures`).
export const PICTURE_TOOLS = { generate_picture: 410 };

/** The own tools of `voice` with the picture tool's cost: switched on by name, so it counts against the ceiling like a mounted tool. */
export const withPictureTool = (voice, ownTools) => (voice.pictures ? { ...ownTools, ...PICTURE_TOOLS } : ownTools);

/**
 * Whether a voice is equipped with `ASK_TOOLS`, and the own tools to price it with. A voice that may ask but has no room for the two under its ceiling
 * is left without them: a tool everyone holds by default must not be what fails a sync. An eager set already over the ceiling still fails it.
 */
export function askToolsFor(voice, eager, tools, known, ownTools) {
  if (!voice.asks) return { asks: false, ownTools };
  const priced = { ...ownTools, ...ASK_TOOLS };
  return estimateSet(eager, tools, known, priced).total <= voice.ceiling ? { asks: true, ownTools: priced } : { asks: false, ownTools };
}

// --- talking to LibreChat itself -----------------------------------------------------------
const BASE = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";

let cachedHeaders = null;
async function appHeaders() {
  if (cachedHeaders) return cachedHeaders;
  const loginFile = librechatLoginFile(tenantId);
  const creds = readFileSync(loginFile, "utf8");
  const email = creds.match(/^email:\s*(.+)$/m)?.[1]?.trim();
  const password = creds.match(/^pass:\s*(.+)$/m)?.[1]?.trim();
  if (!email || !password) throw new Error("no credentials for the app");
  const { token } = await headSession({ base: BASE, email, password, file: headSessionFile(loginFile) });
  // LibreChat's `uaParser` middleware answers `Illegal request` to anything without a
  // browser user-agent, so a script has to look like one.
  cachedHeaders = { authorization: `Bearer ${token}`, "user-agent": BROWSER_UA, ...SYNC_HEADERS };
  return cachedHeaders;
}

/**
 * The eager set per agent, read from the running agents rather than from `ALWAYS_LOADED`.
 *
 * An agent's eager set is every tool it holds MINUS the ones carrying `defer_loading`, which
 * is the only definition that matches what the model is actually sent. Reading the intended
 * list out of `sync-agents.mjs` instead would hide exactly the drift worth catching: a tool
 * added in the UI, or a `tool_options` entry that failed to be written.
 */
export async function eagerByAgent() {
  const headers = await appHeaders();
  /* An agent a person made for themselves is no voice: what it holds is theirs, not the installation's eager set. */
  const agents = (await headAgents({ base: BASE, headers })).filter((a) => !a.id.startsWith("agent_own_"));
  const out = [];
  for (const stub of agents) {
    // The list endpoint answers with `tools: []` for every agent: the tool set and its
    // options only come back from the per-agent route, so a count taken from the list is
    // silently zero and every cost computed from it is zero too.
    const a = await (await fetch(`${BASE}/api/agents/${stub.id}`, { headers })).json();
    const deferred = new Set(Object.entries(a.tool_options ?? {}).filter(([, o]) => o?.defer_loading).map(([k]) => k));
    const tools = a.tools ?? [];
    if (!tools.length) throw new Error(`agent ${stub.name} (${stub.id}) reports no tools: the sync has not run or the route changed`);
    out.push({ id: a.id, name: a.name, mounted: tools.length, eager: tools.filter((t) => !deferred.has(t)) });
  }
  return out;
}

// --- the authoritative number, from a real message -----------------------------------------
async function newestBreakdown() {
  const headers = await appHeaders();
  const convos = await (await fetch(`${BASE}/api/convos?pageNumber=1`, { headers })).json();
  for (const c of convos.conversations ?? []) {
    const msgs = await (await fetch(`${BASE}/api/messages/${c.conversationId}`, { headers })).json();
    const withBudget = (Array.isArray(msgs) ? msgs : []).filter((m) => m.metadata?.contextUsage?.breakdown);
    if (withBudget.length) {
      const newest = withBudget[withBudget.length - 1];
      return { conversationId: c.conversationId, at: newest.createdAt, breakdown: newest.metadata.contextUsage.breakdown };
    }
  }
  throw new Error("no assistant message carries contextUsage: send one message, then re-run");
}

// --- CLI -----------------------------------------------------------------------------------
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = new Set(process.argv.slice(2));
  const wantJson = args.has("--json");

  if (args.has("--budget") || args.has("--compare")) {
    const { conversationId, at, breakdown } = await newestBreakdown();
    if (args.has("--budget") && !args.has("--compare")) {
      const rows = Object.entries(breakdown.toolTokenCounts ?? {}).sort((a, b) => b[1] - a[1]);
      if (wantJson) { console.log(JSON.stringify({ conversationId, at, breakdown }, null, 2)); }
      else {
        console.log(`from ${conversationId} at ${at}`);
        console.log(`window ${breakdown.maxContextTokens.toLocaleString()} = instructions ${breakdown.instructionTokens.toLocaleString()} (system ${breakdown.systemMessageTokens.toLocaleString()} + tools ${breakdown.toolSchemaTokens.toLocaleString()}) + available ${breakdown.availableForMessages.toLocaleString()}`);
        console.log(`${rows.length} eager tools\n`);
        for (const [k, v] of rows) console.log(`${String(v).padStart(6)}  ${k}`);
      }
      process.exit(0);
    }
    // --compare: the estimator against the figure that actually gates a message.
    const { tools } = await collectSchemas();
    const rows = [];
    for (const [k, budget] of Object.entries(breakdown.toolTokenCounts ?? {})) {
      if (LIBRECHAT_OWN_TOOLS[k] != null) continue;
      const t = tools[k];
      if (!t) { rows.push({ key: k, budget, estimate: null }); continue; }
      rows.push({ key: k, budget, estimate: t.estimate, chars: t.chars, ratio: budget / t.chars });
    }
    const paired = rows.filter((r) => r.estimate != null);
    const sumB = paired.reduce((a, r) => a + r.budget, 0);
    const sumC = paired.reduce((a, r) => a + r.chars, 0);
    const ratios = paired.map((r) => r.ratio).sort((a, b) => a - b);
    const q = (p) => ratios[Math.floor(ratios.length * p)];
    if (wantJson) console.log(JSON.stringify({ measured: sumB / sumC, constant: BUDGET_TOKENS_PER_CHAR, pairs: paired.length, rows }, null, 2));
    else {
      console.log(`${paired.length} tools with both figures, ${rows.length - paired.length} budget-only (${rows.filter((r) => r.estimate == null).map((r) => r.key).join(", ") || "none"})`);
      console.log(`measured ${(sumB / sumC).toFixed(4)} budget tokens per char against the constant ${BUDGET_TOKENS_PER_CHAR}: drift ${(((sumB / sumC) / BUDGET_TOKENS_PER_CHAR - 1) * 100).toFixed(1)}%`);
      console.log(`per-tool spread: min ${q(0).toFixed(3)} p25 ${q(0.25).toFixed(3)} median ${q(0.5).toFixed(3)} p75 ${q(0.75).toFixed(3)} max ${ratios[ratios.length - 1].toFixed(3)}`);
    }
    process.exit(0);
  }

  const { tools, unreachable } = await collectSchemas();
  // The eager set is read from the agent itself rather than from `ALWAYS_LOADED`, so the
  // table says what is running and not what the file intends.
  const agents = await eagerByAgent();

  if (wantJson) {
    console.log(JSON.stringify({ tools, unreachable, agents }, null, 2));
    process.exit(0);
  }

  const eager = new Set(agents.flatMap((a) => a.eager));
  const per = {};
  for (const [k, v] of Object.entries(tools)) {
    const s = (per[v.server] ??= { tools: 0, chars: 0, all: 0, eager: 0, eagerCost: 0 });
    s.tools++; s.chars += v.chars; s.all += v.estimate;
    if (eager.has(k)) { s.eager++; s.eagerCost += v.estimate; }
  }
  console.log(`server               tools  eager   eager cost   all eager would be`);
  for (const [s, v] of Object.entries(per).sort((a, b) => b[1].all - a[1].all)) {
    console.log(`${s.padEnd(20)} ${String(v.tools).padStart(5)} ${String(v.eager).padStart(6)} ${String(v.eagerCost.toLocaleString()).padStart(12)} ${String(v.all.toLocaleString()).padStart(20)}`);
  }
  const totalAll = Object.values(per).reduce((a, v) => a + v.all, 0);
  console.log(`\n${Object.keys(tools).length} tools measured, ${totalAll.toLocaleString()} budget tokens if every one were eager`);
  for (const a of agents) {
    const { total, unmeasured } = estimateSet(a.eager, tools, loadToolCosts(tenantDir()));
    console.log(`${a.name}: ${a.eager.length} eager, estimated ${total.toLocaleString()} budget tokens${unmeasured.length ? ` (+${unmeasured.length} unmeasured: ${unmeasured.join(", ")})` : ""}`);
  }
  for (const u of unreachable) console.log(`\nunreachable: ${u.server} (${u.reason})`);
  if (args.has("--tools")) {
    console.log("\ncost  eager  tool");
    for (const [k, v] of Object.entries(tools).sort((a, b) => b[1].estimate - a[1].estimate)) {
      console.log(`${String(v.estimate).padStart(6)}  ${eager.has(k) ? "EAGER   " : "        "} ${k}`);
    }
  }
}
