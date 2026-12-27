#!/usr/bin/env node
// The half that was missing: the gate in the actual call path.
//
// `escalation/browser-gate.mjs` was a correct, tested gate that nothing called. The browser
// tools reach Vera as an MCP server, so a control that depends on the model choosing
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
// classes, in the file that also knows how to reach the owner's phone.
//
// The facts it sends are the tool name and its arguments, the element the call acts on (its label
// from the shim's own copy of the last snapshots, since a click carries an opaque uid) and the
// open pages, read live from Chrome's own CDP endpoint, for the audit row. A script is not sent to
// be asked about at all: on a money or message page none runs, and elsewhere one seen to act is refused (`script-reader.mjs`).
//
// Fails closed: an unreachable escalation service, a non-200, an unparseable answer or a
// timeout all refuse. A false refusal costs one tap; a missed one costs money.
//
// Usage, from `librechat.yaml`:
//   node /app/browser-guard/mcp-shim.mjs -- node /app/data/mcp/.../chrome-devtools-mcp.js --browserUrl http://127.0.0.1:9391

import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { onLines } from "./lines.mjs";
import { runReadMode } from "./read-mode.mjs";
import { createCallTimes } from "./call-times.mjs";
import { webPages } from "./page-capture.mjs";
import { closeTab, pageState } from "./page-state.mjs";
import { detectChallenge } from "./challenge-detect.mjs";
import { FRAME_TOOLS, draftProbeFn, frameLine, frameProbeFn, probeText, probeHoldsPassword, probeSite, discardSavedShot, selectedPageId, createFrameStore } from "./frames.mjs";
import { screenshotArgs, fitScreenshotForModel } from "./model-screenshot.mjs";
import { PAGE_MUTATING_TOOLS, SECRET_TOOL } from "./gated-tools.mjs";
import { HANDOFF_IDENTITY_META, HANDOFF_TOOL_NAMES, handoffTools, createHandoffClient, childEnv } from "./handoff-tools.mjs";
import { WORKSPACE_TOOL_NAMES, WORKSPACE_ENV, IDENTITY_META, workspaceTools, createWorkspaceClient } from "./workspace-tools.mjs";
import { judgeCall, parseSnapshot, splitSnapshot, hasSnapshotLines, createLabelCache, targetFor, uidsOf, enterOf, isCodeHost, isMessagePage, isMoneyPage, isSubmitCall } from "./gate-rules.mjs";
import { readScript, SCRIPT_REFUSAL_HINT } from "./script-reader.mjs";
import { createKeptTrees, reading, requestOf, LONG_READING, READING_HELP, READING_PROPERTIES } from "./long-reading.mjs";
import { randomBytes } from "node:crypto";
import {
  secretTools, registerFn, probeFn, fillFn, stateFn, parseEvalResult, parsePagesAgainst, runsScript, isPageTarget, workersFn, pageIdOf, originOfUrl, collectStrings, clearFn, sweepFn, refusalText, createSecretGuard,
} from "./secret-tools.mjs";

const sep = process.argv.indexOf("--");
const childArgv = sep >= 0 ? process.argv.slice(sep + 1) : [];
if (childArgv.length === 0) {
  console.error("usage: mcp-shim.mjs -- <server command> [args...]");
  process.exit(2);
}

// The typed-password tools ship DARK. Everything below that belongs to the typed-password tools (request_secret and fill_secret, the egress
// filter, the taint and tab bookkeeping, the first-call sweep, the listing of pages, the argument check) is behind this
// switch, and with it off the shim is the one that was here before: its tools/list, its answer to every call, its retry and its
// timing are unchanged, and the two tool names are simply unknown tools the browser server answers. It is switched on per mount:
// `BROWSER_SECRET=1` in the process environment, or the flag `--secret-tools` before the `--`, which is the form a tenant can
// write (a tenant's `env:` takes credential names, never values). The refusal to drive the browser to the service's own ports
// stays on in both modes: it is cheap and closes a general pattern, not a feature.
const SHIM_FLAGS = process.argv.slice(2, sep >= 0 ? sep : undefined);
// A mode that can only read, for the rounds that run with nobody watching (`--read-only`, `read-mode.mjs`). It is a server of its
// own: nothing below this line runs, and nothing the client sends reaches the browser server as it came. Decided here, by this
// process's own arguments, so a shim started without the flag can never become read-only, nor the reverse.
if (SHIM_FLAGS.includes("--read-only")) await runReadMode({ flags: SHIM_FLAGS, childArgv });
const SECRET_ON = process.env.BROWSER_SECRET === "1" || SHIM_FLAGS.includes("--secret-tools");
// A picture of each page the agent changed, for the card in the chat. Off by default, like the secret tools, and
// switched on per mount by `--page-frames` before the `--` (a tenant's `env:` takes names, never values) or
// `BROWSER_PAGE_FRAMES=1`. With it off nothing below that mentions a frame runs: no call to the browser server on the
// shim's own behalf, no file, no extra line in any result (`mcp-shim-dark.test.mjs` compares the bytes).
const FRAMES_ON = process.env.BROWSER_PAGE_FRAMES === "1" || SHIM_FLAGS.includes("--page-frames");
// `request_handoff` and `end_handoff` for this mount's own profile, switched on by `--handoff-tools` before the `--` and by nothing else:
// the profile and the person come from the environment the head's renderer gave this process (`handoff-tools.mjs`), never from an argument of a call.
// With it off the shim lists and answers exactly what it did before; the two names are then unknown tools of the browser server.
const HANDOFF_ON = SHIM_FLAGS.includes("--handoff-tools");
// `save_url_to_workspace` and `save_page_pdf_to_workspace`: files from this profile into the calling voice's workspace folder, switched on by `--workspace-tools` before the `--` (the renderer adds it to a browser
// mount whose voice mounts the workspace, `src/render/render-librechat.mjs`). The identity they act as is the head's, in the call's `_meta`; see `workspace-tools.mjs`. With it off the shim is unchanged.
const WORKSPACE_ON = SHIM_FLAGS.includes("--workspace-tools");
// Either feature also brings a tab to the front for the model's own screenshot (below).
const INTERNAL_ON = SECRET_ON || FRAMES_ON;
// The tabs a turn opens are closed when it ends, switched on by `--turn-tabs` before the `--` (the renderer adds it to every
// browser mount): the shim tells the broker which tabs a conversation's calls opened and offers `keep_page` for the one a
// voice goes on with. The conversation is the head's, in the call's `_meta`; a call with none is nobody's turn.
const TABS_ON = SHIM_FLAGS.includes("--turn-tabs");
const CONVERSATION_META = "librechat/conversationId";

// The profile this shim guards, read from the child's own `--browserUrl`, so the two can never
// disagree about which Chrome is being driven.
const urlFlag = childArgv.indexOf("--browserUrl");
const CDP_URL = (urlFlag >= 0 ? childArgv[urlFlag + 1] : process.env.BROWSER_CDP_URL) || "http://127.0.0.1:9391";
const GATE_URL = process.env.BROWSER_GATE_URL || "http://127.0.0.1:8321/browser-gate";
// Who started the run this shim serves, for the gate's decision log. It is the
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
// The profile behind that CDP url is normally STOPPED, and this is what makes sure it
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

// Anything that can change the page, the account behind it, or a file on disk (`gated-tools.mjs`, one list
// for the shim, the head's hook and the service). `fill_secret` is a page-changing call like the
// rest, so a held profile refuses it and it is cleared and logged by the gate; only when the tools exist.
const MUTATING = new Set([...PAGE_MUTATING_TOOLS, ...(SECRET_ON ? [SECRET_TOOL] : [])]);

// A container browser's front wants the mount's bearer for the open pages too; a devbox's Chrome is behind a door that admits this process by what it is and wants none.
const cdpReadHeaders = () => (process.env.BROWSER_TOKEN ? { authorization: `Bearer ${process.env.BROWSER_TOKEN}` } : {});

async function fetchTargets(timeoutMs) {
  const r = await fetch(`${CDP_URL}/json/list`, { headers: cdpReadHeaders(), signal: AbortSignal.timeout(timeoutMs) });
  const list = await r.json();
  // Pages, and the two kinds of worker that outlive a tab (staleOnOrigin counts those on a site).
  return list.filter((t) => ["page", "service_worker", "shared_worker"].includes(t.type) && typeof t.id === "string" && typeof t.url === "string").map((t) => ({ id: t.id, type: t.type, url: t.url, title: t.title }));
}

async function openPages() {
  try {
    const r = await fetch(`${CDP_URL}/json/list`, { headers: cdpReadHeaders(), signal: AbortSignal.timeout(3000) });
    const list = await r.json();
    return list.filter((t) => t.type === "page").map((t) => ({ url: t.url, title: t.title }));
  } catch {
    // Chrome unreachable means the call is about to fail on its own; do not invent a refusal.
    return [];
  }
}

// The pages the browser itself lists on its debugging port: what exists and at which address, in a form no
// page and no tool argument can format. The typed-password tools trust this, not the MCP's text, for which tabs there are.
// A port that did not answer is not asked again for a few seconds by callers that can do without it. A read that decides
// something (`force`: the tabs before and after a `new_page`, the check of a request or a fill) waits longer: Chrome
// starved of CPU, or kept busy by a tab that rewrites its address, can leave `/json/list` unanswered for seconds, and for
// the `new_page` pair a missed read is not a refusal that passes but a lost fact (the tab the call opened is vouched for
// only by the difference of those two reads, never later).
const CDP_TIMEOUT_MS = Number(process.env.BROWSER_INTERNAL_CDP_TIMEOUT_MS ?? 1000);
const CDP_DECIDING_TIMEOUT_MS = Number(process.env.BROWSER_INTERNAL_CDP_DECIDING_TIMEOUT_MS ?? 10_000);
let cdpDownUntil = 0;
async function cdpTargets({ force = false } = {}) {
  if (!force && Date.now() < cdpDownUntil) return null;
  try {
    return await fetchTargets(force ? CDP_DECIDING_TIMEOUT_MS : CDP_TIMEOUT_MS);
  } catch {
    cdpDownUntil = Date.now() + 15_000;
    return null;
  }
}

// The pre-filter, fetched from the same service that owns the patterns. Without it every
// mutating call would have to round-trip, so a restarting escalation service would stop the
// browser entirely instead of only stopping the actions that need an answer.
//
// It runs the very function the service classifies with (`gate-rules.mjs`'s `judgeCall`) on the
// patterns the service serves, so a candidate is exactly a call the service would hold. What a click acts on
// is read from the shim's own copy of the last snapshots (`labels`), and what the service reads on its side is
// the copy `noteSnapshot` posts to it. The service's money-surface patterns (`risky`) come with them: they say
// where a commit button asks and where no script runs.
//
// Unavailable policy means every mutating call is a candidate, which fails closed rather than
// open. Loaded lazily and cached, so the shim starts even if the service is not up yet.
let policy = null;
const labels = createLabelCache();
const folded = (text) => String(text ?? "").replace(/[\u2018\u2019\u02bc]/g, "'");
// `listed` is a listing of the debugging port the caller already holds, so one action reads it once.
async function facts(tool, args, listed) {
  return {
    pages: listed ? listed.filter(isPageTarget).map(({ url, title }) => ({ url, title })) : await openPages(),
    tool,
    args: JSON.stringify(args ?? {}).slice(0, 2000),
    target: targetFor(args, labels, tool),
  };
}
async function loadPolicy() {
  if (policy) return policy;
  try {
    const r = await fetch(`${GATE_URL.replace(/\/browser-gate$/, "")}/browser-gate/policy`, { signal: AbortSignal.timeout(3000) });
    const p = await r.json();
    policy = {
      classes: Object.entries(p.classes ?? {}).map(([name, s]) => [name, new RegExp(s, "i")]),
      money: (p.risky ?? []).map((s) => new RegExp(s, "i")),
    };
  } catch {
    // Asked again by the next call.
  }
  return policy;
}
async function candidate(tool, args, listed) {
  // A script is never asked about: whether it may run is decided here (`scriptRefusal`).
  if (tool === "evaluate_script") return false;
  if (!(await loadPolicy())) return true;
  const f = await facts(tool, args, listed);
  return judgeCall({ ...f, args: folded(f.args) }, policy).length > 0;
}

// The page a call acts on, as the browser itself lists it: its page id, address and title, or null when that cannot be told.
async function targetPage(pageId) {
  const pages = await browserPages({ force: true });
  const id = pages ? pageIdOf(pages, pageId) : undefined;
  if (id === undefined) return null;
  const url = pages.get(id).url;
  return { id, url, title: lastTargets.find((t) => isPageTarget(t) && t.url === url)?.title ?? "" };
}

