#!/usr/bin/env node
// TEST FIXTURE, not shipped and never edited: the browser shim exactly as it was on main before the typed-password tools
// (LOR-522), copied byte for byte from `git show origin/main:packages/browser-guard/mcp-shim.mjs` (after LOR-519/LOR-521).
// `mcp-shim-dark.test.mjs` runs the same session through this and through the real shim with the tools switched off and asserts
// that nothing the model, the child or the service sees differs. It is the baseline that test is a difference against; if main's
// shim changes on purpose, copy the new one here.
// LOR-240, the half that was missing: the gate in the actual call path.
//
// `escalation/browser-gate.mjs` was a correct, tested gate that nothing called. The browser
// tools reach the assistant as an MCP server, so a control that depends on the model choosing
// to call `guardAction` first is exactly the prompt-only gate that is not a gate: the same
// model that should ask for confirmation is the one clicking the button.
//
// So this sits between LibreChat and `chrome-devtools-mcp` as a stdio proxy. Every JSON-RPC
// message passes through untouched except a `tools/call` for a tool that can change something,
// and those are cleared with the escalation service before they are forwarded. A refusal is
// answered here, as an error result the model reads, and the call never reaches Chrome.
//
// It holds no policy of its own, on purpose. It runs inside the LibreChat container, where
// neither this repo nor the `orca` CLI exists, so it posts the facts it has to
// `http://127.0.0.1:8321/browser-gate` (loopback, reachable because the container uses host
// networking) and the escalation service classifies, gates and answers. One copy of the six
// classes, in the file that also knows how to reach his phone.
//
// The facts it sends are the ones the caller cannot lie about:
//
//   1. the tool name and its arguments, which is where a script that deletes something, a form
//      value that says refund, or a navigation to a payouts page actually appears;
//   2. the pages the profile currently has open, read live from Chrome's own CDP endpoint,
//      because a click carries an opaque snapshot uid and says nothing by itself while the
//      surface it lands on says plenty.
//
// Fails closed: an unreachable escalation service, a non-200, an unparseable answer or a
// timeout all refuse. A false refusal costs one tap; a missed one costs money.
//
// Usage, from `librechat.yaml`:
//   node /app/browser-guard/mcp-shim.mjs -- node /app/data/mcp/.../chrome-devtools-mcp.js --browserUrl http://127.0.0.1:9391

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
// LOR-591: the one deliberate change since the copy, mirrored here so the comparison stays about LOR-522 alone.
import { screenshotArgs, fitScreenshotForModel } from "./model-screenshot.mjs";
import { detectChallenge } from "./challenge-detect.mjs";
// LOR-594: the second deliberate change since the copy, mirrored here for the same reason: what the gate asks about.
import { judgeCall, parseSnapshot, splitSnapshot, hasSnapshotLines, createLabelCache, targetFor } from "./gate-rules.mjs";

const sep = process.argv.indexOf("--");
const childArgv = sep >= 0 ? process.argv.slice(sep + 1) : [];
if (childArgv.length === 0) {
  console.error("usage: mcp-shim.mjs -- <server command> [args...]");
  process.exit(2);
}

