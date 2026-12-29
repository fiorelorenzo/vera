// What the update proof asks of a running installation, run INSIDE it (`update-proof.mjs` starts this in a container of the services image with the installation's root
// mounted at its own path, as `install.sh` starts the installer). Each step prints what it saw and ends with one line, `RESULT <json>`, which the proof reads.
//
//   baseline            one chat turn answered by the model double: the conversation the update must leave as it was
//   loop                a request loop against the head's door until SIGTERM: how many requests, how many were not answered, the longest wait
//   stream              a slow generation read as the head's page reads it (SSE) until it ends: the one an update must not cut
//   conversation <id>   how many messages the conversation has and whether the baseline's reply is still there
//   vendor              which agents hold the tools of the vendor's server
//   calls               reads of every service called as a person, made from each head that runs, until SIGTERM (`update-proof.mjs --from`)
//   settings <call>     `update` | `rollback` | `check` | `state` through the Settings service, as the head makes the call, then (for the first two) follows the
//                       update's own status until it ends, printing each phase it passes with the time
//
//   node tools/proofs/update-steps.mjs <step> --root <dir> [--tenant <id>] [--to <version>] [--id <id>]
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HEAD, log, settingsClient, signIn, until } from "./head-client.mjs";
import { layoutFor } from "../../src/install/install.mjs";
import { HEAD_CALLS } from "./update-proof/from.mjs";
import { census, seed } from "./update-proof/data.mjs";

export const BASELINE_PROMPT = "[upd:baseline] say that the installation answers";
export const BASELINE_REPLY = "The installation answers before the update.";
export const STREAM_PROMPT = "[upd:stream] answer slowly";
export const STREAM_END = "END-OF-STREAM";

const result = (value) => process.stdout.write(`RESULT ${JSON.stringify(value)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startTurn(L, prompt) {
  const session = await signIn(L);
  const agentId = JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8")).chat;
  if (!agentId) throw new Error("no agent for the chat voice in agents.json");
  const sent = await fetch(`${HEAD}/api/agents/chat/agents`, {
    method: "POST",
    headers: { ...session.headers, "content-type": "application/json", "X-LibreChat-Generation-Protocol": "2" },
    body: JSON.stringify({ endpoint: "agents", agent_id: agentId, text: prompt, conversationId: "new", parentMessageId: "00000000-0000-0000-0000-000000000000", generationProtocolVersion: 2 }),
  });
  const started = await sent.json().catch(() => null);
  if (!sent.ok || started?.status !== "started") throw new Error(`the head did not take the turn: ${sent.status} ${JSON.stringify(started)}`);
  return { session, conversationId: started.conversationId, streamId: started.streamId ?? started.conversationId };
}

const textOf = (message) => {
  const parts = Array.isArray(message.content) ? message.content.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("") : "";
  return (parts || message.text || "").trim();
};

async function lastReply(session, conversationId) {
  const res = await fetch(`${HEAD}/api/messages/${encodeURIComponent(conversationId)}`, { headers: session.headers });
  if (!res.ok) return null;
  const messages = await res.json();
  const reply = [...messages].reverse().find((m) => m.isCreatedByUser === false);
  return { reply, count: messages.length };
}

async function baseline(L) {
  const { session, conversationId } = await startTurn(L, BASELINE_PROMPT);
  const done = await until("the baseline reply", async () => {
    const found = await lastReply(session, conversationId);
    return found?.reply && found.reply.unfinished !== true ? found : null;
  }, { timeoutMs: 180_000, everyMs: 2500 });
  if (!textOf(done.reply).includes(BASELINE_REPLY)) throw new Error(`the reply is not the double's: ${JSON.stringify(textOf(done.reply).slice(0, 200))}`);
  log(`conversation ${conversationId} holds ${done.count} messages`);
  result({ conversationId, messages: done.count });
}