// `evaluate_script`, an `initScript` and a `javascript:` address run text the model wrote. On a page that moves money
// or where a message is being written none runs: the page is read with a snapshot or a screenshot and acted on through
// its controls, which are judged. Elsewhere a script seen to act is refused (`script-reader.mjs`). The page is the one
// the script targets, asked of the browser at call time. Answers the words of the refusal, or null.
const SCRIPTS_OFF = "scripts are off on a page that moves money or where a message is being written";
const SCRIPTS_OFF_HINT = "Read it with take_snapshot or take_screenshot, and act on it with click, fill, press_key and upload_file.";
const address = (args) => String(args?.url ?? "").replace(/[\t\n\r]/g, "");
const isScriptAddress = (args) => /^[\u0000-\u0020]*javascript:/i.test(address(args));
const runsModelScript = (name, args) => name === "evaluate_script"
  || ((name === "navigate_page" || name === "new_page") && (typeof args?.initScript === "string" || isScriptAddress(args)));
async function scriptRefusal(name, args) {
  const refused = (why, hint = SCRIPT_REFUSAL_HINT) => `Not run: \`${name}\` was refused because ${why}. ${hint}`;
  if (name !== "evaluate_script" && isScriptAddress(args)) return refused("a javascript: address runs a script nobody reads");
  if (args?.dialogAction !== undefined && args.dialogAction !== "dismiss") return refused("it would answer a dialog, which handle_dialog does");
  const rules = await loadPolicy();
  // A navigation's script runs on the page being opened, any other on the tab it names.
  const opening = name !== "evaluate_script" && typeof args?.url === "string";
  const page = opening ? { url: args.url, title: "" } : await targetPage(Number.isInteger(args?.pageId) ? args.pageId : undefined);
  let off = !rules || !page || isMessagePage(page.url) || isMoneyPage(page.url, folded(page.title), rules.money);
  if (!off && !opening) {
    // What the page itself shows, for the pages no list names. A page that cannot say has no script read. A code host
    // shows other people's account numbers in files and cards, and is no bank.
    const shows = await inPage(draftProbeFn, undefined, pageRouting ? page.id : undefined, PROBE_TIMEOUT_MS).catch(() => true);
    off = shows !== false && !(shows === "money" && isCodeHost(page.url));
  }
  if (off) return refused(SCRIPTS_OFF, SCRIPTS_OFF_HINT);
  const read = readScript(name === "evaluate_script" ? args?.function : args?.initScript);
  return read.ok ? null : refused(read.why);
}

async function clear(tool, args, listed) {
  const f = await facts(tool, args, listed);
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

// The labels of every tree the browser server hands the model, kept here for the pre-filter and posted to the service,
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
// The model is given each tree without what it says twice (`short-reading.mjs`), after everything that reads the whole one has
// read it. A `verbose` snapshot it asked for itself is the server's own: the one call that gives every address whole.
// Answers the texts as they were, which the password guard looks at too, or nothing where none changed. A page too long to hand
// over is given as its outline and its parts, and `within`, `find` and `full` of a `take_snapshot` are answered here
// (`long-reading.mjs`).
function shortenResult(pending, msg) {
  const request = pending.request ?? {};
  if (!SNAPSHOT_TOOLS.has(pending.tool) || (pending.tool === "take_snapshot" && pending.args?.verbose === true && !request.within && !request.find)) return undefined;
  const whole = [];
  for (const part of Array.isArray(msg.result?.content) ? msg.result.content : []) {
    if (part?.type !== "text" || typeof part.text !== "string" || !hasSnapshotLines(part.text)) continue;
    const short = reading(part.text, request, { limit: READING_LIMIT });
    if (short === part.text) continue;
    whole.push(part.text);
    part.text = short;
  }
  return whole.length ? whole : undefined;
}

// The characters from which a page is handed over in parts.
const READING_LIMIT = Number(process.env.BROWSER_READING_LIMIT ?? LONG_READING);
// The newest tree of each tab, so that `within` and `find` are answered from what the model was read, with no new look: in this
// process's memory alone, for the conversation that read it. It is answered from only while nothing says the page has moved on;
// otherwise the call is a new `take_snapshot`, asked and checked like any other, and cut down the same way.
const kept = createKeptTrees();
setInterval(() => kept.get(), 60_000).unref();
const FRESH_MS = Number(process.env.BROWSER_KEPT_FRESH_MS ?? 60_000);
// Moved on by every call that could change a page, whichever page it names.
let pageEpoch = 0;
const HEADING = "## Latest page snapshot";
const treeUrl = (tree) => /(?:^|\n)uid=\d+_\d+ RootWebArea [^\n]* url="([^"\n]*)"/.exec(tree)?.[1];

function keepTree(pending, text) {
  const pageId = pending.args?.pageId;
  if (!Number.isInteger(pageId)) return;
  const at = text.indexOf(HEADING);
  const tree = at >= 0 ? text.slice(at) : text;
  kept.keep(pageId, { text: tree, url: treeUrl(tree), conversation: pending.chat, epoch: pending.epoch, asked: pending.arrived });
}

// Whether the profile is nobody's and has not been since `asked`: a person who took the screen may have changed any page.
async function untouchedSince(asked) {
  try {
    const r = await fetch(`${GATE_URL}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "browser_kept", cdpPort: CDP_PORT, lastSnapshotAt: asked, mutating: true, initiator: INITIATOR, runId: RUN_ID }),
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    const answer = await r.json();
    return r.ok && answer?.allowed === true && answer?.verified !== false;
  } catch {
    return false;
  }
}

/** `{ entry }` where the tree held for the tab may be answered from as the page is now, `{ stale }` where one was held and may not. */
async function keptFor(pageId, chat) {
  const entry = Number.isInteger(pageId) ? kept.get(pageId) : undefined;
  if (!entry || entry.conversation !== chat) return {};
  const stale = () => {
    kept.drop(pageId);
    return { stale: true };
  };
  if (entry.epoch !== pageEpoch || Date.now() - entry.at > FRESH_MS || framePasswordOpen()) return stale();
  if (!(await untouchedSince(entry.asked))) {
    kept.clear();
    return { stale: true };
  }
  // A page that sends itself elsewhere is not the one that was read.
  const url = (await browserPages({ force: true }))?.get(pageId)?.url;
  return url !== undefined && url === entry.url && entry.epoch === pageEpoch ? { entry } : stale();
}
// Whether the browser server has handed out uids in this shim's life.
let sawTree = false;
async function noteSnapshot(text, pageId) {
  sawTree = true;
  if (text.length > SNAPSHOT_TEXT_MAX) return;
  const snap = parseSnapshot(text);
  if (snap.page && Number.isInteger(pageId)) snap.page.pageId = pageId;
  labels.add(snap);
  await postSnapshot(snap);
}

// Nothing is asked for lack of information. A call on an element the shim holds no label for, and every key that could
// press or send, is looked at first: a fresh snapshot, taken by code (a uid names the same element across snapshots), and
// then judged like any other. An element that is still not there cannot be judged and is not acted on. An open dialog
// blocks a snapshot, so for an accept the tab's address is what is read.
const LOOKS = new Set(["click", "drag", "upload_file", "fill", "fill_form", "press_key", "type_text", "handle_dialog"]);
const ACTS_ON_ELEMENT = new Set(["click", "drag", "upload_file"]);
async function lookFirst(name, args) {
  if (!LOOKS.has(name)) return null;
  const pageId = Number.isInteger(args?.pageId) ? args.pageId : undefined;
  if (name === "handle_dialog") {
    if (args?.action !== "dismiss") await notePage(pageId);
    return null;
  }
  const unknown = () => sawTree && uidsOf(args).some((uid) => !labels.get(uid));
  if (!unknown() && !isSubmitCall(name, args) && !enterOf(name, args)) return null;
  try {
    const msg = await callChild("take_snapshot", pageId === undefined ? {} : { pageId }, 10_000);
    const text = resultText(msg);
    if (msg.result?.isError !== true && hasSnapshotLines(text)) await noteSnapshot(text, pageId);
  } catch {
    // Judged on what is held.
  }
  return ACTS_ON_ELEMENT.has(name) && unknown() ? "Not run: that element is not on the page now. Call take_snapshot and use the uid it shows." : null;
}
// The tab's address and title alone, held and posted like a snapshot with nothing in it.
async function notePage(pageId) {
  const page = await targetPage(pageId);
  if (!page) return;
  const snap = { page: { title: page.title, url: page.url, ...(pageId !== undefined ? { pageId } : {}) }, contexts: [""], scopes: [[-1, "root"]], entries: [], ambiguous: [] };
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

// How long each phase of a call took (`call-times.mjs`), sent to the service once its answer is written: nothing waits
// for it, and a service that cannot take it costs the figure and nothing else.
const times = createCallTimes(async (record) => {
  try {
    await fetch(`${GATE_URL}/times`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    console.error(`[browser-guard] could not report the time of ${record.tool}: ${err.message}`);
  }
});

// How a call the gate let through ended. Best effort by nature: the action has already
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

// A password the person types outside the chat. `request_secret` and `fill_secret` are
// not chrome-devtools-mcp's tools: the shim adds them to `tools/list` and answers them itself,
// using the browser server only for the in-page checks and the one in-page fill
// (`secret-tools.mjs` has the page code, the guard and why it is not per page). The value reaches
// this process in one response from the escalation service, goes into one in-page function and is
// then KEPT here, in memory, for the egress filter: every string that goes back to the model is
// looked at for it until the page is closed or `BROWSER_SECRET_HOLD_MS` passes. It is never logged,
// never in a tool result the model reads, and an error from the browser server is withheld rather
// than relayed, because that text can echo the function that carried it.
//
// The shim is the only holder of the CLAIM KEY of a request: it makes one per `request_secret`,
// sends it with the request (the service keeps only its hash) and presents it on `status` and
// `claim`. The model, which can reach the service's port with a fetch from a page it drives, never
// sees it, so a request id alone releases nothing. (It does not protect against another process of
// the same uid that can read this one's memory: docs/develop/servers/browser.md.)
const HOLD_MS = Number(process.env.BROWSER_SECRET_HOLD_MS ?? 60 * 60 * 1000);
const SECRET_WAIT_MS = Number(process.env.BROWSER_SECRET_WAIT_MS ?? 45_000);
const secretGuard = createSecretGuard({
  holdMs: HOLD_MS,
});
const UUID = /^[0-9a-f-]{36}$/;
const INTERNAL_PREFIX = "vera-secret-";
// How long the shim waits for its own page listing; a browser server stuck on a hung tab must not hold a call for long.
const LIST_TIMEOUT_MS = Number(process.env.BROWSER_INTERNAL_LIST_TIMEOUT_MS ?? 5000);
// The service's own ports. A page the model drives that could be made to load them would be the
// service's origin; the service refuses a request that states an origin or the wrong Host, and the
// claim key holds regardless, so this only closes the front door the model would try first.
const SERVICE_PORTS = new Set([Number(new URL(GATE_URL).port)].filter((p) => Number.isInteger(p) && p > 0));
const secretRequests = new Map(); // requestId -> { claimKey, pid, pageId, origin, nonce, busy }
const requesting = new Set(); // nonces of the requests being made right now
// The nonces of this shim's own requests (being made, open) and holds: the records of its own that a sweep must leave in a page.
const ownNonces = () => [...requesting, ...[...secretRequests.values()].map((r) => r.nonce), ...secretGuard.allHolds().map((h) => h.nonce)];

// A reading that cannot be had is given up (`giveUp`), so the answer to a call given up is written once and nothing about it
// later reaches the client.
const givenUp = new Map(); // id -> { tool, pageId }
const answerText = (id, text, isError) => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text }] } })}\n`);
  times.done(id, isError);
};
// The shim's own words are written directly: they never carry the value, and a typed word that also
// appears in them (a short common one) must not withhold them.
const toolText = (id, text, isError = false) => {
  if (!givenUp.has(id)) answerText(id, text, isError);
};
// A refusal of the guard's own, told apart from a failure in the record of times.
const refuseText = (id, text) => {
  times.refused(id);
  toolText(id, text, true);
};

// The key the service demands on `/secret/*` and `/challenge`, from the env the head hands the shim
// (`BROWSER_GATE_KEY`, `render-librechat.mjs`). The head's container mounts only this directory, so nothing from
// nothing of `src/` can be imported here; the header name is the one `src/secrets/browser-gate-key.mjs` exports
// (`browser-guard-standalone.test.mjs` runs the shim from a copy of this directory alone). Read per call; absent
// means the service refuses.
const gateKeyHeaders = () => (process.env.BROWSER_GATE_KEY ? { "x-browser-gate-key": process.env.BROWSER_GATE_KEY } : {});

async function secretCall(path, body, timeoutMs = 10_000) {
  const r = await fetch(`${GATE_URL}/secret/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...gateKeyHeaders() },
    body: JSON.stringify({ ...body, cdpPort: CDP_PORT, initiator: INITIATOR, runId: RUN_ID }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`escalation service answered ${r.status}`);
  return r.json();
}

// One call to the browser server on the shim's own behalf, answered to the shim. Never retried
// and never relayed: see the note above.
const internal = new Map();
let internalSeq = 0;
// The client's call the shim is working on, so that its own calls to the browser server are timed as that call's.
const asking = new AsyncLocalStorage();
// The calls the browser server holds, in the order it got them: it runs one at a time, so the first is the one it is on.
const atChild = new Map(); // id -> { tool, args, since, cancelled }
function sentToChild(id, tool, args) {
  atChild.set(id, { tool, args, since: atChild.size === 0 ? Date.now() : undefined });
}
function answeredByChild(id) {
  if (!atChild.delete(id)) return;
  const next = atChild.values().next().value;
  if (next) next.since ??= Date.now();
}
function callChild(name, args, timeoutMs = 20_000, onLate = undefined) {
  const id = `${INTERNAL_PREFIX}${++internalSeq}`;
  const owner = asking.getStore();
  const sent = times.now();
  sentToChild(id, name, args);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      internal.delete(id);
      // An answer that comes after the shim gave up is still looked at by whoever asked (the frame step removes the
      // temporary file of a screenshot too large to return), and is dropped a minute later if it never comes.
      if (onLate) {
        const late = setTimeout(() => internal.delete(id), 60_000);
        late.unref();
        internal.set(id, (msg) => {
          clearTimeout(late);
          times.browserAnswered();
          onLate(msg);
        });
      }
      reject(new Error("the browser did not answer"));
    }, timeoutMs);
    internal.set(id, (msg) => {
      clearTimeout(timer);
      times.browserAnswered(owner, sent);
      resolve(msg);
    });
    forward(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  });
}
// chrome-devtools-mcp 1.9 and later require a `pageId` on page-scoped tools unless started with
// `--no-page-id-routing`. The shim learns whether from the schema it lists, and then carries the
// page a request was made on, so its own in-page calls land on the page that holds the field.
let pageRouting = false;
const inPage = async (fn, args, pageId, timeoutMs) =>
  parseEvalResult((await callChild("evaluate_script", { function: fn, ...(args ? { args } : {}), ...(pageId !== undefined ? { pageId } : {}), waitForStableDom: false }, timeoutMs)).result);

const resultText = (msg) => (Array.isArray(msg?.result?.content) ? msg.result.content : []).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");

// The pages as the browser reports them (`list_pages`), believed only as far as the debugging port confirms
// them (`parsePagesAgainst`): the MCP's text carries strings the model and the page can write (a page title, the
// `isolatedContext` name), so a listing that does not match the port line for line is "unreadable", and the guard
// keeps what it had. Never throws. A call that wants the answer (a request, a fill, the first sweep) passes
// `force`; the others do not wait on a browser server that has just failed to answer.
let pagesWhy = "";
let listDownUntil = 0;
// The debugging port's listing the last confirmed page list was checked against.
let lastTargets = [];
async function browserPages({ force = false, timeoutMs = LIST_TIMEOUT_MS } = {}) {
  if (!force && Date.now() < listDownUntil) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 80));
    const targets = await cdpTargets({ force });
    if (!targets) {
      pagesWhy = "the debugging port did not answer";
      return null;
    }
    let msg;
    try {
      msg = await callChild("list_pages", {}, timeoutMs);
    } catch {
      pagesWhy = "the browser server did not answer";
      listDownUntil = Date.now() + 15_000;
      return null;
    }
    if (msg?.result?.isError === true) {
      pagesWhy = "the browser server could not list its pages";
      return null;
    }
    const r = parsePagesAgainst(resultText(msg), targets.filter(isPageTarget).map((t) => t.url));
    if (r.ok) {
      lastTargets = targets;
      listDownUntil = 0;
      secretGuard.seeListing(r.pages);
      return r.pages;
    }
    pagesWhy = r.why; // a page may have navigated or opened one between the two reads: again
  }
  console.error(`[browser-guard] the page list was not confirmed: ${pagesWhy}`);
  return null;
}

// A shim that died while a value was held (a crash of the browser server, a reconnect, a deploy)
// leaves the value in the page and, in the page, the record that points at it. The first call of a
// new shim looks for those on every web page, all of them at once and each for a couple of seconds at
// most, and clears what they point at before the model can read it or toggle it into view, then deletes
// them. It is attempted ONCE per shim whatever the outcome, so a browser server that cannot list its pages
// costs the first call a bounded wait and no other call anything. When the listing failed, script
// (the one way to read a field) is refused until a sweep succeeds, retried at most once a minute, and only
// by a call that runs script.
const SWEEP_TAB_MS = Number(process.env.BROWSER_INTERNAL_SWEEP_TAB_MS ?? 2500);
const SWEEP_RETRY_MS = Number(process.env.BROWSER_INTERNAL_SWEEP_RETRY_MS ?? 60_000);
let sweeping = null;
let sweepOk = false;
let sweepRetryAt = 0;
function sweepOrphans() {
  sweeping ??= (async () => {
    const pages = await browserPages({ force: true, timeoutMs: SWEEP_TAB_MS });
    if (!pages) {
      sweepRetryAt = Date.now() + SWEEP_RETRY_MS;
      console.error("[browser-guard] the open pages could not be listed, so no earlier session's typed password was looked for");
      return;
    }
    sweepOk = true;
    const web = [...pages].filter(([, page]) => /^https?:/i.test(page.url)).map(([pid]) => pid);
    // Without page ids a call lands on the selected tab whatever it names: one call, not one per tab.
    const targets = pageRouting ? web : web.length > 0 ? [undefined] : [];
    // The browser server runs its calls one at a time (about 115 ms each measured), so one deadline for the batch, which grows
    // with the tabs, not one per call that the last tabs of a long list could never meet.
    const bound = SWEEP_TAB_MS + targets.length * 250;
    let skipped = 0;
    await Promise.all(targets.map(async (pid) => {
      try {
        const swept = await inPage(sweepFn(ownNonces()), undefined, pid, bound);
        if (swept?.found) console.error(`[browser-guard] cleared ${swept.cleared} field(s) an earlier session left a typed password in (page ${pid ?? "selected"})`);
      } catch {
        skipped += 1; // a page that does not answer is skipped
      }
    }));
    if (skipped > 0) console.error(`[browser-guard] the sweep for an earlier session's typed password skipped ${skipped} of ${targets.length} tab(s) that did not answer in ${bound} ms`);
  })().catch(() => {
    sweepRetryAt = Date.now() + SWEEP_RETRY_MS;
  });
  return sweeping;
}