// The profile this shim guards, read from the child's own `--browserUrl`, so the two can never
// disagree about which Chrome is being driven.
const urlFlag = childArgv.indexOf("--browserUrl");
const CDP_URL = (urlFlag >= 0 ? childArgv[urlFlag + 1] : process.env.BROWSER_CDP_URL) || "http://127.0.0.1:9391";
const GATE_URL = process.env.BROWSER_GATE_URL || "http://127.0.0.1:8321/browser-gate";
// LOR-514: who started the run this shim serves, for the gate's decision log. It is the
// environment the launcher gave this process, never a tool argument: the model chooses the
// arguments of every call it makes and cannot choose the environment of the process serving
// it. Whatever starts a shim for a dispatched worker, a schedule or a memory pass sets the kind
// and the run id; the LibreChat mounts set `person` (`deploy/compose/librechat.yaml`, `render-librechat.mjs`). A
// launcher that sets nothing is logged as `unknown`, never as the most trusted kind. A value
// outside the kinds is a launcher mistake and stops the shim rather than mislabel rows.
const INITIATOR = process.env.BROWSER_INITIATOR || "unknown";
if (!["person", "worker", "scheduled", "memory", "unknown"].includes(INITIATOR)) {
  console.error(`[browser-guard] BROWSER_INITIATOR=${INITIATOR} is not one of person, worker, scheduled, memory, unknown`);
  process.exit(2);
}
const RUN_ID = process.env.BROWSER_RUN_ID || null;
// The wait is the human's, not the machine's: a gate sits on his phone until he answers, and
// the other traffic on this pipe keeps flowing while it does.
const GATE_TIMEOUT_MS = Number(process.env.BROWSER_GATE_HTTP_TIMEOUT_MS ?? 6 * 60 * 60 * 1000);
// LOR-347: the profile behind that CDP url is normally STOPPED, and this is what makes sure it
// is running before a call reaches it. The broker is asked by port rather than by name, so the
// profile is never named twice in two places that could disagree.
const BROKER_URL = process.env.BROWSER_BROKER_URL || "http://127.0.0.1:8322/ensure";
const CDP_PORT = Number(new URL(CDP_URL).port);
// A server instance whose Chrome was restarted under it heals itself, but not instantly:
// measured 2026-09-15, a call issued right after the browser came up failed and the same call
// succeeded 2.06 s later with no restart of anything. So a connection error is retried here
// rather than handed to the model, which would otherwise be told the browser is unreachable
// and go looking for another route.
const RETRY_MAX = Number(process.env.BROWSER_RETRY_MAX ?? 6);
const RETRY_DELAY_MS = Number(process.env.BROWSER_RETRY_DELAY_MS ?? 400);

// Anything that can change the page, the account behind it, or a file on disk. The reads
// (`take_snapshot`, `take_screenshot`, `list_pages`, the console and network tools) are absent
// on purpose: they are the assistant's eyes, and gating them would make it useless while
// protecting nothing.
const MUTATING = new Set([
  "click", "drag", "fill", "fill_form", "type_text", "press_key",
  "upload_file", "handle_dialog", "evaluate_script", "navigate_page",
]);

async function openPages() {
  try {
    const r = await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(3000) });
    const list = await r.json();
    return list.filter((t) => t.type === "page").map((t) => ({ url: t.url, title: t.title }));
  } catch {
    // Chrome unreachable means the call is about to fail on its own; do not invent a refusal.
    return [];
  }
}

// The pre-filter, fetched from the same service that owns the patterns. Without it every
// mutating call would have to round-trip, so a restarting escalation service would stop the
// browser entirely instead of only stopping the actions that need an answer.
//
// LOR-594: it runs the very function the service classifies with (`gate-rules.mjs`'s `judgeCall`) on the
// patterns the service serves, so a candidate is exactly a call the service would hold. What a click acts on
// is read from the shim's own copy of the last snapshots (`labels`), and what the service reads on its side is
// the copy `noteSnapshot` posts to it.
//
// Unavailable policy means every mutating call is a candidate, which fails closed rather than
// open. Loaded lazily and cached, so the shim starts even if the service is not up yet.
let policy = null;
const labels = createLabelCache();
const folded = (text) => String(text ?? "").replace(/[\u2018\u2019\u02bc]/g, "'");
async function facts(tool, args) {
  const pages = await openPages();
  return {
    pages,
    tool,
    args: JSON.stringify(args ?? {}).slice(0, 2000),
    surface: pages.map((p) => `${p.url} ${p.title}`).join(" | "),
    pageUrls: pages.map((p) => p.url),
    target: targetFor(args, labels, tool),
  };
}
async function candidate(tool, args) {
  if (!policy) {
    try {
      const r = await fetch(`${GATE_URL.replace(/\/browser-gate$/, "")}/browser-gate/policy`, { signal: AbortSignal.timeout(3000) });
      const p = await r.json();
      policy = {
        classes: Object.entries(p.classes ?? {}).map(([name, s]) => [name, new RegExp(s, "i")]),
        risky: (p.risky ?? []).map((s, i) => ({ name: String(i), re: new RegExp(s, "i") })),
      };
    } catch {
      return true;
    }
  }
  const f = await facts(tool, args);
  return judgeCall({ ...f, args: folded(f.args), surface: folded(f.surface) }, policy).length > 0;
}