/** The tools of the vendor's server (`vendor.mjs`) the agents hold, by agent. */
async function vendorTools(L) {
  const session = await signIn(L);
  const agents = {};
  for (const [voice, id] of Object.entries(JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8")))) {
    const res = await fetch(`${HEAD}/api/agents/${id}/expanded`, { headers: { ...session.headers, "x-vera-sync": "1" } }); // the agent sync's own header: the image's src may predate its constant
    if (!res.ok) throw new Error(`agent ${voice}: ${res.status}`);
    const tools = ((await res.json()).tools ?? []).filter((key) => key.endsWith("_mcp_vendor"));
    if (tools.length) agents[voice] = tools;
  }
  log(`agents holding the vendor's tools: ${JSON.stringify(agents)}`);
  result({ agents });
}

async function conversation(L, _tenant, { id }) {
  const session = await signIn(L);
  const found = await lastReply(session, id);
  if (!found?.reply) throw new Error(`conversation ${id} has no reply any more`);
  log(`conversation ${id}: ${found.count} messages, last reply "${textOf(found.reply).slice(0, 60)}"`);
  result({ messages: found.count, replyIntact: textOf(found.reply).length > 0 });
}

/**
 * One GET of the door as the proxy makes it: with the install's public hostname as `Host` (fetch cannot set one), so a door that matches only
 * `127.0.0.1` fails here instead of passing (2026-11-02: an empty 200 for every public request). An empty body is a failure too.
 */
function getAsPublic(path, host) {
  const { hostname, port } = new URL(HEAD);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, headers: { host }, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function loop(L) {
  const host = /^domain:\s*(\S+)/m.exec(readFileSync(join(L.tenantDir, "tenant.yaml"), "utf8"))?.[1]?.replace(/^["']|["']$/g, "") || "localhost";
  const stats = { requests: 0, errors: 0, firstErrors: [], errorTimes: [], slowest: 0, startedAt: Date.now(), endedAt: 0 };
  let stop = false;
  process.on("SIGTERM", () => { stop = true; });
  process.on("SIGINT", () => { stop = true; });
  log("loop running");
  for (let i = 0; !stop; i++) {
    const path = i % 5 === 4 ? "/api/config" : "/health";
    const t0 = Date.now();
    try {
      const res = await getAsPublic(path, host);
      if (res.status !== 200) throw new Error(`${path} answered ${res.status}`);
      if (res.body.length === 0) throw new Error(`${path} answered 200 with an empty body`);
    } catch (err) {
      stats.errors += 1;
      if (stats.errorTimes.length < 500) stats.errorTimes.push(Date.now());
      if (stats.firstErrors.length < 5) stats.firstErrors.push(`${new Date().toISOString()} ${path} ${err.cause?.code ?? err.message}`);
    }
    stats.requests += 1;
    stats.slowest = Math.max(stats.slowest, Date.now() - t0);
    await sleep(100);
  }
  stats.endedAt = Date.now();
  result(stats);
}

async function stream(L) {
  const { session, conversationId, streamId } = await startTurn(L, STREAM_PROMPT);
  const startedAt = Date.now();
  log(`slow turn started in ${conversationId}`);
  const res = await fetch(`${HEAD}/api/agents/chat/stream/${encodeURIComponent(streamId)}`, { headers: { ...session.headers, accept: "text/event-stream" } });
  if (!res.ok) throw new Error(`the stream answered ${res.status}`);
  const decoder = new TextDecoder();
  let events = 0;
  let final = false;
  let carry = "";
  for await (const chunk of res.body) {
    carry += decoder.decode(chunk, { stream: true });
    const lines = carry.split("\n");
    carry = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      events += 1;
      if (/"final"\s*:\s*true/.test(line)) final = true;
    }
  }
  const endedAt = Date.now();
  const found = await until("the finished reply", async () => {
    const got = await lastReply(session, conversationId);
    return got?.reply && got.reply.unfinished !== true ? got : null;
  }, { timeoutMs: 60_000, everyMs: 2000 });
  const text = textOf(found.reply);
  const complete = text.includes(STREAM_END) && text.includes("w000");
  log(`the stream ran ${Math.round((endedAt - startedAt) / 1000)} s with ${events} events, final=${final}, reply ${text.length} characters, complete=${complete}`);
  result({ conversationId, startedAt, endedAt, events, final, chars: text.length, complete });
}

async function calls(L) {
  const { session } = { session: await signIn(L) };
  const env = ["-e", `PROOF_USER_ID=${session.user?.id ?? session.user?._id}`, "-e", `PROOF_EMAIL=${session.email}`];
  const rounds = [];
  let stop = false;
  process.on("SIGTERM", () => { stop = true; });
  process.on("SIGINT", () => { stop = true; });
  log("calls running");
  while (!stop) {
    for (const head of ["vera-librechat", "vera-librechat-next"]) {
      const at = Date.now();
      const out = await new Promise((resolve) => {
        const child = spawn("docker", ["exec", "-i", "-w", "/app/api", ...env, head, "node", "-"], { stdio: ["pipe", "pipe", "ignore"] });
        let stdout = "";
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.on("close", () => resolve(stdout));
        child.stdin.end(HEAD_CALLS);
      });
      // A head that is not there, or is going, answers nothing: it serves nobody then.
      const line = out.split("\n").find((each) => each.startsWith("CALLS "));
      if (line) rounds.push({ at, head, answers: JSON.parse(line.slice(6)) });
    }
    await sleep(1000);
  }
  result({ rounds });
}

/** The Settings service as the head calls it; for an update or a rollback it then follows the update's own status to its end. */
async function settings(L, tenantId, { call: what, to }) {
  const session = await signIn(L);
  const client = settingsClient(L, tenantId, session);
  const show = (r) => `${r.status} ${JSON.stringify(r.json ?? r.text).slice(0, 300)}`;
  if (what === "state" || what === "check") {
    const r = await client(what === "check" ? "POST" : "GET", what === "check" ? "/v1/updates/check" : "/v1/updates");
    log(show(r));
    result({ status: r.status, body: r.json });
    return;
  }
  const started = await client("POST", what === "update" ? "/v1/updates/run" : "/v1/updates/rollback", what === "update" && to ? { to } : {});
  log(`${what}: ${show(started)}`);
  if (started.status !== 202) throw new Error(`the ${what} was not started: ${show(started)}`);
  const seen = [];
  let last = "";
  const deadline = Date.now() + 45 * 60_000;
  let final = null;
  while (Date.now() < deadline) {
    await sleep(2000);
    let r;
    try {
      r = await client("GET", "/v1/updates");
    } catch {
      continue; // the Settings service restarts for a few seconds in the middle of an update
    }
    const u = r.json?.update;
    if (!u || u.id === undefined) continue;
    const key = `${u.phase}/${u.outcome}/${u.agentsRunning}`;
    if (key !== last) {
      last = key;
      seen.push({ at: Date.now(), phase: u.phase, outcome: u.outcome, agentsRunning: u.agentsRunning });
      log(`  ${new Date().toISOString()} phase=${u.phase} outcome=${u.outcome}${u.agentsRunning ? ` agents=${u.agentsRunning}` : ""}${u.message ? ` (${u.message})` : ""}`);
    }
    if (u.id !== null && u.outcome !== "running" && !(u.outcome === "waiting" && u.agentsRunning > 0)) {
      final = { ...u, running: r.json.running, previous: r.json.previous };
      break;
    }
  }
  if (!final) throw new Error("the update did not end within 45 minutes");
  result({ seen, final });
}

const STEPS = { baseline, conversation, loop, stream, settings, calls, seed, census, vendor: vendorTools };

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, tenant: { type: "string", default: "vera" }, to: { type: "string" }, id: { type: "string" } } });
  const step = STEPS[positionals[0]];
  if (!step || !values.root) {
    process.stderr.write(`usage: update-steps.mjs <${Object.keys(STEPS).join("|")}> --root <dir> [--tenant <id>] [--to <version>] [--id <id>]\n`);
    process.exit(2);
  }
  try {
    await step(layoutFor(values.root, values.tenant), values.tenant, { id: values.id ?? positionals[1], to: values.to, call: positionals[1] });
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