// While a value is held the guard has to know a page that was closed by the model, the page itself
// or the person; throttled, since each check is a call to the browser server.
let lastSync = 0;
async function syncPages() {
  if (Date.now() - lastSync < 1500) return;
  lastSync = Date.now();
  await browserPages().catch(() => null);
}

async function secretRequest(id, args) {
  const provisional = `provisional-${randomBytes(16).toString("hex")}`;
  const nonce = randomBytes(16).toString("hex");
  requesting.add(nonce); // from this tick: a sweep that runs while the request is made leaves its record alone
  try {
    return await secretRequestOpen(id, args, provisional, nonce);
  } finally {
    requesting.delete(nonce);
    secretGuard.unpend(provisional); // whatever way out, including a throw: the marker never outlives the call
  }
}

async function secretRequestOpen(id, args, provisional, nonce) {
  const uid = typeof args?.uid === "string" ? args.uid.trim() : "";
  const label = typeof args?.label === "string" ? args.label.trim() : "";
  if (!uid || !label) return toolText(id, "request_secret needs a uid (the password input, from take_snapshot) and a label.", true);
  const pageId = Number.isInteger(args?.pageId) ? args.pageId : undefined;
  if (pageRouting && pageId === undefined) return toolText(id, "request_secret needs the pageId of the page that holds the field (from list_pages), as the other page tools do.", true);

  // The request is open from this tick, before anything is awaited: a script forwarded after it is
  // refused at the moment it is forwarded, one forwarded before it has already tainted the session,
  // and both are seen by the checks below. (Checking first and opening later left a window as long
  // as an await, and for a call waiting on the person's approval, as long as that.)
  // (`nonce`, made by the caller, names the record this request leaves in the page.)
  secretGuard.pend(provisional);
  const fail = (text) => {
    secretGuard.unpend(provisional);
    return toolText(id, text, true);
  };
  const refuse = (why) => {
    times.refused(id);
    return fail(`Not asked: ${why}. Do not ask for the password in the chat.`);
  };
  if (secretGuard.isTainted()) return refuse(secretGuard.taintedText);
  if (secretGuard.traceActive()) return refuse(secretGuard.traceText);

  // The page and its origin come from the browser; the page is only asked to agree.
  const pages = await browserPages({ force: true });
  if (!pages) return refuse(`the browser's list of pages could not be confirmed against its debugging port (${pagesWhy})`);
  const pid = pageIdOf(pages, pageId);
  if (pid === undefined) return refuse("the browser's own list of pages does not show which page that is");
  const origin = originOfUrl(pages.get(pid).url);
  if (!origin) return refuse("the browser's own list of pages did not give a web address for that page, so its origin cannot be confirmed");
  // Script that outlives its tabs: a service worker an earlier session registered on this site sees the login's own request.
  // (An idle one has no debugging-port target, so the page is asked; a running one is in the port's list as well.)
  let workers = null;
  try {
    workers = await inPage(workersFn, undefined, pageId);
  } catch {
    workers = null;
  }
  if (!workers) return fail("The page could not be checked for service workers, so nothing was asked. Take a fresh snapshot and try again.");
  if (workers.ok !== true) return fail(`Not asked: ${refusalText("SERVICE_WORKER")}.`);
  const targets = await cdpTargets({ force: true });
  if (!targets) return refuse("the browser's debugging port did not answer, so the other tabs of the site cannot be checked");
  const stale = secretGuard.staleOnOrigin(targets, origin);
  if (stale.length > 0) return refuse(secretGuard.staleText(stale));

  let field;
  try {
    field = await inPage(registerFn(nonce), [uid], pageId);
  } catch {
    field = null;
  }
  if (!field) return fail("The element behind that uid could not be read. Take a fresh snapshot and use the uid of the password input it shows.");
  if (!field.ok) return fail(`Not asked: ${refusalText(field.code)}.`);
  if (field.origin !== origin) return fail("Not asked: the page's own idea of its origin does not agree with the address the browser reports for it, so it was not trusted.");
  // The last look before the person is asked: nothing that taints or records can have got in since the first one.
  if (secretGuard.isTainted()) return refuse(secretGuard.taintedText);
  if (secretGuard.traceActive()) return refuse(secretGuard.traceText);
  const claimKey = randomBytes(24).toString("base64url");
  let answer;
  try {
    answer = await secretCall("request", { nonce, origin, fieldType: field.type, title: field.title, label, reason: args.reason, uid, claimKey });
  } catch (err) {
    console.error(`[browser-guard] request_secret: ${err.message}`);
    return fail("Not asked: the escalation service did not answer, so the person cannot be notified. Tell him you could not ask and stop; do not ask for the password in the chat.");
  }
  if (!answer?.ok) return fail(`Not asked: ${answer?.reason ?? "refused"}. Do not ask for the password in the chat.`);
  secretGuard.unpend(provisional);
  secretGuard.pend(answer.requestId);
  secretRequests.set(answer.requestId, { claimKey, pid, pageId, origin, nonce, busy: false });
  if (secretRequests.size > 50) {
    const oldest = [...secretRequests].find(([, r]) => !r.busy)?.[0];
    if (oldest !== undefined) {
      secretRequests.delete(oldest);
      secretGuard.unpend(oldest);
    }
  }
  console.error(`[browser-guard] request_secret: asked the person for ${origin} (${answer.profile ?? "unknown"} profile)`);
  return toolText(
    id,
    `Asked the person to type the password for "${label}" on ${origin} (${answer.profile} profile). Request id: ${answer.requestId}. `
      + `He types it in a private form on his phone and you will never see it. Next, call fill_secret with this requestId; it waits for him. `
      + `Do not ask for the password in the conversation.`,
  );
}

async function secretFill(id, args) {
  const requestId = typeof args?.requestId === "string" ? args.requestId.trim() : "";
  if (!UUID.test(requestId)) return toolText(id, "fill_secret needs the requestId request_secret returned.", true);
  const rec = secretRequests.get(requestId);
  if (!rec) return toolText(id, "No such password request is open in this browser session (the browser guard restarted, or it already finished). Ask again with request_secret if it is still needed.", true);
  // One fill at a time per request: a second call must not settle the request (or let go of its script ban)
  // while the first is still typing the value into the page.
  if (rec.busy) return toolText(id, "A fill_secret for this request is already running. Wait for its answer instead of calling again.", true);
  rec.busy = true;
  try {
    return await secretFillRun(id, requestId, rec);
  } finally {
    rec.busy = false;
  }
}