async function clear(tool, args) {
  const f = await facts(tool, args);
  const body = JSON.stringify({ tool, args: args ?? {}, pages: f.pages, target: f.target, cdpPort: CDP_PORT, initiator: INITIATOR, runId: RUN_ID });
  const r = await fetch(GATE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(GATE_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`gate answered ${r.status}`);
  const answer = await r.json();
  return { approved: answer?.approved === true, gated: answer?.gated === true, declined: answer?.declined === true, askInChat: answer?.askInChat === true, class: answer?.class, reason: answer?.reason, decisionId: answer?.decisionId, labelsStale: answer?.labelsStale === true };
}

// LOR-594: the labels of every tree the browser server hands the model, kept here for the pre-filter and posted to the service,
// which judges a click before the tool runs (the head's hook) from the same data. Not only `take_snapshot`: `wait_for` always
// returns a fresh snapshot, and so do the input tools with `includeSnapshot`, and each one renumbers the uids the model will use
// next. The tools that can only echo page text (a script's result, the console, the network) are not read: a page writes those.
// Nothing is cleared on a navigation (a uid is never reused, and the browser server keeps the old tree until the next snapshot of
// the tab); a restart of this shim is a restart of the browser server's counter, so it tells the service to forget (`resetLabels`).
// Best effort: a post the service did not hear leaves the head's hook reading a click it cannot label, which it lets through unless
// the page is an action page; the shim's own check still holds the labels, and when it refuses a call the service says the labels
// were out of date (`labelsStale`), the shim posts them all again, and the model is told to take a snapshot and repeat.
const SNAPSHOT_TOOLS = new Set(["take_snapshot", "wait_for", "click", "drag", "hover", "fill", "fill_form", "type_text", "press_key", "handle_dialog", "upload_file", "navigate_page", "new_page", "select_page", "close_page", "resize_page", "emulate"]);
const TOUCH_TOOLS = new Set(["click", "fill", "fill_form"]);
const SNAPSHOT_TEXT_MAX = 4_000_000;
async function noteSnapshot(text) {
  if (text.length > SNAPSHOT_TEXT_MAX) return;
  const snap = parseSnapshot(text);
  labels.add(snap);
  await postSnapshot(snap);
}
async function postSnapshot(snap) {
  for (const part of splitSnapshot(snap)) await postLabels({ snapshot: part });
}
// Forget what the service holds for this profile and tell it everything this shim holds.
async function repostLabels() {
  await postLabels({ reset: true });
  for (const snap of labels.dump()) await postSnapshot(snap);
}
async function postLabels(body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`${GATE_URL}/snapshot`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cdpPort: CDP_PORT, ...body }),
        signal: AbortSignal.timeout(2000),
      });
      if (r.ok) return;
    } catch (err) {
      if (attempt === 1) console.error(`[browser-guard] could not report the page labels: ${err.message}`);
    }
  }
}
postLabels({ reset: true });

// LOR-514: how a call the gate let through ended. Best effort by nature: the action has already
// happened, so a failure to report it is logged here and nothing can be undone.
async function reportOutcome(decision, tool, ok) {
  try {
    await fetch(`${GATE_URL}/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decisionId: decision.id, verdict: decision.verdict, tool, ok, initiator: INITIATOR, runId: RUN_ID }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.error(`[browser-guard] could not report the outcome of ${tool}: ${err.message}`);
  }
}

// LOR-518: a bot challenge is recognised here, in code, not by the model. The tools whose results
// show what a page says are scanned; a hit asks the escalation service to raise the screen
// handoff and the model's tool result gets one more line telling it so and that it must wait. The
// shim never touches the challenge. Fails soft in the one direction that matters: if the service
// cannot raise a handoff the line still tells the model there is a wall and to stop.
const CHALLENGE_TOOLS = new Set(["navigate_page", "new_page", "select_page", "take_snapshot", "evaluate_script", "list_pages"]);
const SCAN_MAX_CHARS = 200_000;

async function challengeNote(tool, msg) {
  if (msg.error || msg.result?.isError === true) return null;
  const parts = Array.isArray(msg.result?.content) ? msg.result.content : [];
  const text = parts.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n").slice(0, SCAN_MAX_CHARS);
  const found = detectChallenge(text);
  if (!found.challenged) return null;
  console.error(`[browser-guard] ${tool}: bot challenge (${found.signal}), asking for a handoff`);
  try {
    const r = await fetch(`${GATE_URL}/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, signal: found.signal, cdpPort: CDP_PORT, initiator: INITIATOR, runId: RUN_ID }),
      signal: AbortSignal.timeout(Number(process.env.BROWSER_CHALLENGE_TIMEOUT_MS ?? 120_000)),
    });
    const answer = await r.json();
    if (typeof answer?.message === "string") return answer.message;
  } catch (err) {
    console.error(`[browser-guard] challenge handoff request failed: ${err.message}`);
  }
  return `Bot challenge detected on this page (${found.signal}), and no handoff could be raised: the escalation service did not answer. `
    + `Do not try to solve it, click it or look for a way around it. Tell the owner there is a bot challenge and stop.`;
}

// Ask the broker for the profile. Every `tools/call` goes through this, not only the mutating
// ones the gate cares about: `take_snapshot` needs a running browser exactly as much as
// `click` does, and the model is never told to manage a profile.
//
// Fails soft, unlike the gate: an unreachable broker means the call goes through to whatever
// state the browser is in, because refusing here would take the browser away over a
// bookkeeping service being down, and a browser that answers is the safe direction for a
// control whose job is availability. The gate above is the one that fails closed.
async function ensureProfile() {
  try {
    const r = await fetch(BROKER_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cdpPort: CDP_PORT }),
      signal: AbortSignal.timeout(Number(process.env.BROWSER_BROKER_TIMEOUT_MS ?? 90_000)),
    });
    const answer = await r.json().catch(() => ({}));
    if (r.ok && answer?.ok) return { ok: true };
    return { ok: false, reason: answer?.reason || `broker answered ${r.status}` };
  } catch (err) {
    console.error(`[browser-guard] broker unreachable (${err.message}); forwarding anyway`);
    return { ok: true, brokerDown: true };
  }
}

const CONNECT_ERROR = /Could not connect to Chrome|Failed to fetch browser webSocket URL|ECONNREFUSED/;