async function secretFillRun(id, requestId, rec) {
  const done = () => {
    secretGuard.unpend(requestId);
    secretRequests.delete(requestId);
  };
  let st;
  try {
    st = await secretCall("status", { requestId, claimKey: rec.claimKey, waitMs: SECRET_WAIT_MS }, SECRET_WAIT_MS + 10_000);
  } catch (err) {
    console.error(`[browser-guard] fill_secret: ${err.message}`);
    return toolText(id, "The escalation service did not answer, so the request cannot be checked. Tell the person and stop; do not ask for the password in the chat.", true);
  }
  if (!st?.ok) {
    done();
    return toolText(id, `${st?.reason ?? "unknown request"}. Ask again with request_secret if it is still needed.`, true);
  }
  if (st.status === "pending") {
    return toolText(id, "The person has not typed it yet (the request is open in the app for them). Call fill_secret again with the same requestId; do not ask them in the chat.");
  }
  if (st.status !== "submitted") {
    done();
    return toolText(id, `This request is ${st.status}: nothing will be filled. Ask again with request_secret if it is still needed.`, true);
  }
  // A recording that started before the ask would capture the fill function, which carries the value.
  if (secretGuard.traceActive()) return toolText(id, `Nothing was filled: ${secretGuard.traceText}. Call fill_secret again afterwards; the password is still held.`, true);

  // The gate: a mutating browser call, classified against the page it lands on and logged.
  let verdict;
  try {
    verdict = await clear("fill_secret", { requestId });
  } catch (err) {
    verdict = { approved: false, gated: true, class: "gateUnreachable", reason: err.message };
  }
  if (!verdict.approved) return refuseGate(id, "fill_secret", verdict);
  const decision = verdict.decisionId ? { id: verdict.decisionId, verdict: verdict.gated ? "approved" : "allowed" } : null;
  const end = (ok) => decision && reportOutcome(decision, "fill_secret", ok);

  // Where the page is NOW, from the browser, and whether the pinned field still resolves, from the
  // page. The page's own origin has to agree with the browser's before the service is told the page
  // is still on the pinned origin. A read the fill decides on: one slow answer of a busy Chrome (or the back-off an earlier
  // read that could do without it left) must not refuse a fill whose person has already typed the value.
  const pages = await browserPages({ force: true }).catch(() => null);
  const origin = pages && pages.has(rec.pid) ? originOfUrl(pages.get(rec.pid).url) : null;
  let probe = null;
  try {
    probe = await inPage(probeFn(st.nonce), undefined, rec.pageId);
  } catch {
    probe = null;
  }
  // The page could not be read at all: not a verdict about the field, so nothing is claimed and
  // the value stays for a retry until it expires.
  if (!origin || !probe) {
    end(false);
    return toolText(id, "The page could not be checked, so nothing was filled. Try fill_secret again.", true);
  }
  // The last look, after the gate (which can wait for the person) and the page checks, with nothing claimed yet: what the
  // request was made under must still be true. An assertion rather than a flow: from the moment a request opens, every
  // call that taints is refused, so this cannot be reached through the tools; if it ever is, nothing is released, and the
  // service lets the value expire.
  if (secretGuard.isTainted()) {
    end(false);
    return toolText(id, `Nothing was filled: ${secretGuard.taintedText}.`, true);
  }
  if (secretGuard.traceActive()) {
    end(false);
    return toolText(id, `Nothing was filled: ${secretGuard.traceText}. Call fill_secret again afterwards; the password is still held.`, true);
  }
  const targetsNow = await cdpTargets({ force: true });
  const staleNow = targetsNow ? secretGuard.staleOnOrigin(targetsNow, rec.origin) : null;
  if (!targetsNow || staleNow.length > 0) {
    end(false);
    return toolText(id, targetsNow ? `Nothing was filled: ${secretGuard.staleText(staleNow)}. Call fill_secret again afterwards; the password is still held.` : "The browser's debugging port did not answer, so nothing was filled. Try fill_secret again.", true);
  }
  let claimed;
  try {
    claimed = await secretCall("claim", { requestId, claimKey: rec.claimKey, currentOrigin: probe.origin === origin ? origin : "unconfirmed", fieldOk: probe.ok === true });
  } catch (err) {
    console.error(`[browser-guard] fill_secret: ${err.message}`);
    end(false);
    return toolText(id, "The escalation service did not answer, so nothing was filled. Try fill_secret again.", true);
  }
  if (!claimed?.ok) {
    end(false);
    done();
    console.error(`[browser-guard] fill_secret refused (${claimed?.code ?? "unknown"})`);
    return toolText(id, `Nothing was filled: ${claimed?.reason ?? "refused"}. Ask again with request_secret if it is still needed.`, true);
  }
  let value = claimed.value;
  claimed.value = null;
  let filled = null;
  // Held and watched BEFORE the value is sent into the page, and the request stays open until the fill answers
  // (nothing here lets go of either while it types): a result that follows the fill's own in the same chunk of
  // output is filtered, and a script call forwarded after the fill started is refused.
  secretGuard.hold({ key: rec.pid, nonce: claimed.nonce, value });
  try {
    filled = await inPage(fillFn(claimed.nonce, claimed.origin, value), undefined, rec.pageId);
  } catch {
    filled = null;
  }
  done();
  const ok = filled?.ok === true;
  // Whatever happened, when the page could have taken the value (it did, or the page's answer is
  // unknown, or it clamped the value) it stays held and watched; only a clean refusal leaves nothing typed.
  if (!ok && filled !== null && filled.code !== "NOT_ACCEPTED") secretGuard.retract(claimed.nonce);
  value = null;
  end(ok);
  if (!ok) {
    console.error(`[browser-guard] fill_secret: the page refused (${filled?.code ?? "no answer"})`);
    return toolText(id, `Nothing was typed: ${refusalText(filled?.code)}. The password was dropped; ask again with request_secret if it is still needed.`, true);
  }
  console.error(`[browser-guard] fill_secret: filled ${filled.length} characters on ${claimed.origin}`);
  return toolText(
    id,
    `Filled the password field on ${claimed.origin} (${filled.length} characters). The value was not shown to you and cannot be read back. `
      + `Continue by submitting the form (click the sign-in button). While it is held evaluate_script is blocked on every page `
      + `(close this page to release it), and any result that shows the password is withheld.`,
  );
}

// Where the typed value sits in one armed page, from the page: `{ holds, exposed }`, or null when
// the page could not be asked. Used for the one thing the egress filter cannot read: a picture.
async function armedState(pid, nonce) {
  let state = null;
  try {
    state = await inPage(stateFn(nonce), undefined, pageRouting ? pid : undefined);
  } catch {
    state = null;
  }
  // Without page ids the call lands on the selected page, which may not be this one: only a page that
  // has the record can say the value is gone, and an answer from one that does not is no answer.
  if (state && state.found === false && !pageRouting) return null;
  if (state && state.holds === false) secretGuard.release(pid, nonce);
  return state;
}

// A result that carries a picture while a typed value is on a page: is the value showing in a field
// that is not masked? A check that could not run counts as yes.
async function secretExposed() {
  for (const { key, nonces } of secretGuard.armed()) {
    for (const nonce of nonces) {
      const state = await armedState(key, nonce);
      if (state === null || state.exposed === true) return true;
    }
  }
  return false;
}

// A hold that is due is not dropped while the value may still be in the page: the shim clears the field it
// filled (and any field that took the value) and only then lets go, and when it cannot tell it keeps the
// hold for another period. A page that closed took its hold with it already (`browserPages` sees that).
async function endDueHolds() {
  const due = secretGuard.dueHolds();
  if (due.length === 0) return;
  await browserPages().catch(() => null);
  for (const h of due) {
    if (!secretGuard.hasHold(h.nonce)) continue;
    let r = null;
    try {
      r = await inPage(clearFn(h.nonce), undefined, pageRouting ? h.key : undefined);
    } catch {
      r = null;
    }
    // No answer, or an answer from a page that is not this one (no page ids): not known, so kept.
    if (r === null || (r.found === false && !pageRouting)) secretGuard.extend(h.nonce);
    else secretGuard.drop(h.nonce);
  }
}
if (SECRET_ON) {
  const holdTimer = setInterval(() => endDueHolds().catch(() => {}), Math.min(30_000, Math.max(500, Math.floor(HOLD_MS / 2))));
  holdTimer.unref();
}

// On a graceful end (the client closed the pipe, a signal) the field is cleared before the browser server
// goes: a typed value should not outlive the shim that was guarding it. A crash cannot do this, and the next
// shim's `sweepOrphans` is what finds what it left.
async function clearHeldFields() {
  for (const h of secretGuard.allHolds()) {
    try {
      await inPage(clearFn(h.nonce), undefined, pageRouting ? h.key : undefined);
    } catch {
      // Best effort.
    }
  }
}

// A request the person cancelled, or that expired, no longer holds scripts off every page. The shim
// learns that from the service (it is told nothing by a cancel), and only when a call would have been
// refused for it, so an ordinary call costs nothing.
async function refreshPending() {
  for (const id of secretGuard.pendingIds()) {
    const rec = secretRequests.get(id);
    if (!rec || rec.busy) continue; // a request being made right now, or one being filled right now
    try {
      const st = await secretCall("status", { requestId: id, claimKey: rec.claimKey, waitMs: 0 }, 5000);
      if (!st?.ok || !["pending", "submitted"].includes(st.status)) {
        secretGuard.unpend(id);
        secretRequests.delete(id);
      }
    } catch {
      // Unknown: it stays open, which is the safe side.
    }
  }
}

async function secretBlocked(name, args) {
  if (!sweepOk && runsScript(name, args)) {
    if (Date.now() >= sweepRetryAt) {
      sweeping = null;
      await sweepOrphans();
    }
    if (!sweepOk) return "the open pages could not be listed, so a password an earlier session left typed into one of them could not be looked for, and script is refused until that works. Try again in a minute";
  }
  if (secretGuard.holding()) await syncPages();
  const refusal = secretGuard.refuse(name, args);
  if (refusal && secretGuard.pendingIds().some((id) => secretRequests.has(id))) {
    await refreshPending();
    return secretGuard.refuse(name, args);
  }
  return refusal;
}

const loopbackHost = (host) => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || /^127\./.test(h) || h === "0.0.0.0" || h === "::1" || h === "::" || h.startsWith("::ffff:");
};
// An address of the browser guard's own service: its port on this machine, in any loopback spelling. The same port on
// any other host is an ordinary site.
function isServiceAddress(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return SERVICE_PORTS.has(Number(u.port)) && loopbackHost(u.hostname);
}

// An answer to the model goes through here. While a typed value is held, one that carries it, in
// any spelling `secret-tools.mjs` knows, is withheld whole; a notification that carries it is dropped.
// `whole` is what a shortened reading was made of: the value is looked for in it too, however shortening took it apart.
function emit(msg, raw, tool, whole = []) {
  if (msg?.method === undefined && givenUp.has(msg?.id)) return;
  const wire = raw ?? JSON.stringify(msg);
  if (secretGuard.holding()) {
    // Everything that could be read: every string and key of the message, numbers as text, and the line
    // exactly as it goes out (which is also what catches a JSON value that is not a JSON-RPC message).
    const strings = msg && typeof msg === "object" ? collectStrings(msg) : [];
    strings.push(wire, ...whole);
    if (secretGuard.scan(strings)) {
      console.error("[browser-guard] a message was withheld: it carried the typed password");
      if (msg && typeof msg === "object" && !Array.isArray(msg) && msg.id !== undefined) {
        const text = secretGuard.withheldText(tool ?? "tool");
        const reply = tool && tool !== "tools/list"
          ? { jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text }] } }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: text } };
        process.stdout.write(`${JSON.stringify(reply)}\n`);
        times.refused(msg.id);
        times.done(msg.id, true);
      }
      return;
    }
  }
  process.stdout.write(`${wire}\n`);
  // An answer, never a request the browser server makes of the client (those carry a method and ids of their own).
  if (msg?.id !== undefined && msg.method === undefined) times.done(msg.id, Boolean(msg.error) || msg.result?.isError === true);
}
function emitRaw(line) {
  if (secretGuard.holding() && secretGuard.scan([line])) {
    console.error("[browser-guard] a line was withheld: it carried the typed password");
    return;
  }
  process.stdout.write(`${line}\n`);
}

// A refusal from the gate, worded for the model: what was classed, that it needs the person's
// confirmation, and not to retry or reword. One place for every gated tool, the synthetic one included.
function refuseGate(id, name, verdict) {
  console.error(`[browser-guard] refused ${name} (${verdict.class ?? "unknown"}): ${verdict.reason ?? "no approval"}`);
  refuseText(
    id,
    verdict.labelsStale
      // The chat could not ask because the service's picture of the page was out of date; the shim has sent it again.
      ? `Not run: the browser guard could not ask the owner about \`${name}\` (${verdict.class ?? "unknown"}). ${verdict.reason}`
      : verdict.askInChat
      // The question is asked in the chat, in the card, before the call is made (`chat-approval-hook.mjs`):
      // the service's reason already tells the model to call again as before, so no "do not retry" here.
      ? `Not run yet: the browser guard holds \`${name}\` (${verdict.class ?? "unknown"}) until the owner has answered in the chat. ${verdict.reason}`
      : verdict.declined
      // A decline is bound to the action, not to its wording. Say so, or the model
      // reads "refused" as "phrase it differently".
      ? `Refused by the browser guard: the owner already declined this action (\`${name}\`, ${verdict.class ?? "unknown"}). `
        + `Rewording the call does not make it a different action and no new question was sent to them. `
        + `Stop, tell them what you were trying to do, and let them raise it again if they want it.`
      : `Refused by the browser guard: \`${name}\` was classed as ${verdict.class ?? "unknown"} through `
        + `the owner's logged-in profile, so it needs their confirmation and did not get one `
        + `(${verdict.reason || "no approval"}). Tell them what you were about to do and why, and let them `
        + `answer. Do not retry it and do not look for another route to the same effect.`,
  );
}

// A bot challenge is recognised here, in code, not by the model. The tools whose results
// show what a page says are scanned; a hit asks the escalation service to raise the screen
// handoff and the model's tool result gets one more line telling it so and that it must wait. The
// shim never touches the challenge. Fails soft in the one direction that matters: if the service
// cannot raise a handoff the line still tells the model there is a wall and to stop.
// Only the page the call acted on is judged: a listing of the tabs raises nothing, and another tab's title or
// address never counts.
const CHALLENGE_TOOLS = new Set(["navigate_page", "new_page", "select_page", "take_snapshot", "evaluate_script"]);
const SCAN_MAX_CHARS = 200_000;
const PROBE_TIMEOUT_MS = 3000;

// A result without its `## Pages` section, which names every tab.
const withoutListing = (text) => {
  let listing = false;
  return text.split("\n").filter((line) => {
    if (line.startsWith("## ")) listing = line === "## Pages";
    return !listing;
  }).join("\n");
};

// What the detector reads of the page a call acted on: the snapshot of it, or else its address, title, text and
// widgets as the shim reads them on the page, and failing that its own line of the listing.
async function actedPageText(pending, msg) {
  const text = resultText(msg);
  if (pending.tool === "take_snapshot") return withoutListing(text);
  let pageId = Number.isInteger(pending.args?.pageId) ? pending.args.pageId : undefined;
  if (pageId === undefined || pending.tool === "new_page") pageId = selectedPageId(text);
  const probe = pageRouting && pageId === undefined ? null : probeText(await inPage(frameProbeFn, undefined, pageRouting ? pageId : undefined, PROBE_TIMEOUT_MS).catch(() => null));
  if (probe !== null) return probe;
  return text.split("\n").find((line) => pageId !== undefined && line.startsWith(`${pageId}: `)) ?? "";
}