const child = spawn(childArgv[0], childArgv.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
child.on("exit", (code) => process.exit(code ?? 0));

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const forward = (line) => child.stdin.write(`${line}\n`);

// Calls currently in flight through the child, by JSON-RPC id, so a connection error can be
// retried with the original request rather than reported. Everything else the child says is
// passed straight through, so the pipe stays transparent for reads, notifications and
// anything a future server version adds.
const inflight = new Map();

const childOut = createInterface({ input: child.stdout });
childOut.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stdout.write(`${line}\n`);
    return;
  }
  const pending = msg?.id !== undefined ? inflight.get(msg.id) : undefined;
  if (!pending) {
    process.stdout.write(`${line}\n`);
    return;
  }
  const text = JSON.stringify(msg.result ?? msg.error ?? "");
  if (CONNECT_ERROR.test(text) && pending.attempts < RETRY_MAX) {
    pending.attempts++;
    console.error(`[browser-guard] ${pending.tool}: browser not answering yet, retry ${pending.attempts}/${RETRY_MAX}`);
    setTimeout(() => forward(pending.line), RETRY_DELAY_MS);
    return;
  }
  inflight.delete(msg.id);
  if (pending.decision) reportOutcome(pending.decision, pending.tool, !msg.error && msg.result?.isError !== true);
  const ok = !msg.error && msg.result?.isError !== true;
  const resultText = (Array.isArray(msg.result?.content) ? msg.result.content : []).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
  const labelsSent = ok && SNAPSHOT_TOOLS.has(pending.tool) && hasSnapshotLines(resultText) ? noteSnapshot(resultText) : Promise.resolve();
  if (!msg.error && msg.result?.isError !== true && pending.tool === "take_screenshot" && fitScreenshotForModel(msg.result)) line = JSON.stringify(msg);
  if (!CHALLENGE_TOOLS.has(pending.tool) && !(ok && SNAPSHOT_TOOLS.has(pending.tool) && hasSnapshotLines(resultText))) {
    process.stdout.write(`${line}\n`);
    return;
  }
  // Held until the handoff request answers (a couple of seconds); other ids keep flowing.
  labelsSent
    .then(() => challengeNote(pending.tool, msg))
    .then((note) => {
      if (note) msg.result.content.push({ type: "text", text: note });
      send(msg);
    })
    .catch(() => process.stdout.write(`${line}\n`));
});

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    forward(line);
    return;
  }
  if (msg?.method !== "tools/call" || msg?.id === undefined) {
    forward(line);
    return;
  }

  const name = msg.params?.name;
  if (name === "take_screenshot") {
    msg.params.arguments = screenshotArgs(msg.params.arguments);
    line = JSON.stringify(msg);
  }
  if (name === "take_snapshot" && msg.params?.arguments && typeof msg.params.arguments === "object" && "filePath" in msg.params.arguments) {
    // Only the line that is forwarded: the password guard still reads the call as it was made and refuses it while a value is held.
    const forwarded = JSON.parse(line);
    delete forwarded.params.arguments.filePath;
    line = JSON.stringify(forwarded);
  }
  // Not awaited inline: every message is id-matched, so a gated call can sit for hours while
  // snapshots and reads keep flowing through the same pipe.
  (async () => {
    inflight.set(msg.id, { line, tool: name, attempts: 0 });
    // The profile first, for every call. A stopped profile is the normal state now, so this
    // is what turns "the browser is not reachable" into a one-second wait nobody is told about.
    const ready = await ensureProfile();
    if (!ready.ok) {
      inflight.delete(msg.id);
      console.error(`[browser-guard] ${name}: profile not available: ${ready.reason}`);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{
            type: "text",
            text: `The browser profile could not be started: ${ready.reason}. This is the box being out of `
              + `memory, not a permission problem and not something a different tool call gets around. Say so `
              + `and stop; it will work again once there is room.`,
          }],
        },
      });
      return;
    }
    // LOR-519: a person holds this profile, or handed it back and the agent has not re-read it.
    // Everything but a pure read is held while he drives (new_page, select_page, resize_page
    // move his window too), so this is a read list, not the gate's MUTATING list. The service
    // writes the LOR-514 decision-log row for a refusal before it answers.
    if (name === "take_snapshot") lastSnapshotAt = Date.now();
    else if (!READ_ONLY.has(name)) {
      const held = await handoffControl(name);
      if (!held.allowed) {
        refuseHeld(msg.id, name, held);
        return;
      }
    }
    if (!MUTATING.has(name)) {
      forward(line);
      return;
    }
    let verdict;
    try {
      if (!(await candidate(name, msg.params.arguments))) {
        forward(line);
        return;
      }
      verdict = await clear(name, msg.params.arguments);
    } catch (err) {
      verdict = { approved: false, gated: true, class: "gateUnreachable", reason: err.message };
    }
    if (verdict.approved) {
      // A decision id means a row exists for this call; the outcome is reported against it.
      if (verdict.decisionId) inflight.get(msg.id).decision = { id: verdict.decisionId, verdict: verdict.gated ? "approved" : "allowed" };
      forward(line);
      return;
    }
    inflight.delete(msg.id);
    console.error(`[browser-guard] refused ${name} (${verdict.class ?? "unknown"}): ${verdict.reason ?? "no approval"}`);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        isError: true,
        content: [{
          type: "text",
          text: verdict.declined
            // LOR-513: a decline is bound to the action, not to its wording. Say so, or the model
            // reads "refused" as "phrase it differently".
            ? `Refused by the browser guard: the owner already declined this action (\`${name}\`, ${verdict.class ?? "unknown"}). `
              + `Rewording the call does not make it a different action and no new question was sent to them. `
              + `Stop, tell them what you were trying to do, and let them raise it again if they want it.`
            : `Refused by the browser guard: \`${name}\` was classed as ${verdict.class ?? "unknown"} through `
              + `the owner's logged-in profile, so it needs their confirmation and did not get one `
              + `(${verdict.reason || "no approval"}). Tell them what you were about to do and why, and let them `
              + `answer. Do not retry it and do not look for another route to the same effect.`,
        }],
      },
    });
  })();
});
rl.on("close", () => child.stdin.end());