async function challengeNote(pending, msg) {
  if (msg.error || msg.result?.isError === true) return null;
  const tool = pending.tool;
  const found = detectChallenge((await actedPageText(pending, msg)).slice(0, SCAN_MAX_CHARS));
  if (!found.challenged) return null;
  console.error(`[browser-guard] ${tool}: bot challenge (${found.signal}), asking for a handoff`);
  try {
    const r = await fetch(`${GATE_URL}/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json", ...gateKeyHeaders() },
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

// The picture of the page a page-changing call left, for the card in the chat (`frames.mjs`, docs/develop/servers/browser.md
// "A picture of each page the agent changed"). One screenshot of the page that call acted on, taken through the browser
// server the shim already drives, written to a short-lived owner-only file with a small record of the tab it shows,
// and one line, `frame: <id> page: <n>`, added to the call's result. The image never goes to the model. **A frame is withheld,
// and the result carries no line, whenever any of these holds**: a typed password is held or a `request_secret` is open (the
// same guard that withholds an image the model took), a handoff is open on the profile or the service that knows cannot be
// asked or did not look, the call's own text or the page itself is a bot challenge, a password field of the page holds a
// value, the page cannot be read, or the shot does not come back as a JPEG or PNG in time. Any
// failure at all costs the frame and nothing else: the result is the one the browser server gave.
//
// Measured 2026-10-15 on chrome-devtools-mcp 1.9.0 and Chrome 155: `Page.captureScreenshot` of a tab that is not the
// one in front is NEVER answered (a tab of a window is drawn only while it is the active one), and the browser server holds
// its one tool lock while it waits, so the shim's own step gave up after 8 s and the model's next call then stood behind the
// hung one for minutes. The model acts on any tab by its `pageId` without bringing it to the front, so a click on the second
// tab of a turn never got a frame and cost the next call its answer. The page a call acted on is therefore brought to the front
// (`select_page` with `bringToFront`, which is the profile's own business: a handoff withholds every frame before this runs)
// immediately before its screenshot, and the captures of one shim run one at a time, so two tabs' steps cannot take the front
// from each other between the two calls.
const FRAME_TTL_MS = Number(process.env.BROWSER_FRAME_TTL_MS ?? 15 * 60 * 1000);
const FRAME_TIMEOUT_MS = Number(process.env.BROWSER_FRAME_TIMEOUT_MS ?? 8000);
const frames = FRAMES_ON
  ? createFrameStore({
      dir: process.env.BROWSER_FRAME_DIR || "/tmp/vera-browser-frames",
      ttlMs: FRAME_TTL_MS,
      // 40 at once across every profile: each tab's newest picture is kept before any older one (frames.mjs), and a turn across a
      // handful of tabs on four profiles is a few dozen at most. At about 100 to 300 KB each that is under 12 MB of /tmp.
      max: Number(process.env.BROWSER_FRAME_MAX ?? 40),
      maxBytes: Number(process.env.BROWSER_FRAME_MAX_BYTES ?? 2 * 1024 * 1024),
    })
  : null;
if (frames) {
  try {
    frames.sweep();
  } catch (err) {
    console.error(`[browser-guard] frames: ${err.message}`);
  }
  const frameTimer = setInterval(() => {
    try {
      frames.sweep();
    } catch {
      // The next write says why.
    }
  }, Math.min(60_000, Math.max(500, Math.floor(FRAME_TTL_MS / 2))));
  frameTimer.unref();
  process.on("exit", () => frames.clearAll());
  if (!SECRET_ON) {
    for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(0));
  }
}

// The password guard's own answer, from memory: is a typed value held, or is a request for one open?
const framePasswordOpen = () => secretGuard.holding() || secretGuard.pendingIds().length > 0 || secretGuard.armed().length > 0;

// Whether a person drives the profile now. Unlike the control check of every other call this FAILS CLOSED: a service that
// does not answer, or answers anything but `allowed: true`, means no frame. The service writes a decision-log row for a
// refusal, as it does for any other call a handoff holds.
async function frameHandoffClear() {
  try {
    const r = await fetch(`${GATE_URL}/control`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "browser_frame", cdpPort: CDP_PORT, lastSnapshotAt: null, mutating: false, initiator: INITIATOR, runId: RUN_ID }),
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    const answer = await r.json();
    // `verified: false` is the service saying it allowed the call without looking (an unknown profile, a harness with no
    // profiles, a check that threw): fine for a click, not for a picture of a page a person may be typing a password into.
    return r.ok && answer?.allowed === true && answer?.verified !== false;
  } catch {
    return false;
  }
}

const imageOf = (result) => (Array.isArray(result?.content) ? result.content : []).find((c) => c?.type === "image" && typeof c.data === "string");

async function frameRun(pending, msg, state) {
  const withheld = (why) => {
    console.error(`[browser-guard] ${pending.tool}: no frame, ${why}`);
    return null;
  };
  if (state.over) return null; // its turn in the queue came after the deadline
  if (framePasswordOpen()) return withheld("a password is held or being asked for");
  // The call's own tree can show a wall the page's text does not (one inside a frame). The listing of tabs is not read.
  if (detectChallenge(withoutListing(resultText(msg)).slice(0, SCAN_MAX_CHARS)).challenged) return withheld("the result shows a bot challenge");
  if (!(await frameHandoffClear())) return withheld("a handoff is open or the service that knows could not be asked");
  const args = pending.args && typeof pending.args === "object" ? pending.args : {};
  let pageId = Number.isInteger(args.pageId) ? args.pageId : undefined;
  if (pending.tool === "new_page") pageId = selectedPageId(resultText(msg));
  if (pageRouting && pageId === undefined) return withheld("the page the call acted on is not known");
  const left = () => Math.max(100, state.deadline - Date.now());
  let prev;
  let moved = false;
  let shot;
  try {
    if (pageRouting && pageId !== undefined) {
      // Every check above ran before this: nothing is brought to the front for a frame that is withheld. The page the browser
      // server had selected is noted first and put back afterwards (the model reads it as `[selected]` in its page lists).
      prev = await selectedNow(Math.min(1500, left()));
      moved = true;
      const front = await callChild("select_page", { pageId, bringToFront: true }, left());
      if (front.result?.isError === true) return withheld("the page could not be brought to the front");
      if (state.over) return null;
    }
    shot = await callChild("take_screenshot", { format: "jpeg", quality: 70, ...(pageId !== undefined ? { pageId } : {}) }, left(), (late) => discardSavedShot(late.result));
  } finally {
    if (moved && prev !== undefined && prev !== pageId) await restoreSelected(prev, pageId);
  }
  const image = imageOf(shot.result);
  if (!image && discardSavedShot(shot.result)) console.error(`[browser-guard] ${pending.tool}: the screenshot was too large to return and its temporary file was removed`);
  if (shot.result?.isError === true || !image) return withheld("the screenshot did not come back");
  // The page itself is read here, after the picture was taken and not before it, so a password typed in between is still seen
  // (it is still in its field), and not trusted from the call's text: a click that lands on a wall says nothing of it.
  const answer = await inPage(frameProbeFn, undefined, pageId, Math.min(3000, left())).catch(() => null);
  const probe = probeText(answer);
  if (probe === null) return withheld("the page could not be read");
  if (probeHoldsPassword(answer)) return withheld("a password field of the page holds a value");
  if (detectChallenge(probe).challenged) return withheld("the page is a bot challenge");
  // Both checks that can change while the picture was taken are asked again before anything is written.
  if (state.over) return null;
  if (framePasswordOpen()) return withheld("a password is held or being asked for");
  if (!(await frameHandoffClear())) return withheld("a handoff is open or the service that knows could not be asked");
  if (state.over) return null;
  const site = probeSite(answer);
  return frameLine(frames.put(Buffer.from(image.data, "base64"), { port: CDP_PORT, pageId, host: site.host, title: site.title, tool: pending.tool }), pageId);
}

// One page is brought to the front at a time, and kept there until what needed it is done: a frame's capture (select, shot, read)
// and the model's own screenshot of a page (select, forward, answer), since another page brought forward between the two calls
// would leave the screenshot of the first to hang. A hold is let go after `maxHoldMs` whatever happens.
let frontTail = Promise.resolve();
function takeFront(maxHoldMs = 30_000) {
  let open;
  const mine = new Promise((resolve) => (open = resolve));
  const ready = frontTail;
  frontTail = ready.then(() => mine);
  return ready.then(() => {
    const timer = setTimeout(open, maxHoldMs);
    return () => {
      clearTimeout(timer);
      open();
    };
  });
}

// The page the browser server has selected (the one `[selected]` line of its page list), or undefined.
async function selectedNow(timeoutMs) {
  try {
    const m = await callChild("list_pages", {}, timeoutMs);
    return m.result?.isError === true ? undefined : selectedPageId(resultText(m));
  } catch {
    return undefined;
  }
}

// Puts the selected page back to `prev` after the shim moved it to `moved`, unless something else has moved it since (the model's
// own select_page): then it is left where that put it. Without `bringToFront`, so the page in front stays the one the call used.
async function restoreSelected(prev, moved) {
  try {
    if ((await selectedNow(1500)) === moved) await callChild("select_page", { pageId: prev }, 1500);
  } catch {
    // The model's next list shows where it is.
  }
}

// The line to add to a result, or null. Bounded as a whole, so a stuck page costs the model its result by at most one deadline,
// and one capture at a time (above). The deadline counts from the moment the call's result is held, the wait for earlier
// captures included.
async function frameFor(pending, msg) {
  const state = { over: false, deadline: Date.now() + FRAME_TIMEOUT_MS };
  let timer;
  try {
    const turn = takeFront().then(async (done) => {
      try {
        return await frameRun(pending, msg, state);
      } finally {
        done();
      }
    });
    return await Promise.race([
      turn,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          state.over = true;
          console.error(`[browser-guard] ${pending.tool}: no frame, it took longer than ${FRAME_TIMEOUT_MS} ms`);
          resolve(null);
        }, FRAME_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.error(`[browser-guard] ${pending.tool}: no frame, ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
    state.over = true;
  }
}

// Ask the broker for the profile. Every `tools/call` goes through this, not only the mutating
// ones the gate cares about: `take_snapshot` needs a running browser exactly as much as
// `click` does, and the model is never told to manage a profile.
//
// Fails soft, unlike the gate: an unreachable broker means the call goes through to whatever
// state the browser is in, because refusing here would take the browser away over a
// bookkeeping service being down, and a browser that answers is the safe direction for a
// control whose job is availability. The gate above is the one that fails closed.
async function ensureProfile(conversation, used) {
  try {
    const r = await fetch(BROKER_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...gateKeyHeaders() },
      body: JSON.stringify({ cdpPort: CDP_PORT, ...(conversation ? { conversation, ...(used ? { used: [used] } : {}) } : {}) }),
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

// Which tabs a conversation's calls opened, acted on, typed into and keep, told to the broker: it closes a turn's tabs
// when it ends (`src/services/browser-broker/turn-tabs.mjs`). A broker that cannot be told costs a tab left open.
const OPENS_TABS = new Set(["new_page", "click", "press_key"]);
async function reportTabs(body) {
  try {
    const r = await fetch(new URL("/tabs", BROKER_URL), {
      method: "POST",
      headers: { "content-type": "application/json", ...gateKeyHeaders() },
      body: JSON.stringify({ cdpPort: CDP_PORT, ...body }),
      signal: AbortSignal.timeout(3000),
    });
    if (r.ok) return true;
    console.error(`[browser-guard] the broker answered ${r.status} to the tabs report`);
  } catch (err) {
    console.error(`[browser-guard] could not tell the broker about the tabs: ${err.message}`);
  }
  return false;
}
// The debugging port's id of each tab by the browser server's page number: learned once per tab, and then every call that
// names it says so with the profile request it makes anyway. Two tabs at one address cannot be told apart, so neither is.
const tabOf = new Map();
async function tabFor(pageId) {
  if (!tabOf.has(pageId)) {
    const url = (await browserPages({ force: true }))?.get(pageId)?.url;
    const same = url === undefined ? [] : lastTargets.filter((t) => isPageTarget(t) && t.url === url);
    if (same.length === 1) tabOf.set(pageId, same[0].id);
  }
  return tabOf.get(pageId);
}
// Told once per tab: the voice typed into it, so what its fields hold is a draft even when the page hides that.
const TYPES = new Set(["fill", "fill_form", "type_text"]);
const typedTabs = new Set();
// The tabs each conversation's calls opened, as told to the broker: the only ones `close_page` may close while the browser server is held.
const openedBy = new Map();
async function noteUsed(pending) {
  const known = tabOf.has(pending.args.pageId);
  const tab = await tabFor(pending.args.pageId);
  if (!tab) return;
  const typed = TYPES.has(pending.tool) && !typedTabs.has(tab);
  if (known && !typed) return;
  if (await reportTabs({ conversation: pending.conversation, used: [tab], ...(typed ? { typed: [tab] } : {}) }) && typed) typedTabs.add(tab);
}
async function noteOpened(pending, msg) {
  const after = (await cdpTargets({ force: true }))?.filter(isPageTarget);
  const added = after && pending.before ? after.filter((t) => !pending.before.has(t.id)) : [];
  // Two new tabs at once cannot be told apart from another call's; a popup of one is closed with it by its opener.
  if (added.length !== 1) return;
  const page = pending.tool === "new_page" ? selectedPageId(resultText(msg)) : undefined;
  if (page !== undefined) tabOf.set(page, added[0].id);
  openedBy.set(pending.conversation, (openedBy.get(pending.conversation) ?? new Set()).add(added[0].id));
  await reportTabs({ conversation: pending.conversation, opened: [added[0].id] });
}

const KEEP_PAGE_TOOL = {
  name: "keep_page",
  description: "Keep a tab open after your reply, because you go on with it later or the person should find it there. "
    + "The other tabs you opened are closed when your reply ends.",
  inputSchema: { type: "object", properties: { pageId: { type: "number", description: "The id of the tab, from list_pages." } }, required: ["pageId"] },
  annotations: { readOnlyHint: false, destructiveHint: false },
};
async function keepPage(id, args, conversation) {
  const page = args?.pageId;
  if (!Number.isInteger(page)) return toolText(id, "keep_page needs the pageId of the tab, from list_pages.", true);
  if (!conversation) return toolText(id, "Tabs are not closed for this run, so there is nothing to keep it from.");
  const pages = await browserPages({ force: true });
  const url = pages?.get(page)?.url;
  const targets = url === undefined ? [] : lastTargets.filter(isPageTarget);
  const known = tabOf.get(page);
  // Two tabs at one address are both kept: keeping one too many costs a tab left open.
  const kept = targets.some((t) => t.id === known) ? [known] : targets.filter((t) => t.url === url).map((t) => t.id);
  if (kept.length === 0 || !(await reportTabs({ conversation, kept }))) return toolText(id, "That tab could not be marked to be kept. Check its id with list_pages and try again.", true);
  return toolText(id, "Kept: this tab stays open after your reply. Close it with close_page when you are done.");
}

// How long a reading may take before it is given up, from the moment the call arrives: the model's client waits 120 s for an
// answer and learns nothing from that. An action is never given up: halfway, it may have happened. A call that names a
// `timeout` (`wait_for`, a navigation) waits on purpose that long.
const READ_LIMIT_MS = Number(process.env.BROWSER_READ_LIMIT_MS ?? 14_000);
const limitOf = (args) => (Number(args?.timeout) > 0 ? Math.max(READ_LIMIT_MS, Number(args.timeout) + 5000) : READ_LIMIT_MS);
const pageOf = (call) => (Number.isInteger(call.args?.pageId) ? call.args.pageId : undefined);
const isAction = (id, tool) => !String(id).startsWith(INTERNAL_PREFIX) && !READ_ONLY.has(tool);
const cdpDoor = () => ({ cdpUrl: CDP_URL, token: process.env.BROWSER_TOKEN });

// The call a reading was given up on and that the browser server is still on. While it is, a further call is answered at once
// with what is known of it. Nothing is reloaded or closed by the guard: it goes on when the page answers, or when the model closes the tab.
let hung = null; // { id, seen }
const stuck = () => (hung && atChild.has(hung.id) ? hung : null);

// What the held call's page says of itself; where the guard does not know which tab that is, what any tab says.
async function lookAt(pageId) {
  const pages = await webPages(cdpDoor());
  const own = pages.find((page) => page.id === tabOf.get(pageId));
  if (own) return { state: await pageState(own), own: true };
  const states = await Promise.all(pages.map(pageState));
  return { state: states.find((state) => state !== "answers") ?? "answers", own: false };
}
// Bounded whole, so that the answer about a reading still comes within 20 s; a look that fails or takes longer says nothing.
const seenOf = (pageId) => Promise.race([lookAt(pageId).catch(() => undefined), new Promise((r) => setTimeout(r, 3500).unref())]);
const SEEN = {
  crashed: ["that page has crashed", "a tab of this browser has crashed"],
  silent: ["that page does not answer: a script keeps it busy, or it has a dialog open", "a tab of this browser does not answer: a script keeps it busy, or it has a dialog open"],
  answers: ["that page answers", "every tab answers"],
};

function heldFacts(id, call, seen) {
  const what = String(id).startsWith(INTERNAL_PREFIX) ? "a call of the guard's own" : `\`${call.tool}\``;
  const where = pageOf(call) === undefined ? "" : ` on page ${pageOf(call)}`;
  const seconds = Math.round((Date.now() - (call.since ?? Date.now())) / 1000);
  return `The browser server has been on ${what}${where} for ${seconds} s and runs one call at a time${seen ? `; ${SEEN[seen.state][seen.own ? 0 : 1]}` : ""}.`;
}

function advice(id, call, seen) {
  if (isAction(id, call.tool)) return "It may or may not have happened: read the page before you repeat it. Call again once it is done.";
  // A page that answers is only slow to be read, and `close_page` would be refused.
  if (seen?.state === "answers") return "The browser server goes on by itself when it is done: call again in a moment.";
  const free = seen?.state === "crashed" ? "A crashed page does not come back by itself." : "It goes on by itself as soon as the page answers.";
  const page = pageOf(call);
  if (page === undefined) return `${free} The guard cannot tell which tab holds it: the person can answer or close it by taking control in the browser panel.`;
  return `${free} To free the browser now, call close_page with pageId ${page}: what is on that tab is lost. Where that is refused, the person can close the tab by taking control in the browser panel.`;
}

// Why a reading could not be had, as far as the guard can tell. It changes nothing.
async function whyUnread(id, record) {
  if (!record.profileUp) return "The browser profile is still starting. Call the tool again in a few seconds.";
  const [holderId, holder] = atChild.entries().next().value ?? [];
  if (holderId === undefined) return "The browser guard was still waiting on one of its own services. Call the tool again.";
  // Another call, and not on it long enough to say it hangs (a `wait_for` within its own time, say): it is only waited for.
  if (holderId !== id && Date.now() - (holder.since ?? Date.now()) < limitOf(holder.args) * 0.9) return `${heldFacts(holderId, holder)} Call the tool again in a moment.`;
  const person = (await frameHandoffClear()) ? "" : "A person holds the screen (or the service that knows could not be asked), so nothing can be closed until they are done. ";
  const seen = await seenOf(pageOf(holder));
  hung = { id: holderId, seen };
  return `${heldFacts(holderId, holder, seen)} ${person}${advice(holderId, holder, seen)}`;
}

async function giveUp(id, record, limitMs) {
  if (inflight.get(id) !== record) return;
  inflight.delete(id);
  givenUp.set(id, { tool: record.tool, pageId: record.args?.pageId });
  record.releaseFront?.();
  let why;
  try {
    why = await whyUnread(id, record);
  } catch (err) {
    console.error(`[browser-guard] could not say why ${record.tool} was not answered: ${err.message}`);
    why = "Call the tool again in a moment.";
  }
  console.error(`[browser-guard] ${record.tool}: given up after ${limitMs} ms`);
  answerText(id, `\`${record.tool}\` was given up after ${Math.round(limitMs / 1000)} s. ${why}`, true);
  if (record.restore) await restoreSelected(record.restore.prev, record.restore.moved);
}

// The one way out of a held browser server, and only when the model asks: the tab that holds it is closed through the
// browser's own endpoint, which needs nothing of the page and does not wait behind the held call.
async function closeHeld(id, heldId, pageId, conversation) {
  const byHand = "The person can close the tab by taking control in the browser panel.";
  const refuse = (why) => refuseText(id, `Not closed: ${why}`);
  if ([...atChild].some(([other, call]) => (other === heldId || call.cancelled) && isAction(other, call.tool))) {
    return refuse(`an action may still be happening in the browser, and closing the tab could cut it halfway. ${byHand}`);
  }
  const target = tabOf.get(pageId);
  if (!openedBy.get(conversation)?.has(target)) return refuse(`this chat did not open that tab, or the guard cannot know that it did. ${byHand}`);
  const page = (await webPages(cdpDoor())).find((tab) => tab.id === target);
  const tabs = (await cdpTargets({ force: true }))?.filter(isPageTarget).length;
  if (!page || !(tabs > 1)) return refuse(`that tab is not in the browser's list, or it is the only one and closing it would close the browser. ${byHand}`);
  if ((await pageState(page)) === "answers") return refuse("that page answers now, so the browser server will be done with it soon. Call again in a moment.");
  // Asked last, right before the close: a person may have taken the screen, or a password been asked for, meanwhile.
  if (!(await frameHandoffClear())) return refuse("a person holds the screen, or the service that knows could not be asked.");
  if (framePasswordOpen()) return refuse(`a password is held or being asked for. ${byHand}`);
  // The held call may have been answered during the checks, and an action queued behind it started.
  if (stuck()?.id !== heldId) return refuse("the browser server has moved on from the call that held it. Call again in a moment.");
  if (!(await closeTab(page, cdpDoor()))) return toolText(id, `Not closed: the browser did not close the tab. ${byHand}`, true);
  // The held call now errors, and the browser server goes on.
  for (const until = Date.now() + 3000; atChild.has(heldId) && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
  return toolText(id, `Closed page ${pageId}. What was typed or half done on that tab is lost. Open it again with new_page if you need it (it may hang again).`);
}

// A call that comes while the browser server is held is not queued behind it.
async function answerHeld(id, name, args, conversation, { id: heldId, seen }) {
  const call = atChild.get(heldId);
  if (name === "close_page" && pageOf(call) !== undefined && args?.pageId === pageOf(call)) {
    times.enter(id, "own");
    try {
      return await closeHeld(id, heldId, args.pageId, conversation);
    } catch (err) {
      console.error(`[browser-guard] close_page: ${err.message}`);
      return toolText(id, "Not closed: the browser's list of tabs could not be read. Call close_page again.", true);
    }
  }
  return refuseText(id, `\`${name}\` was not run. ${heldFacts(heldId, call, seen)} ${advice(heldId, call, seen)}`);
}

// The browser server's own failure to reach Chrome, which is the START of its error text. Matched anywhere it would be
// text a script, a page or a console line can write into an error (a script that throws `ECONNREFUSED` re-ran six times
// for one approval), so only the first text part's beginning counts.
// What the shim matched before the typed-password tools: the same words anywhere in the serialised answer. Kept for the mounts
// that have not switched them on; see the switch at the top.
const CONNECT_ERROR_ANYWHERE = /Could not connect to Chrome|Failed to fetch browser webSocket URL|ECONNREFUSED/;
const CONNECT_ERROR = /^\s*(?:Error:?\s*)?(?:Could not connect to Chrome|Failed to fetch browser webSocket URL|[^\n]{0,60}\(ECONNREFUSED\))/;

// The handoff client's address, bearer and identity key stay in this process: the browser server below never receives them.
const child = spawn(childArgv[0], childArgv.slice(1), { stdio: ["pipe", "pipe", "inherit"], env: childEnv(process.env, WORKSPACE_ENV) });
child.on("exit", (code) => process.exit(code ?? 0));

// Two new_page calls at once (a client may issue them together) would both diff the tabs against the same "before", and
// each would then see two new tabs and vouch for neither. They go one at a time, from the read before to the read after,
// and a call that never comes back lets go after a while so it cannot block the rest.
let newPageTail = Promise.resolve();
async function lockNewPage() {
  let open;
  const mine = new Promise((r) => (open = r));
  const ready = newPageTail;
  newPageTail = ready.then(() => mine);
  await ready;
  const timer = setTimeout(open, 30_000);
  return () => {
    clearTimeout(timer);
    open();
  };
}
const send = (msg, tool, whole) => emit(msg, undefined, tool, whole);
const handoffClient = HANDOFF_ON ? createHandoffClient() : null;
const workspaceClient = WORKSPACE_ON ? createWorkspaceClient({ cdpUrl: CDP_URL }) : null;
const forward = (line) => child.stdin.write(`${line}\n`);

// Calls currently in flight through the child, by JSON-RPC id, so a connection error can be
// retried with the original request rather than reported. Everything else the child says is
// passed straight through, so the pipe stays transparent for reads, notifications and
// anything a future server version adds.
const inflight = new Map();
// ids of `tools/list` requests, so the two synthetic tools can be added to the answer.
const listIds = new Set();

const onChildLine = (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    emitRaw(line);
    return;
  }
  if (msg?.id !== undefined && msg.method === undefined) answeredByChild(msg.id);
  // The shim's own calls to the browser server are answered to the shim, never to the model.
  const own = msg?.id !== undefined ? internal.get(msg.id) : undefined;
  if (own) {
    internal.delete(msg.id);
    own(msg);
    return;
  }
  // A late answer to a call the shim made for itself (it timed out and was given up on) is not the
  // client's to see: its id is one the client never issued.
  if (typeof msg?.id === "string" && msg.id.startsWith(INTERNAL_PREFIX)) {
    times.browserAnswered();
    return;
  }
  const late = msg?.method === undefined ? givenUp.get(msg?.id) : undefined;
  if (late) {
    givenUp.delete(msg.id);
    times.browserAnswered();
    // The tree is still the newest one the browser server holds, so its uids are the ones the gate has to know.
    const text = msg.result?.isError === true ? "" : resultText(msg);
    if (SNAPSHOT_TOOLS.has(late.tool) && hasSnapshotLines(text)) noteSnapshot(text, late.pageId);
    return;
  }
  if (msg?.id !== undefined && listIds.delete(msg.id)) {
    const added = [];
    if (Array.isArray(msg.result?.tools) && !msg.result.nextCursor) {
      pageRouting = msg.result.tools.some((t) => t.name === "evaluate_script" && t.inputSchema?.properties?.pageId);
      if (SECRET_ON) added.push(...secretTools(pageRouting));
      if (HANDOFF_ON) added.push(...handoffTools());
      if (WORKSPACE_ON) added.push(...workspaceTools());
      if (TABS_ON) added.push(KEEP_PAGE_TOOL);
      msg.result.tools.push(...added);
    }
    // The three ways to ask for a long page are the guard's own: the browser server never sees them.
    const snapshot = Array.isArray(msg.result?.tools) ? msg.result.tools.find((t) => t.name === "take_snapshot") : undefined;
    if (snapshot) {
      snapshot.description = `${snapshot.description ?? ""} ${READING_HELP}`;
      snapshot.inputSchema = { ...snapshot.inputSchema, type: "object", properties: { ...snapshot.inputSchema?.properties, ...READING_PROPERTIES } };
    }
    if (added.length > 0 || snapshot) send(msg, "tools/list");
    else emit(msg, line, "tools/list");
    return;
  }
  const pending = msg?.id !== undefined ? inflight.get(msg.id) : undefined;
  if (!pending) {
    emit(msg, line);
    return;
  }
  // Only the browser server's own failure is retried: a page's text echoed in a successful result can say anything.
  const failedCall = Boolean(msg.error) || msg.result?.isError === true;
  const firstText = msg.error ? String(msg.error.message ?? "") : (Array.isArray(msg.result?.content) ? msg.result.content : []).find((c) => c?.type === "text" && typeof c.text === "string")?.text ?? "";
  // A call that changes a page, or runs script, passed a gate once and is not run again by the shim: the model is told and
  // asks again, through the gate again. A read that never reached the browser is safe to repeat.
  const repeatable = !MUTATING.has(pending.tool) && !runsScript(pending.tool, pending.args);
  const connectFailure = SECRET_ON
    ? failedCall && repeatable && CONNECT_ERROR.test(firstText)
    : CONNECT_ERROR_ANYWHERE.test(JSON.stringify(msg.result ?? msg.error ?? ""));
  if (connectFailure && pending.attempts < RETRY_MAX) {
    pending.attempts++;
    console.error(`[browser-guard] ${pending.tool}: browser not answering yet, retry ${pending.attempts}/${RETRY_MAX}`);
    // The wait before the retry is not the browser server's time.
    times.browserAnswered(msg.id);
    times.enter(msg.id, "wait");
    setTimeout(() => {
      if (!inflight.has(msg.id)) return; // given up while it waited
      // A retry is a forward like any other: the rules are asked again at the moment it runs.
      const late = SECRET_ON ? secretGuard.refuse(pending.tool, pending.args) : null;
      if (late) {
        pending.unlock?.();
        inflight.delete(msg.id);
        refuseText(msg.id, `Refused by the browser guard: ${late}`);
        return;
      }
      if (SECRET_ON) secretGuard.noteForwarded(pending.tool, pending.args);
      times.enter(msg.id, "browser");
      sentToChild(msg.id, pending.tool, pending.args);
      forward(pending.line);
    }, RETRY_DELAY_MS);
    return;
  }
  times.browserAnswered(msg.id);
  clearTimeout(pending.deadline);
  // The model's own screenshot of a page the shim brought to the front: the browser server's selected page is put back
  // before the model sees the answer, so its next page list is not a step behind, and then the front is let go.
  if (pending.restore) {
    const again = pending.restore;
    pending.restore = undefined;
    restoreSelected(again.prev, again.moved).finally(() => onChildLine(line));
    return;
  }
  inflight.delete(msg.id);
  pending.releaseFront?.();
  const succeeded = !msg.error && msg.result?.isError !== true;
  // Only a tree the model is given counts as the page read again after a handoff.
  if (succeeded && pending.tool === "take_snapshot") lastSnapshotAt = pending.asked;
  // A new_page that failed is not vouched for, and may still have opened its tab (a navigation that timed out leaves it): a request on that
  // tab is refused with the way on (open the page again), and the next new_page may go. It is still this turn's tab to close.
  const reportsTab = Boolean(pending.conversation) && OPENS_TABS.has(pending.tool) && (succeeded || pending.tool === "new_page");
  if (!succeeded && !reportsTab) pending.unlock?.();
  if (pending.decision) reportOutcome(pending.decision, pending.tool, succeeded);
  // held below until the service has the labels, or the model's next call could reach the head's hook first.
  const snapshotText = succeeded && SNAPSHOT_TOOLS.has(pending.tool) ? resultText(msg) : "";
  const labelsSent = snapshotText && hasSnapshotLines(snapshotText) ? noteSnapshot(snapshotText, pending.args?.pageId) : null;
  // A picture over the head's budget would be dropped on the way to the model without a word (model-screenshot.mjs).
  if (succeeded && pending.tool === "take_screenshot" && fitScreenshotForModel(msg.result, pending.args)) line = undefined;
  // What a successful call tells the guard. The set of open pages is learned ONLY from the browser's
  // debugging port (`cdpTargets`, and `browserPages` checked against it), never from text this result relays:
  // a console line, a response body or an error message is the page's to write, and so is a tool argument the
  // browser server prints back.
  if (SECRET_ON && succeeded) secretGuard.noteResult(pending.tool, true, pending.args);
  const refreshAfter = SECRET_ON && succeeded && ["close_page", "select_page", "navigate_page"].includes(pending.tool) && (secretGuard.holding() || secretGuard.pendingIds().length > 0);
  const markNew = SECRET_ON && succeeded && pending.tool === "new_page";
  const guardAfter = async () => {
    // The one tab that appeared during a new_page is the tab this session opened and is fresh; if the read before
    // it failed, or two appeared (a page opened a window meanwhile), nothing is.
    if (markNew) secretGuard.noteNewPage(pending.before, await cdpTargets({ force: true }));
    if (refreshAfter) await browserPages();
  };
  // The egress filter reads text; a picture it cannot read, so a result that carries one
  // is withheld while the typed value shows in a field that is not masked (a "show password"
  // toggle, a page that re-drew the field).
  const hasImage = Array.isArray(msg.result?.content) && msg.result.content.some((c) => c?.type === "image");
  const watched = SECRET_ON && succeeded && hasImage && secretGuard.armed().length > 0;
  // A successful page-changing call of a mount that keeps frames. Held, like the others, until the checks answer.
  const framing = FRAMES_ON && succeeded && FRAME_TOOLS.has(pending.tool) && Array.isArray(msg.result?.content);
  const challenging = succeeded && CHALLENGE_TOOLS.has(pending.tool);
  // The tab a call acted on is told the first time, and when the voice first types into it.
  const using = succeeded && Boolean(pending.conversation) && pending.tool !== "close_page" && Number.isInteger(pending.args?.pageId)
    && (!tabOf.has(pending.args.pageId) || (TYPES.has(pending.tool) && !typedTabs.has(tabOf.get(pending.args.pageId))));
  if (!challenging && !watched && !refreshAfter && !markNew && !framing && !labelsSent && !reportsTab && !using) {
    emit(msg, line, pending.tool);
    return;
  }
  const withhold = () => {
    console.error(`[browser-guard] ${pending.tool}: result withheld, a password typed from outside the chat could be shown`);
    refuseText(msg.id, secretGuard.exposedText(pending.tool));
  };
  // Held until the checks answer (a couple of seconds); other ids keep flowing.
  asking.run(msg.id, async () => {
    if (labelsSent) {
      times.enter(msg.id, "labels");
      await labelsSent;
      times.enter(msg.id, "after");
    }
    // Before the answer leaves: the turn may end as soon as the model reads it.
    if (reportsTab) await noteOpened(pending, msg);
    if (using) await noteUsed(pending);
    if (refreshAfter || markNew) await guardAfter().finally(() => pending.unlock?.());
    else pending.unlock?.();
    if (watched && (await secretExposed())) return withhold();
    let note = null;
    if (challenging) {
      times.enter(msg.id, "challenge");
      note = await challengeNote(pending, msg);
      times.enter(msg.id, "after");
    }
    if (note) msg.result.content.push({ type: "text", text: note });
    // A call that raised a handoff has no frame: the page is a wall.
    if (framing && !note) {
      times.enter(msg.id, "picture");
      const framed = await frameFor(pending, msg);
      times.enter(msg.id, "after");
      if (framed) msg.result.content.push({ type: "text", text: framed });
    }
    // Last: the labels, the challenge check and the frame have all read the whole tree. It is held as it is for `within` and `find`,
    // unless it shows a wall.
    if (snapshotText && !note) keepTree(pending, snapshotText);
    const whole = succeeded ? shortenResult(pending, msg) : undefined;
    if (pending.reread) msg.result.content.unshift({ type: "text", text: "A new reading: the page may have changed since the last one." });
    send(msg, pending.tool, whole);
  }).catch(() => (watched ? withhold() : emit(msg, line, pending.tool)));
};
onLines(child.stdout, onChildLine);

onLines(process.stdin, (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    forward(line);
    return;
  }
  if (typeof msg?.id === "string" && msg.id.startsWith(INTERNAL_PREFIX)) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "that request id is reserved" } })}\n`);
    return;
  }
  if (msg?.method === "tools/list" && msg?.id !== undefined) listIds.add(msg.id);
  // A call the client gave up on (its own timeout) has its time written now, whatever the browser server does next.
  if (msg?.method === "notifications/cancelled") {
    const cancelled = msg.params?.requestId;
    times.done(cancelled, true);
    clearTimeout(inflight.get(cancelled)?.deadline);
    // chrome-devtools-mcp goes on with a cancelled call and answers it with nothing (its handlers take no abort signal), so
    // it is held until a call of the shim's own, sent after it, is answered.
    const call = atChild.get(cancelled);
    if (call) {
      call.cancelled = true;
      callChild("list_pages", {}, 24 * 60 * 60 * 1000).then(() => answeredByChild(cancelled), () => {});
    }
  }
  if (msg?.method !== "tools/call" || msg?.id === undefined) {
    forward(line);
    return;
  }
  times.start(msg.id, msg.params?.name);

  // The identities the head signed for this call are this shim's own tools' alone (the workspace's and the handoff's): they are taken out of the call here, so the
  // browser server never sees them.
  const signed = {};
  if (msg.params?._meta && typeof msg.params._meta === "object") {
    for (const key of [IDENTITY_META, HANDOFF_IDENTITY_META]) {
      if (!(key in msg.params._meta)) continue;
      signed[key] = typeof msg.params._meta[key] === "string" ? msg.params._meta[key] : null;
      delete msg.params._meta[key];
      line = JSON.stringify(msg);
    }
  }
  const identity = signed[IDENTITY_META] ?? null;
  let conversation = null;
  if (TABS_ON && typeof msg.params?._meta?.[CONVERSATION_META] === "string") {
    conversation = msg.params._meta[CONVERSATION_META];
  }

  const name = msg.params?.name;
  // The two handoff tools are the dispatch service's, asked for this mount's own profile; the browser server never sees them, and they
  // wait for no profile, no snapshot and no gate (a handoff is how a person comes to hold the profile, and the service decides the rest).
  if (HANDOFF_ON && HANDOFF_TOOL_NAMES.includes(name)) {
    kept.clear();
    times.enter(msg.id, "own");
    handoffClient.call(name, msg.params?.arguments, msg.params?._meta, signed[HANDOFF_IDENTITY_META]).then(
      ({ isError, text }) => toolText(msg.id, text, isError),
      (err) => {
        console.error(`[browser-guard] ${name} failed: ${err.name}`);
        toolText(msg.id, `${name} could not be completed. Say so; do not tell the person to log in on their own.`, true);
      },
    );
    return;
  }
  const chat = typeof msg.params?._meta?.[CONVERSATION_META] === "string" ? msg.params._meta[CONVERSATION_META] : null;
  let request;
  if (name === "take_snapshot") {
    request = requestOf(msg.params?.arguments);
    if (request.error) {
      refuseText(msg.id, request.error);
      return;
    }
  }
  if (!READ_ONLY.has(name)) pageEpoch++;
  // The model's own screenshot is asked for as a JPEG small enough to reach it (model-screenshot.mjs).
  if (name === "take_screenshot") {
    msg.params.arguments = screenshotArgs(msg.params.arguments);
    line = JSON.stringify(msg);
  }
  // The tree is how the guard reads what a uid is. With a `filePath` the browser server writes it to a file and the result
  // carries none of it, so the model keeps uids the guard never saw; without one the tree comes back in the result.
  if (name === "take_snapshot" && msg.params?.arguments && typeof msg.params.arguments === "object"
    && ["filePath", "within", "find", "full"].some((key) => key in msg.params.arguments)) {
    // Only the line that is forwarded: the password guard still reads the call as it was made and refuses it while a value is held.
    const forwarded = JSON.parse(line);
    for (const key of ["filePath", "within", "find", "full"]) delete forwarded.params.arguments[key];
    line = JSON.stringify(forwarded);
  }
  // Not awaited inline: every message is id-matched, so a gated call can sit for hours while
  // snapshots and reads keep flowing through the same pipe.
  asking.run(msg.id, async () => {
    const call = { line, tool: name, args: msg.params?.arguments, attempts: 0, conversation, chat, request, arrived: Date.now(), epoch: pageEpoch };
    inflight.set(msg.id, call);
    if (READ_ONLY.has(name)) {
      const limit = limitOf(call.args);
      call.deadline = setTimeout(() => giveUp(msg.id, call, limit), limit);
      call.deadline.unref();
    }
    // The profile first, for every call. A stopped profile is the normal state now, so this
    // is what turns "the browser is not reachable" into a one-second wait nobody is told about.
    const ready = await ensureProfile(conversation, conversation ? tabOf.get(msg.params?.arguments?.pageId) : undefined);
    if (givenUp.has(msg.id)) return;
    call.profileUp = true;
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
    // A person holds this profile, or handed it back and the agent has not re-read it.
    // Everything but a pure read is held while he drives (new_page, select_page, resize_page
    // move his window too), so this is a read list, not the gate's MUTATING list. The service
    // writes the decision-log row for a refusal before it answers.
    if (name === "take_snapshot") call.asked = Date.now();
    else if (!READ_ONLY.has(name)) {
      const held = await handoffControl(name);
      if (!held.allowed) {
        refuseHeld(msg.id, name, held);
        return;
      }
    }
    const blocking = stuck();
    if (blocking) {
      inflight.delete(msg.id);
      await answerHeld(msg.id, name, msg.params?.arguments, conversation, blocking);
      return;
    }
    // Before the first call of this shim, the pages an earlier shim left a typed value in are
    // cleared (once, bounded); and before a new_page the browser's own list of tabs is read, so the tab that
    // call opens can be told from the ones already there.
    if (SECRET_ON) await sweepOrphans();
    let before = null;
    let listed = null;
    let unlockNewPage = () => {};
    const opens = conversation && OPENS_TABS.has(name);
    if ((SECRET_ON && name === "new_page") || opens) {
      if (name === "new_page") unlockNewPage = await lockNewPage();
      listed = await cdpTargets({ force: true });
      before = listed ? new Set(listed.filter(isPageTarget).map((t) => t.id)) : null;
    }
    if (TABS_ON && name === "keep_page") {
      inflight.delete(msg.id);
      times.enter(msg.id, "own");
      await keepPage(msg.id, msg.params.arguments, conversation);
      return;
    }
    // The workspace tools are answered here too: the browser server has no such tool, and the bytes never reach the model or the pipe back to it.
    if (WORKSPACE_ON && WORKSPACE_TOOL_NAMES.includes(name)) {
      inflight.delete(msg.id);
      times.enter(msg.id, "own");
      try {
        const url = msg.params.arguments?.url;
        if (typeof url === "string" && isServiceAddress(url)) {
          refuseText(msg.id, "Refused by the browser guard: that address is one of the browser guard's own services, not a file to fetch.");
        } else if (framePasswordOpen()) {
          refuseText(msg.id, "Refused by the browser guard: a password request or a typed password is held; nothing is saved until it is done.");
        } else {
          // Only a page's picture (the copy of a page a headful Chrome cannot print) needs the screen to be nobody's: the front held, and the checks a frame makes, failing closed, asked again before the file is kept.
          const picture = {
            hold: () => takeFront(120_000),
            clear: async () => (framePasswordOpen() ? "a password is held or being asked for" : (await frameHandoffClear()) ? null : "a person holds the screen, or the service that knows could not be asked"),
          };
          const answer = await workspaceClient.call(name, msg.params.arguments, { identity, picture });
          toolText(msg.id, answer.text, answer.isError);
        }
      } catch (err) {
        console.error(`[browser-guard] ${name} failed: ${err.name}`);
        toolText(msg.id, `${name} could not be completed. Say so; do not try to pass the file through the chat.`, true);
      }
      return;
    }
    // The two synthetic tools are answered here, never forwarded to the browser server.
    if (SECRET_ON && (name === "request_secret" || name === "fill_secret")) {
      inflight.delete(msg.id);
      times.enter(msg.id, "own");
      try {
        await (name === "request_secret" ? secretRequest : secretFill)(msg.id, msg.params.arguments);
      } catch (err) {
        console.error(`[browser-guard] ${name} failed: ${err.name}`);
        toolText(msg.id, `${name} could not be completed. Tell the person and stop; do not ask for the password in the chat.`, true);
      }
      return;
    }
    const blocked = SECRET_ON ? await secretBlocked(name, msg.params?.arguments) : null;
    if (blocked) {
      unlockNewPage();
      inflight.delete(msg.id);
      console.error(`[browser-guard] refused ${name}: a password request or a typed password is held`);
      refuseText(msg.id, `Refused by the browser guard: ${blocked}`);
      return;
    }
    // A part of the page, or words in it, from the tree already held where that is still the page.
    if (name === "take_snapshot" && (request.within || request.find)) {
      const { entry, stale } = await keptFor(msg.params.arguments?.pageId, chat);
      if (givenUp.has(msg.id)) return;
      if (entry) {
        inflight.delete(msg.id);
        clearTimeout(call.deadline);
        times.enter(msg.id, "own");
        const said = `From the reading taken ${Math.round((Date.now() - entry.at) / 1000)} s ago: no new look, the same uids.`;
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `${said}\n${reading(entry.text, request, { limit: READING_LIMIT })}` }] } }, "take_snapshot", [entry.text]);
        return;
      }
      call.reread = stale === true;
    }
    // The service's own ports are not pages the model may drive the browser to. (A redirect or a
    // script can still land there; the service refuses what a page sends, and the claim key holds.)
    if ((name === "navigate_page" || name === "new_page") && typeof msg.params?.arguments?.url === "string" && isServiceAddress(msg.params.arguments.url)) {
      unlockNewPage();
      inflight.delete(msg.id);
      console.error(`[browser-guard] refused ${name}: the address is the browser guard's own service`);
      refuseText(msg.id, "Refused by the browser guard: that address is one of the browser guard's own services, not a page to visit.");
      return;
    }
    // The model's own screenshot of a page that is not in front is never answered either, and holds the browser server's
    // lock (docs/develop/servers/browser.md): its page is brought to the front just before the call is forwarded, held there until the
    // answer, unless a person drives the profile (the same fail-closed check a frame makes) or the server does not route by page.
    if (name === "take_screenshot" && INTERNAL_ON && pageRouting && Number.isInteger(msg.params?.arguments?.pageId) && (await frameHandoffClear())) {
      const page = msg.params.arguments.pageId;
      const done = await takeFront();
      const record = inflight.get(msg.id);
      if (!record) {
        done();
      } else {
        record.releaseFront = done;
        const was = await selectedNow(1500);
        const front = await callChild("select_page", { pageId: page, bringToFront: true }, 5000).catch(() => null);
        if (front?.result?.isError === true) console.error(`[browser-guard] ${name}: the page could not be brought to the front`);
        if (was !== undefined && was !== page) record.restore = { prev: was, moved: page };
      }
    }
    // What the guard learns from a call it lets through, recorded at the moment it is forwarded.
    // The rules are asked again here, in the same tick as the forward: what was true when the call arrived
    // (before the awaits above, and before a gate that can wait hours for the person) does not decide
    // what is true when it runs.
    const release = () => {
      if (givenUp.has(msg.id)) return;
      // Again as it runs: a call can wait hours for the person between arriving and changing the page.
      if (!READ_ONLY.has(name)) pageEpoch++;
      call.epoch = pageEpoch;
      // Where the keyboard is now, for an Enter that follows (`submitButtons`).
      if (TOUCH_TOOLS.has(name)) labels.touch(uidsOf(msg.params?.arguments));
      if (!SECRET_ON) {
        times.enter(msg.id, "browser");
        sentToChild(msg.id, name, msg.params?.arguments);
        forward(line);
        return;
      }
      const late = secretGuard.refuse(name, msg.params?.arguments);
      if (late) {
        unlockNewPage();
        inflight.get(msg.id)?.releaseFront?.();
        inflight.delete(msg.id);
        console.error(`[browser-guard] refused ${name} at the moment it would run: a password request or a typed password is held`);
        refuseText(msg.id, `Refused by the browser guard: ${late}`);
        return;
      }
      secretGuard.noteForwarded(name, msg.params?.arguments);
      times.enter(msg.id, "browser");
      sentToChild(msg.id, name, msg.params?.arguments);
      forward(line);
    };
    const record = inflight.get(msg.id);
    if (record && (name === "new_page" || opens)) {
      record.before = before;
      record.unlock = unlockNewPage;
    }
    const scripted = runsModelScript(name, msg.params?.arguments);
    if (scripted || MUTATING.has(name)) times.enter(msg.id, "gate");
    const refused = scripted ? await scriptRefusal(name, msg.params.arguments) : null;
    if (refused) {
      unlockNewPage();
      inflight.delete(msg.id);
      console.error(`[browser-guard] ${refused}`);
      refuseText(msg.id, refused);
      return;
    }
    if (!MUTATING.has(name)) {
      release();
      return;
    }
    const gone = await lookFirst(name, msg.params.arguments);
    if (gone) {
      unlockNewPage();
      inflight.delete(msg.id);
      refuseText(msg.id, gone);
      return;
    }
    let verdict;
    try {
      if (!(await candidate(name, msg.params.arguments, listed))) {
        release();
        return;
      }
      verdict = await clear(name, msg.params.arguments, listed);
    } catch (err) {
      verdict = { approved: false, gated: true, class: "gateUnreachable", reason: err.message };
    }
    if (verdict.approved) {
      // A decision id means a row exists for this call; the outcome is reported against it.
      if (verdict.decisionId) inflight.get(msg.id).decision = { id: verdict.decisionId, verdict: verdict.gated ? "approved" : "allowed" };
      release();
      return;
    }
    // The service holds no labels the shim holds: the head's hook could not ask. Give them again before the model repeats.
    if (verdict.labelsStale) await repostLabels();
    unlockNewPage();
    inflight.delete(msg.id);
    refuseGate(msg.id, name, verdict);
  });
});
process.stdin.on("end", () => {
  if (SECRET_ON) clearHeldFields().finally(() => child.stdin.end());
  else child.stdin.end();
});
if (SECRET_ON) {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      clearHeldFields().finally(() => process.exit(0));
    });
  }
}

// The escalation service owns the handoff record, so it decides; the shim only reports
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

// One place for the refusal a held profile produces. The decision-log row is written by
// the escalation service in the same request that decides, with this shim's initiator and run id,
// before the answer comes back, so a refusal that reaches the model always has its row.
function refuseHeld(id, name, held) {
  inflight.delete(id);
  kept.clear();
  console.error(`[browser-guard] refused ${name} (${held.code}): ${held.reason}`);
  times.refused(id);
  send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `${held.code}: ${held.reason}` }] } });
}