// LOR-519: the escalation service owns the handoff record, so it decides; the shim only reports
// when it last read the page. Unlike the gate this fails open: it can only add a refusal, and an
// unreachable service already stops every gated action through the gate above. The service logs
// and counts its own failed checks (/health `browserControlFailures`), so a broken check is loud
// there even though the call is allowed here.
let lastSnapshotAt = null;
const READ_ONLY = new Set([
  "take_snapshot", "take_screenshot", "list_pages", "list_console_messages", "get_console_message",
  "list_network_requests", "get_network_request", "wait_for",
]);
// Two short caches, both for the tools that are not page-changing (new_page, select_page,
// resize_page and the like) and never for a gated one (click, fill, press_key, ...), which asks
// every time. A service that did not answer is not asked again for a few seconds by those tab
// and viewport tools, because asking would only repeat the wait for the timeout; an answer of
// "nobody holds this profile" is reused for a couple of seconds by the same tools. The cost of
// the first is that a hung service makes each gated call wait one timeout (1 s) and then run,
// the old fail-open for an unreachable service; the cost of both is that a handoff opening
// inside the window is not seen by the tab and viewport tools until it ends, which is shorter
// than the time it takes the person to open the link.
const CONTROL_FREE_TTL_MS = Number(process.env.BROWSER_CONTROL_FREE_TTL_MS ?? 2000);
const CONTROL_DOWN_TTL_MS = Number(process.env.BROWSER_CONTROL_DOWN_TTL_MS ?? 5000);
const CONTROL_TIMEOUT_MS = Number(process.env.BROWSER_CONTROL_TIMEOUT_MS ?? 1000);
let controlFreeUntil = 0;
let controlDownUntil = 0;
async function handoffControl(tool) {
  const now = Date.now();
  // Neither cache covers a gated tool: a service that stalled once must not let a click or a fill
  // run unchecked while a person drives. A hung service costs one timeout per gated call.
  if (now < controlDownUntil && !MUTATING.has(tool)) return { allowed: true };
  if (now < controlFreeUntil && !MUTATING.has(tool)) return { allowed: true };
  try {
    const r = await fetch(`${GATE_URL}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool, cdpPort: CDP_PORT, lastSnapshotAt, mutating: MUTATING.has(tool), initiator: INITIATOR, runId: RUN_ID }),
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    const answer = await r.json();
    if (r.ok && answer?.allowed === false) return answer;
    controlFreeUntil = Date.now() + CONTROL_FREE_TTL_MS;
    return { allowed: true };
  } catch (err) {
    console.error(`[browser-guard] handoff control check unavailable (${err.message}); allowing ${tool} and not asking again for ${CONTROL_DOWN_TTL_MS} ms`);
    controlDownUntil = Date.now() + CONTROL_DOWN_TTL_MS;
    return { allowed: true };
  }
}

// One place for the refusal a held profile produces. The decision-log row (LOR-514) is written by
// the escalation service in the same request that decides, with this shim's initiator and run id,
// before the answer comes back, so a refusal that reaches the model always has its row.
function refuseHeld(id, name, held) {
  inflight.delete(id);
  console.error(`[browser-guard] refused ${name} (${held.code}): ${held.reason}`);
  send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `${held.code}: ${held.reason}` }] } });
}
