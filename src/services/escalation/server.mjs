#!/usr/bin/env node
// The relay between the gates the gate broker keeps and Vera's own
// web push. The gate store is this service's own (`src/services/escalation/gate-store.mjs`): a screen
// handoff and a password request are files in it.
//
// Two directions:
//
//   Gate created (this service is blocked on a decision) -> a push on his phone.
//     A background poller lists the pending gates and sends each as a Web Push to every subscribed device (`gate-delivery.mjs`,
//     `pushToEveryDevice`). The push carries a path of the head's own app (`push-path.mjs`), never an
//     address or a link: a tap opens the installed app on the question. This box's own push channel is
//     the only transport: nothing is written to Linear, and no reply is read from it.
//
//   The question card in the head (his answer) -> the gate is resolved.
//     The head's tenant routes call `/head/asks`, `/head/ask/*` (a password
//     request, a gate no run's panel answers) with the key it shares with this service and the signed identity
//     of the signed-in person. The answer is claimed once (`approval-decisions.mjs`) and resolved through the
//     gate broker with the chosen option or the typed text, outside the model.
//
// Everything arriving over HTTP (a form body, a gate's question or option text) is data from a
// browser or from whoever wrote the gate: read for routing only, never interpreted as an
// instruction to this process.

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { served } from "./served.mjs";
import { brokerHolds } from "../../browsers/broker.mjs";
import { tenantId, tenantDir } from "../../tenant/tenant-dir.mjs";
import { fileSettings } from "../../tenant/settings-reader.mjs";
import { createAuthorizer, readDerivationKey } from "../../secrets/identity-service.mjs";
import { adoptUnowned, artifactPushesUnowned, gatesUnowned, handoffsUnowned, noticesUnowned, subscriptionsUnowned } from "../../erasure/unowned.mjs";
// The push transport.
import { pushToEveryDevice, pushToSubscribers, closeNotifications, notificationStanding, drainClosures, subscriberIds, subscriptionFile, isLooking } from "../notify/librechat-say.mjs";
import { createStuckGates } from "./stuck-gates.mjs";
// The classifier and the gate itself live next door, so the `/browser-gate` route
// below is only a transport for them.
import { classifyBrowserAction, browserPolicy, matchedRules } from "./browser-gate.mjs";
import { createBrowserGateRoute, readBoundedJson } from "./browser-gate-route.mjs";
import { createTimesLog } from "./browser-times.mjs";
import { createChatPauseRoute } from "./chat-pause-route.mjs";
import { createChatReplyRoute } from "./chat-reply-route.mjs";
import { createConnectionRoute } from "./connection-route.mjs";
import { createInitiativeRoute } from "./initiative-route.mjs";
// The screen handoffs live in their own file; the only thing this
// process does for it is close the handoffs nothing supports any more, on the same cadence it
// already polls gates on. `pollGates` below needs no change for it: a handoff's gate is
// delivered and resolved through the exact same generic path.
import { artifactsLedger, createArtifactsWatch } from "./artifacts-watch.mjs";
import { createErasureRoute } from "../../erasure/route.mjs";
import { erasedSet } from "../../erasure/erased.mjs";
import { eraseEscalationPerson, escalationRemaining } from "./erase.mjs";
import { escalationExporters } from "./export.mjs";
import { STATE_DIR as HANDOFF_STATE_DIR, listRecords as listHandoffRecords, profileFile as handoffFile } from "./handoff-lock.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { reapHandoffs, requestHandoff, listOpenHandoffs, openHandoffHolds, hasOpenHandoffIn, isHandoffOpen, openHandoffOn, openHandoffOfGate, handoffPathFor, handoffNoticeOf, endHandoff, tenantLocale, tenantText, tenantPushTitle, tenantFeature, tenantGateTtl, tenantArtifactsDir, servedTenant } from "./handoff.mjs";
import { decideGate } from "./approval-decisions.mjs";
import { createMachineAsks } from "./machine-ask.mjs";
import { typedSecrets } from "../../secrets/secret-schema.mjs";
import { createMachineNotify } from "./machine-notify.mjs";
import { createShareNotify } from "./share-notify.mjs";
import { deliverNotices } from "./notices.mjs";
import { browserControl, profileForCdpPort } from "./handoff-control.mjs";
import { createScreenRoute } from "./screen-route.mjs";
import { createHandoffTools } from "./handoff-tools.mjs";
import { createHandoffMcp } from "./handoff-mcp.mjs";
import { createScreenFit } from "./screen-fit.mjs";
import { createDecisionLog } from "./decision-log.mjs";
import { createChallengeLog } from "./challenge-count.mjs";
import { createSecretStore } from "./secret-store.mjs";
import { createSecretRoute } from "./secret-route.mjs";
import { profileRecipient } from "./profile-recipient.mjs";
import { createGateNotifier } from "./secret-notify.mjs";
import { createGateDelivery } from "./gate-delivery.mjs";
import { createHeadAsks } from "./head-ask-route.mjs";
import { createAsksFeed, dirSignature } from "./asks-feed.mjs";
import { appPath } from "../../shared/push-path.mjs";
import { closedAtOnLoad, gatesDueForClose, closeGates } from "./gate-close.mjs";
import { BROWSER_GATE_KEY_HEADER, browserGateKeyFile, defaultStateDir, readBrowserGateKey, browserGateKeyMatches } from "../../secrets/browser-gate-key.mjs";

// What the browser guard remembers between calls (a one-shot approval from the
// chat, a decline, the questions asked in the chat) lives in `browser-gate-route.mjs` and `call-binding.mjs`.
// One decision log for the gate and for the password requests: both append to it.
const decisionLog = createDecisionLog();
const timesLog = createTimesLog({ log: (line) => log(line) });
// The tenant the identity checks read: loaded afresh (an access change shows without a restart), the last good one when the
// file cannot be read (a half-written render must not leave the service without its access rules), null with none.
const currentTenant = fileSettings(tenantDir).current;
// What a browser must not be stopped under (an open question, a password asked for or held) is told to the browser broker, which owns the idle stop.
const brokerPins = brokerHolds({
  headers: () => {
    const key = readBrowserGateKey(process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenantId())));
    return key ? { [BROWSER_GATE_KEY_HEADER]: key } : {};
  },
  log: (line) => log(line),
});
const browserGate = createBrowserGateRoute({
  holds: brokerPins,
  classify: classifyBrowserAction,
  matchedRules,
  audit: decisionLog,
  challenges: createChallengeLog(),
  // The question is in the chat, so the chat's own routing: a phone is held behind an active desktop.
  push: pushToSubscribers,
  // The card's answer closes the question's notification on every device (several users: the asked user's alone).
  close: (tags, opts) => closeNotifications({ tags, ...opts }),
  tenant: currentTenant,
  locale: tenantLocale,
  log: (line) => log(line),
  text: tenantText,
});
const chatPause = createChatPauseRoute({
  push: pushToSubscribers,
  close: (tags, opts) => closeNotifications({ tags, ...opts }),
  announced: browserGate.announced,
  locale: tenantLocale,
  gates: () => gateBroker,
  log: (line) => log(line),
});
const chatReply = createChatReplyRoute({
  push: pushToSubscribers,
  handedOver: hasOpenHandoffIn,
  locale: tenantLocale,
  log: (line) => log(line),
});
const secretStore = createSecretStore({ audit: decisionLog, log, holds: brokerPins });

// The key the head presents on the two chat routes (`browser-gate-key.mjs`). Read on each request, so a
// render that creates it after this service started is picked up; a missing file refuses both routes.
const gateKeyFile = () => process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenantId()));

const HOST = "127.0.0.1";
// Overridable so a test or a one-off manual run can start its own instance without touching
// the live `escalation` service, which stays bound to 8321.
// `ESCALATION_PORT=0` asks for any free port (a test's server); `PORT` is then the number the kernel gave, set once the server listens.
let PORT = process.env.ESCALATION_PORT === "0" ? 0 : Number(process.env.ESCALATION_PORT) || 8321;
// Gate polling is a plain trade of freshness against gate broker calls.
const POLL_INTERVAL_MS = 7000;
// A gate's notification is closed when the gate is answered. A pushed gate older than this
// has no notification left to close (a phone drops one after its own ageing), so it is not chased.
const GATE_CLOSE_WINDOW_MS = 24 * 60 * 60 * 1000;

const STATE_DIR = join(homedir(), ".local/state/agent-escalation");
const initiative = createInitiativeRoute({ push: pushToEveryDevice, looking: isLooking, locale: tenantLocale });
const connection = createConnectionRoute({
  push: pushToSubscribers,
  close: (tags, to) => closeNotifications({ tags, ...to }),
  locale: tenantLocale,
  statePath: join(STATE_DIR, "sign-ins.json"),
  log: (line) => log(line),
});
const STATE_FILE = join(STATE_DIR, "state.json");


function log(...args) {
  process.stdout.write(`[${new Date().toISOString()}] ${args.join(" ")}\n`);
}

// --- state: which gates were delivered, persisted so a restart does not push them again ------
//
// A gate has no field of its own saying it was pushed (see the real shape the gate broker's
// `list()` returns: id, runId, kind, question, options, status, resolution). The mapping only
// exists here, so it has to survive a restart. `decisionId` is the field that says "delivered" (it named a link
// file when a link was minted; it is `head` now, `gate-delivery.mjs`).
//
// A record without a `decisionId` was never pushed, so a gate still pending under one is delivered now.

function loadState() {
  if (!existsSync(STATE_FILE)) return { postedGates: {} };
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    const postedGates = {};
    for (const [gateId, rec] of Object.entries(parsed.postedGates ?? {})) {
      const closedAt = closedAtOnLoad(rec, Date.now(), GATE_CLOSE_WINDOW_MS);
      postedGates[gateId] = {
        runId: rec.runId,
        postedAt: rec.postedAt,
        ...(rec.decisionId ? { decisionId: rec.decisionId } : {}),
        ...(rec.tag ? { tag: rec.tag } : {}),
        ...(rec.silent ? { silent: true } : {}),
        ...(rec.resolvedAt ? { resolvedAt: rec.resolvedAt } : {}),
        ...(rec.resolvedKey ? { resolvedKey: rec.resolvedKey } : {}),
        ...(rec.resolvedBy ? { resolvedBy: rec.resolvedBy } : {}),
        ...(closedAt ? { closedAt } : {}),
        ...(rec.userId ? { userId: rec.userId } : {}),
      };
    }
    return { postedGates };
  } catch (e) {
    log("state file unreadable, starting empty:", e.message);
    return { postedGates: {} };
  }
}
function saveState() {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
const state = loadState(); // postedGates: gateId -> {runId, decisionId, postedAt, tag?, resolvedAt?, closedAt?}

// --- the gate broker ---------------------------------------------------------------------------
//
// The same store `handoff.mjs` resolves (`served.mjs`). The store is one directory of files, so listing every
// pending gate is one call and an answer is one exclusive create (`harness-local/gate-broker.mjs`).

const { gateBroker, browserProfiles } = served();

// Before the first pass reads them: what an earlier release left naming nobody is the owner's from here (`../../erasure/unowned.mjs`).
adoptUnowned({
  tenant: currentTenant(),
  log,
  passes: [
    ...(typeof gateBroker.dir === "function" ? [["questions", (owner) => gatesUnowned(gateBroker.dir(), owner)], ["notices", (owner) => noticesUnowned(gateBroker.dir(), owner)]] : []),
    ["handoffs", (owner) => handoffsUnowned(HANDOFF_STATE_DIR, owner)],
    ["artifact pushes", (owner) => artifactPushesUnowned(join(STATE_DIR, "artifacts-pushed.json"), owner)],
    ["push subscriptions", (owner) => subscriptionsUnowned(subscriptionFile(), owner)],
  ],
});


// A gate somebody else already answered throws: the caller's claim (`approval-decisions.mjs`) maps that to "already answered".
async function gateResolve(gateId, resolution, answer) {
  await gateBroker.resolve({ gateId, resolution, answer });
}

// The gate as the head's routes need it, read fresh from the broker on every request: an answer
async function lookupGate({ gateId }) {
  const gate = (await gateBroker.list({ gateId })).gates[0];
  if (!gate) return null;
  return { status: gate.status, kind: gate.kind, question: gate.question, options: gate.options, ...(gate.form ? { form: gate.form } : {}) };
}

// --- delivery: the push a question is announced with ------------------------------------------

// One answer per gate. The in-flight set is memory only: a claim that outlived a crash would leave the gate unanswerable.
// Shared by every head answer (a run's panel and the question cards), so two taps cannot both resolve.
const answerClaims = new Set();

const deliverGate = createGateDelivery({
  push: pushToEveryDevice,
  persona: tenantPushTitle,
  locale: tenantLocale,
  // A password request is announced under its gate: the profile and site it is about are the service's own facts (`secret-store.mjs`).
  askOf: (gate) => secretStore.byGate(gate.id),
  handoffOf: (gate) => handoffNoticeOf(gate.id),
  browserPanel: () => tenantFeature("browserPanel"),
  expire: (gate, reason) => gateResolve(gate.id, `expired: ${reason}`),
  // A screen handoff opens the browser panel on the profile it hands over, with the screen control open.
  handoffPath: handoffPathFor,
});

// A connected machine's questions: gates of its person, closed when their window passes.
const machineAsks = createMachineAsks({
  gates: gateBroker,
  tenant: currentTenant,
  secretOf: (name) => {
    const entry = typedSecrets(currentTenant()?.secrets).get(name);
    return { type: entry?.type ?? null, class: entry?.class ?? null };
  },
  leaseQuestion: (machine, secret) => tenantText().s.leaseQuestion(machine, secret),
});

// A connected machine's notifications to its person.
const machineNotify = createMachineNotify({ push: pushToEveryDevice, words: () => notificationsIn(tenantLocale()) });
// A person added by name to a project or a shared chat.
const shareNotify = createShareNotify({ push: pushToEveryDevice, words: () => notificationsIn(tenantLocale()) });

// The questions the head answers in its own cards: a password request, and a gate of the store.
const headAsks = createHeadAsks({
  tenant: currentTenant,
  secrets: secretStore,
  listGates: async () => {
    return (await gateBroker.list({})).gates;
  },
  getGate: async (gateId) => {
    return (await gateBroker.list({ gateId })).gates[0] ?? null;
  },
  resolveGate: gateResolve,
  state,
  claims: answerClaims,
  save: saveState,
  log,
});
// The signal behind `GET /head/asks/stream`. A local gate store is a directory (a gate made or answered adds a file), so it is watched;
// any other store is listed on the interval. The secret store's requests are in this process: their ids and states are the rest of the signature.
const asksFeed = createAsksFeed({
  signature: async () => {
    const requests = secretStore.list().map((e) => `${e.gateId}:${e.status}`).join("\n");
    if (typeof gateBroker.dir === "function") return `${requests}\n--\n${dirSignature(gateBroker.dir)()}`;
    const listed = await gateBroker.list({});
    return `${requests}\n--\n${listed.gates.map((g) => `${g.id}:${g.status}`).join("\n")}`;
  },
  watchDir: () => (typeof gateBroker.dir === "function" ? gateBroker.dir() : null),
  pollMs: 500,
});
// Who is asking. The head signs the person into the request.
const authorizeHead = createAuthorizer({ // aud "escalation": the head's gate routes and its browser-question routes
  tenant: currentTenant,
  tenantId: tenantId(),
  aud: "escalation",
});

// The head's own routes ask for a screen with the shared key and the person's signed identity, and reach this
// service on loopback only; `/head/screen/*` is the one door to a handoff's websockify (`screen-route.mjs`).
const headKeyRefusal = (headers) => {
  const expected = readBrowserGateKey(gateKeyFile());
  if (!expected) return { status: 503, code: "no-key", reason: "this service has no head key, so it answers nobody" };
  if (!browserGateKeyMatches(headers[BROWSER_GATE_KEY_HEADER], expected)) return { status: 403, code: "forbidden", reason: "missing or wrong key" };
  return null;
};
// Full screen resizes the profile's desktop and Chrome window and puts them back (`screen-fit.mjs`); what it changed is on
// disk, so a restart finds it and restores whatever no open handoff holds.
const screenFit = createScreenFit({
  dir: join(STATE_DIR, "screen-fit"),
  cdpPortOf: async (profile) => {
    const listed = await browserProfiles.list();
    const found = listed?.profiles?.find((p) => p.name === profile);
    return found ? Number(new URL(found.cdpUrl).port) : null;
  },
  // A container browser's display is behind its front, not on this host: its harness hands the fit a driver.
  driverOf: async (profile) => (typeof browserProfiles.screenDriver === "function" ? browserProfiles.screenDriver(profile) : null),
  log,
});
const screenRoute = createScreenRoute({
  tenant: currentTenant,
  fit: screenFit,
  keyRefusal: headKeyRefusal,
  authorize: authorizeHead,
  openHandoffOn,
  isHandoffOpen,
  endHandoff,
  // A container browser's front asks the profile's own bearer of its screen.
  screenHeaders: async (profile) => (typeof browserProfiles.screenHeaders === "function" ? browserProfiles.screenHeaders(profile) : null),
  // "I am done" on a handoff Vera or a worker asked for is the answer to its own gate, claimed once with every other door.
  answerGate: async (record) => {
    const resolution = tenantText().s.handoffOptions[0];
    const posted = (state.postedGates[record.gateId] ??= { runId: record.runId ?? null, postedAt: new Date().toISOString() });
    const outcome = await decideGate({ gateId: record.gateId, record: posted, claims: answerClaims, resolve: () => gateResolve(record.gateId, resolution), save: saveState });
    if (outcome === "resolved") {
      closeGateNotifications([[record.gateId, posted]]).catch((e) => log("closing the answered gate's notification failed:", e.message));
    }
    return outcome;
  },
  log,
});
// The tools a voice, a browser mount, the panel and a connected machine's relay hand a screen over with (`handoff-mcp.mjs`): built here from this service's served tenant.
const handoffTools = createHandoffTools({
  tenant: () => currentTenant() ?? servedTenant(),
  browserProfiles: () => browserProfiles,
  requestHandoff,
  endHandoff,
  tenantFeature,
  tenantText,
  log,
});
const handoffMcp = createHandoffMcp({ tools: handoffTools, authorize: authorizeHead, keyFile: () => gateKeyFile(), log });
// A restart in the middle of a full screen: what the last run resized and no open handoff holds goes back now.
screenFit.restoreStale(isHandoffOpen).catch((e) => log("restoring resized screens at start failed:", e.message));

// --- poll pending gates, push the new ones ---------------------------------------------------

// gates that fail to deliver, kept for `/health` and `doctor`.
const stuckGates = createStuckGates();

// A pass can take longer than the 7 second interval whenever the box is loaded (a slow push
// service), and two overlapping passes both saw the same new gate before either
// had recorded it: the first gate posted after the earlier fix was delivered twice, three seconds
// apart. One pass at a time.
let polling = false;
async function pollGates() {
  if (polling) return;
  polling = true;
  try {
    await pollGatesOnce();
  } finally {
    polling = false;
  }
}

// A gate that has been answered (in the head) or has gone away
// (a run that ended, an expiry) no longer needs its notification: `gate-close.mjs` says which are
// due and sends the close, and the record keeps `closedAt` so it goes out once.
// An answered gate's notification is closed on the devices that took it (the sent ledger), and on no other.
const closeGateNotifications = (entries) => closeGates(entries, { close: (tags, opts) => closeNotifications({ tags, ...opts }), save: saveState, log });
const closeHandledGates = async (seen) => {
  const due = gatesDueForClose(state.postedGates, seen);
  if (due.length) await closeGateNotifications(due);
};

const unreadableSeen = new Set();
async function pollGatesOnce() {
  let gates;
  try {
    const listed = await gateBroker.list({ status: "pending" });
    ({ gates } = listed);
    // A damaged file is not a gate nobody wants: say so once per file, it needs a person.
    for (const name of listed.unreadable ?? []) {
      if (!unreadableSeen.has(name)) {
        unreadableSeen.add(name);
        log(`gate store: ${name} cannot be read and is skipped`);
      }
    }
  } catch (e) {
    // Nothing is judged from a listing that failed: `stuckGates` and the runs' records are only
    // pruned against a pass that saw every pending gate.
    log("gate-list failed:", e.message);
    return;
  }
  const seen = new Set();
  const closed = await machineAsks.expireDue(gates);
  for (const gate of gates) {
    if (closed.has(gate.id)) continue;
    seen.add(gate.id);
    const known = state.postedGates[gate.id];
    if (known?.decisionId || known?.resolvedAt) continue; // already delivered
    try {
      const outcome = await deliverGate(gate);
      // Read again after the await: a head answer that landed while this was delivering keeps its receipt.
      state.postedGates[gate.id] = { ...state.postedGates[gate.id], runId: gate.runId ?? null, decisionId: outcome.decisionId, postedAt: new Date().toISOString(), ...(outcome.tag ? { tag: outcome.tag } : {}), ...(outcome.silent ? { silent: true } : {}), ...(outcome.userId ? { userId: outcome.userId } : {}) };
      saveState();
      stuckGates.cleared(gate.id);
      if (!outcome.silent && !outcome.expired) await gateBroker.recordDelivery?.({ gateId: gate.id, surface: "push", ref: outcome.tag ?? null });
      log(`gate ${gate.id} -> push sent (${outcome.kind}${outcome.run ? ` ${outcome.run}` : ""})`);
    } catch (e) {
      // Logged when it starts and when the reason changes, not on every 7 second pass.
      if (stuckGates.failed(gate.id, e.message)) log(`failed to deliver gate ${gate.id}:`, e.message);
    }
  }
  stuckGates.prune(seen);
  await closeHandledGates(seen);
  // A notice left before notices carried a title is pushed under the product's name.
  if (typeof gateBroker.dir === "function") await deliverNotices(gateBroker.dir(), ({ id, userId, title, text }) => pushToEveryDevice({ from: title ?? tenantPushTitle(), text, path: "/c/new", tag: `notice:${id}` }, { userId })).catch((error) => log("notices not sent:", error.message));
}

// The store's own housekeeping (a gate nobody answered in two days is answered `expired`, one
// answered a week ago is removed), once an hour and once at start. A harness with no store has none.
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
async function pruneGates() {
  if (typeof gateBroker.prune !== "function") return;
  const done = await gateBroker.prune(tenantGateTtl());
  if (done.removed || done.expired) log(`gate store: ${done.expired} expired, ${done.removed} removed`);
}

// --- HTTP server ---------------------------------------------------------------------------

// control checks that threw and were allowed through; see the route below.
// `recent` is the last hour only, so one old fault does not fail `doctor` until the next restart.
const CONTROL_FAILURE_WINDOW_MS = 60 * 60 * 1000;
const controlFailureTimes = [];
const controlFailures = { count: 0, last: null, lastOkAt: null };
function controlFailureReport() {
  const cutoff = Date.now() - CONTROL_FAILURE_WINDOW_MS;
  while (controlFailureTimes.length && controlFailureTimes[0] < cutoff) controlFailureTimes.shift();
  return { ...controlFailures, recent: controlFailureTimes.length, windowMs: CONTROL_FAILURE_WINDOW_MS };
}

// A person who was erased is told of nothing again (`../../erasure/erased.mjs`).
const erased = erasedSet({ file: join(STATE_DIR, "erased-accounts.json"), key: () => readDerivationKey(tenantId()) });
const ARTIFACTS_LEDGER = join(STATE_DIR, "artifacts-pushed.json");
let artifactsWatch = null;
/** The running watcher's records, or the file's where artifacts are off. */
const artifacts = () => artifactsWatch ?? artifactsLedger(ARTIFACTS_LEDGER);
const gatePosts = {
  names: (userId) => Object.values(state.postedGates).filter((rec) => rec.userId === userId).length,
  forget(userId) {
    const theirs = Object.keys(state.postedGates).filter((id) => state.postedGates[id].userId === userId);
    for (const id of theirs) delete state.postedGates[id];
    if (theirs.length > 0) saveState();
    return theirs.length;
  },
};
const escalationStores = {
  gates: gateBroker,
  secrets: secretStore,
  handoffs: { list: listHandoffRecords, file: handoffFile },
  signIns: join(STATE_DIR, "sign-ins.json"),
  ledgers: [gatePosts, { names: (userId) => artifacts().names(userId), forget: (userId) => artifacts().forget(userId) }],
};
const erasureRoute = createErasureRoute({
  tenant: currentTenant,
  tenantId: tenantId(),
  erased,
  log: (line) => log(JSON.stringify(line)),
  erase: (person) => eraseEscalationPerson(escalationStores, person),
  remaining: (person) => escalationRemaining(escalationStores, person),
  exporters: escalationExporters({ gates: gateBroker }),
});

const server = createServer(async (req, res) => {
  // A person being erased: the signed erasure identity is the whole of it (`../../erasure/route.mjs`).
  if (await erasureRoute(req, res)) return;
  // Every /browser-gate route is for the shim, a Node process on this machine, never for a
  // page. The model drives a browser on this host and can run a fetch from a page that was
  // redirected here, so two cheap checks run before any route reads the request: a browser states
  // where a request comes from (an `Origin` on a POST, `Sec-Fetch-Site` on most fetches to a
  // loopback address), and a request for this service names it by its loopback address. Chrome
  // sends neither header for some spellings (`0.0.0.0`, an IPv4-mapped IPv6 address), which is why
  // the Host check exists: only `127.0.0.1:<port>` and `localhost:<port>` pass it, and the shim's
  // own fetch is the first of them. These are the cheap layer; the claim key is the one that holds.
  const hostOk = req.headers.host === `127.0.0.1:${PORT}` || req.headers.host === `localhost:${PORT}`;
  if ((String(req.url).startsWith("/browser-gate") || String(req.url).startsWith("/head/") || req.url === "/mcp" || String(req.url).startsWith("/handoff/") || String(req.url).startsWith("/chat-pause/") || String(req.url).startsWith("/chat-reply/") || String(req.url).startsWith("/connection/")) && (!hostOk || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined)) {
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: false, approved: false, reason: "this route is for the browser guard, not for a page" }));
    return;
  }
  if (req.url === "/health" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, trackedGates: Object.keys(state.postedGates).length, stuckGates: stuckGates.report(), openHandoffs: listOpenHandoffs(), secretRequests: secretStore.report(), browserControlFailures: controlFailureReport(), browserGateKey: readBrowserGateKey(gateKeyFile()) ? "present" : "missing: /browser-gate/preflight and /chat-decision refuse every request" }));
    return;
  }

  // The handoff tools (`request_handoff`, `end_handoff`, `list_browser_profiles`): a voice's `escalation` server at /mcp, a browser mount's and a machine's at /handoff/<profile>.
  if (await handoffMcp.handle(req, res)) return;

  // Whether a person holds the profile (a handoff is open) or handed it back and the
  // agent has not re-read the page. Asked by the browser shim before each mutating call; it
  // only ever adds a refusal, so a failure to answer is the shim's to treat as "no objection".
  if (req.url === "/browser-gate/control" && req.method === "POST") {
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ allowed: true, verified: false, reason: e.message }));
      return;
    }
    let verdict;
    try {
      verdict = await browserControl({ payload, profiles: browserProfiles, text: tenantText(), secretHolds: () => secretStore.openHolds() });
      controlFailures.lastOkAt = new Date().toISOString();
    } catch (e) {
      // Fail open (the check only adds refusals) but never quietly: a check that always throws
      // looks exactly like a person never driving. The count is in /health and `doctor` fails on it.
      controlFailures.count += 1;
      controlFailureTimes.push(Date.now());
      if (controlFailureTimes.length > 1000) controlFailureTimes.shift();
      controlFailures.last = { at: new Date().toISOString(), error: e.message };
      process.stderr.write(`[${new Date().toISOString()}] ERROR browser control check failed (allowing the call): ${e.stack || e.message}\n`);
      verdict = { allowed: true, verified: false };
    }
    if (verdict.allowed === false) {
      // The refusal gets its decision-log row, with the shim's initiator, before it is returned.
      try {
        verdict = { ...verdict, decisionId: browserGate.held(payload, verdict.code) };
      } catch (e) {
        log(`browser control: decision log write failed for a refusal (${e.message}); refusing anyway`);
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(verdict));
    return;
  }

  // The shim's pre-filter, so a benign click still works when this service is restarting while
  // a candidate action still fails closed. Same patterns, one source.
  if (req.url === "/browser-gate/policy" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(browserPolicy()));
    return;
  }

  // The browser guard's one call into this process. The shim that sits in front of
  // `chrome-devtools-mcp` runs inside the LibreChat container, where this repo does not exist, so
  // it posts the facts it has (the tool, its arguments, and the pages the profile currently has
  // open) and this side classifies and decides.
  //
  // Keeping the classifier here rather than in the shim is the point: one copy of the six
  // classes, in the file that also knows how to reach his phone.
  //
  // **It answers immediately and never blocks.** The first version awaited a gate, and the
  // measured result was the wrong shape: the MCP client gave up with `MCP error -32001: Request
  // timed out` after two minutes while the gate went on waiting six hours. Now a gated call is
  // approved only against a one-shot yes the chat recorded for that exact call (`chat-decision`
  // below), and refused on the spot otherwise. This route opens no question of its own.
  if (req.url === "/browser-gate" && req.method === "POST") {
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ approved: false, reason: e.message }));
      return;
    }
    const answer = await browserGate.decide(payload);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
    return;
  }

  // The chat's half, called by the head and not by the shim (`browser-guard/chat-approval-hook.mjs`
  // before a browser tool runs, the fork's resume path after the person answers the card). Same
  // loopback checks as every route here; they are JSON-only POSTs with the same bounded reader.
  // `/chat-pause/*` is the push of any question a chat paused on (`chat-pause-route.mjs`), `/chat-reply/ended` of a reply that ended
  // (`chat-reply-route.mjs`), `/connection/sign-in` of a sign-in that ended and `/connection/outside` of an app outside Vera (`connection-route.mjs`), `/initiative/urgent` of a matter that cannot wait (`initiative-route.mjs`): a signed person is enough for them, since they only ever reach that person's own devices.
  const chatRoutes = {
    "/browser-gate/preflight": browserGate.preflight,
    "/browser-gate/chat-decision": browserGate.chatDecision,
    "/chat-pause/asked": chatPause.asked,
    "/chat-pause/answered": chatPause.answered,
    "/chat-reply/ended": chatReply.ended,
    "/connection/sign-in": connection.signIn,
    "/connection/outside": connection.outside,
    "/initiative/urgent": initiative.urgent,
  };
  const chatRoute = Object.hasOwn(chatRoutes, req.url) ? chatRoutes[req.url] : null;
  if (chatRoute && req.method === "POST") {
    // The ids these routes carry are not secret (the model sees a tool-use id, a push carries the
    // conversation), so the head proves itself with the key it shares with this service.
    const expected = readBrowserGateKey(gateKeyFile());
    const refuse = (status, reason) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(req.url.endsWith("preflight") ? { decision: "deny", reason } : { ok: false, reason }));
    };
    if (!expected) return refuse(503, "this service has no browser-gate key, so it answers nobody");
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return refuse(403, "missing or wrong key");
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url.endsWith("preflight") ? { decision: "deny", reason: e.message } : { ok: false, reason: e.message }));
      return;
    }
    // Several users: the head also names whose question this is, signed (`x-vera-identity`, aud `escalation`).
    // A notice to the person about their own chats, accounts or rounds asks no capability: whoever has them is told, a browser or not.
    const open = ["/chat-", "/connection/", "/initiative/"].some((prefix) => req.url.startsWith(prefix));
    const checked = authorizeHead(req.headers, open ? undefined : "browser.use");
    if (!checked.ok) return refuse(checked.status, checked.reason);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await chatRoute(payload, checked.caller)));
    return;
  }

  // The shim reports the element labels of the snapshot it just returned (or that a navigation voided
  // them), so a click is judged by what it clicks, before the tool runs as well as at the shim.
  if (req.url === "/browser-gate/snapshot" && req.method === "POST") {
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(browserGate.snapshot(payload)));
    return;
  }

  // The head hands a screen over and takes it back, for the signed-in person. Called by the head's
  // tenant route, never by the model: the same shared key as the chat routes above, checked before
  // the body is read.
  const headRoutes = {
    "/head/handoff/request": [handoffMcp.headRoutes.request, "browser.use"],
    "/head/handoff/machine": [handoffMcp.headRoutes.machine, "browser.use"],
    "/head/screen/status": [screenRoute.status, "browser.use"],
    "/head/screen/done": [screenRoute.done, "browser.use"],
    "/head/screen/fit": [screenRoute.fit, "browser.use"],
    "/head/screen/unfit": [screenRoute.unfit, "browser.use"],
    // A machine's question to its own person: no capability, the person is the one asked (`machine-ask.mjs`).
    "/head/ask/machine": [machineAsks.create, undefined],
    "/head/ask/machine/status": [machineAsks.read, undefined],
    "/head/ask/machine/close": [machineAsks.close, undefined],
    "/head/lease/machine": [machineAsks.lease, undefined],
    "/head/notify/machine": [machineNotify.send, undefined],
    // The person told is the one added: no capability (`share-notify.mjs`).
    "/head/notify/share": [shareNotify.send, undefined],
  };
  const [headRoute, headCapability] = headRoutes[req.url] ?? [];
  if (headRoute && req.method === "POST") {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const refusedKey = headKeyRefusal(req.headers);
    if (refusedKey) return reply(refusedKey.status, { ok: false, code: refusedKey.code, reason: refusedKey.reason });
    // The person, before the body is read: the same refusal as a gate that is not there for anyone who cannot be told who they are.
    let checked;
    try {
      checked = authorizeHead(req.headers, headCapability);
    } catch (e) {
      log(`head gate: identity could not be checked: ${e.message}`);
      return reply(503, { ok: false, code: "no-identity", reason: "this service cannot tell who is asking, so it answers nobody" });
    }
    if (!checked.ok) return reply(checked.status, { ok: false, code: checked.status === 401 ? "unauthorized" : "forbidden", reason: checked.status === 401 ? "the request names no valid account" : "this account cannot do that" });
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      return reply(e.status ?? 400, { ok: false, code: "invalid", reason: e.message });
    }
    try {
      const answer = await headRoute(payload, checked.caller);
      return reply(answer.status, answer.body);
    } catch (e) {
      log(`head gate failed: ${e.message}`);
      return reply(502, { ok: false, code: "broker", reason: "the gate could not be reached just now" });
    }
  }

  // The head's question cards. A push opens the app on a question; the card reads the open
  // questions of the signed-in person here and answers one: a password request (the value typed in the card is
  // handed to the secret store and to nothing else), or a gate no run's panel answers. The same shared key and
  // signed identity as the route above, checked before the body is read (`head-ask-route.mjs`).
  const askRoutes = {
    "/head/asks": { list: true },
    "/head/ask/secret": { cap: "browser.use", run: (payload, caller) => headAsks.submitSecret(payload, caller) },
    "/head/ask/secret/cancel": { cap: "browser.use", run: (payload, caller) => headAsks.cancelSecret(payload, caller) },
    "/head/ask/gate": { cap: "settings.write", own: true, run: (payload, caller, only) => headAsks.answerGate(payload, caller, only) },
  };
  // An open head learns that its questions changed from this stream, not from its next poll. It carries no question: the head
  // refetches its own list, which is scoped to the signed identity above, so one person's stream says nothing of another's.
  if (req.url === "/head/asks/stream" && req.method === "GET") {
    const refuse = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const expected = readBrowserGateKey(gateKeyFile());
    if (!expected) return refuse(503, { ok: false, code: "no-key", reason: "this service has no head key, so it answers nobody" });
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return refuse(403, { ok: false, code: "forbidden", reason: "missing or wrong key" });
    let checked;
    try {
      const passwords = authorizeHead(req.headers, "browser.use");
      // Anyone signed in may have a machine's question waiting, and the stream carries nothing.
      checked = passwords.ok ? passwords : authorizeHead(req.headers);
    } catch (e) {
      log(`head ask stream: identity could not be checked: ${e.message}`);
      return refuse(503, { ok: false, code: "no-identity", reason: "this service cannot tell who is asking, so it answers nobody" });
    }
    if (!checked.ok) return refuse(checked.status, { ok: false, code: checked.status === 401 ? "unauthorized" : "forbidden", reason: checked.status === 401 ? "the request names no valid account" : "this account has no questions to show" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write(": connected\n\n");
    const leave = asksFeed.subscribe(() => {
      if (!res.writableEnded) res.write("event: asks\ndata: {}\n\n");
    });
    const beat = setInterval(() => {
      if (!res.writableEnded) res.write(": keepalive\n\n");
    }, 15_000);
    beat.unref?.();
    const done = () => {
      clearInterval(beat);
      leave();
    };
    req.on("close", done);
    res.on("error", done);
    return;
  }
  const askRoute = Object.hasOwn(askRoutes, req.url) ? askRoutes[req.url] : null;
  if (askRoute && req.method === "POST") {
    const reply = (status, body) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const expected = readBrowserGateKey(gateKeyFile());
    if (!expected) return reply(503, { ok: false, code: "no-key", reason: "this service has no head key, so it answers nobody" });
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return reply(403, { ok: false, code: "forbidden", reason: "missing or wrong key" });
    let checked;
    /** A person without the route's capability may still answer what their own machine asked. */
    let machineOnly = false;
    try {
      checked = authorizeHead(req.headers, askRoute.cap);
      if (!checked.ok && askRoute.own) {
        checked = authorizeHead(req.headers);
        machineOnly = true;
      }
    } catch (e) {
      log(`head ask: identity could not be checked: ${e.message}`);
      return reply(503, { ok: false, code: "no-identity", reason: "this service cannot tell who is asking, so it answers nobody" });
    }
    if (!checked.ok) return reply(checked.status, { ok: false, code: checked.status === 401 ? "unauthorized" : "forbidden", reason: checked.status === 401 ? "the request names no valid account" : "this account cannot answer this question" });
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      return reply(e.status ?? 400, { ok: false, code: "invalid", reason: e.message });
    }
    try {
      const answer = askRoute.list
        ? await headAsks.list(checked.caller, { password: authorizeHead(req.headers, "browser.use").ok, gate: authorizeHead(req.headers, "settings.write").ok })
        : await askRoute.run(payload, checked.caller, { machineOnly });
      return reply(answer.status, answer.body);
    } catch (e) {
      // Never the body: a password request's value rides in it. The error's name and message are the service's own.
      log(`head ask failed (${e.name})`);
      return reply(502, { ok: false, code: "broker", reason: "the question could not be reached just now" });
    }
  }

  // The shim reports how a call it let through ended, so the decision log can show a
  // failure beside the decision that allowed it.
  if (req.url === "/browser-gate/outcome" && req.method === "POST") {
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(browserGate.outcome(payload)));
    return;
  }

  // The same key as the chat routes, checked before the body is read.
  const keyRefusal = () => {
    const expected = readBrowserGateKey(gateKeyFile());
    if (!expected) return [503, "this service has no browser-gate key, so it answers nobody"];
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return [403, "missing or wrong key"];
    return null;
  };

  // How long the phases of a call the shim answered took (`browser-times.mjs`). Best effort on both sides: nothing waits for it.
  if (req.url === "/browser-gate/times" && req.method === "POST") {
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: timesLog.record(payload) }));
    return;
  }

  // The shim saw a bot challenge in a tool result and asks for the screen handoff.
  if (req.url === "/browser-gate/challenge" && req.method === "POST") {
    const refused = keyRefusal();
    if (refused) {
      res.writeHead(refused[0], { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ raised: false, reason: refused[1] }));
      return;
    }
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ raised: false }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(await browserGate.challenge(payload)));
    return;
  }

  // A password the person types outside the chat. Loopback JSON from the shim only, like
  // the routes above. The value leaves this process in exactly one response, `claim`, to the shim
  // that asked; nothing here logs a body, and an error is reported by its name, never its text.
  const secretRoute = /^\/browser-gate\/secret\/(request|status|claim)$/.exec(req.url ?? "");
  if (secretRoute && req.method === "POST") {
    const refused = keyRefusal();
    if (refused) {
      res.writeHead(refused[0], { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: false, code: refused[0] === 403 ? "forbidden" : "no-key", reason: refused[1] }));
      return;
    }
    let payload = null;
    try {
      payload = await readBoundedJson(req);
    } catch (e) {
      res.writeHead(e.status ?? 400, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: false, code: "badRequest", reason: e.message }));
      return;
    }
    let answer;
    try {
      answer = await secretRoutes[secretRoute[1]](payload);
    } catch (e) {
      log(`secret ${secretRoute[1]} failed (${e.name})`);
      answer = { ok: false, code: "internal", reason: "the password request could not be handled" };
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(answer));
    return;
  }

  res.writeHead(404).end();
});

server.listen(PORT, HOST, () => {
  PORT = server.address().port;
  process.env.ESCALATION_PORT = String(PORT);
  log(`escalation gate relay listening on http://${HOST}:${PORT}`);
});

// The one WebSocket this service serves, a handoff's screen for the head's own session (`screen-route.mjs`). The same
// loopback-name and no-browser-headers checks as every `/head/` route run first, and a request for anything else is cut.
server.on("upgrade", (req, socket, head) => {
  const host = req.headers.host;
  if (!String(req.url).startsWith("/head/screen/") || (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`)) {
    socket.on("error", () => socket.destroy());
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  screenRoute.upgrade(req, socket, head);
});

const pollTimer = setInterval(() => {
  pollGates().catch((e) => log("pollGates crashed:", e.message));
}, POLL_INTERVAL_MS);
pollGates().catch((e) => log("initial pollGates crashed:", e.message));

const pruneTimer = setInterval(() => {
  pruneGates().catch((e) => log("pruneGates failed:", e.message));
}, PRUNE_INTERVAL_MS);
pruneGates().catch((e) => log("initial pruneGates failed:", e.message));

// Same cadence, same fire-and-forget shape: an open handoff whose deadline passed or whose
// requesting process is gone gets its browser exposure revoked within one tick, not only the
// next time some other process happens to ask for a new one (`handoff.mjs`'s own comment on
// `reapHandoffs` has what closes one and why).
const handoffReapTimer = setInterval(() => {
  reapHandoffs().catch((e) => log("reapHandoffs crashed:", e.message));
}, POLL_INTERVAL_MS);
reapHandoffs().catch((e) => log("initial reapHandoffs crashed:", e.message));

// The head cannot sign a push (the VAPID key stays on this side of the bind mount), so it
// leaves a request file when a device reports a notification handled or a conversation seen, and
// this sends the close to every device. Short cadence: the close is what the owner watches happen.
const CLOSE_DRAIN_MS = 2000;
// One drain at a time: a slow push service must not stack overlapping fan-outs.
let draining = false;
const closeTimer = setInterval(() => {
  if (draining) return;
  draining = true;
  drainClosures()
    .catch((e) => log("drainClosures crashed:", e.message))
    .finally(() => {
      draining = false;
    });
}, CLOSE_DRAIN_MS);

// A new artifact in the box's artifacts directory (written by the artifacts service) is pushed to his
// devices once, and its notification is closed when the artifact is. `features.artifacts` gates it,
// read once like the other switches: off, no timer and no state file.
const ARTIFACTS_POLL_MS = 15_000;
let artifactsTimer;
if (tenantFeature("artifacts")) {
  artifactsWatch = createArtifactsWatch({
    dir: tenantArtifactsDir(),
    statePath: ARTIFACTS_LEDGER,
    gone: (userId) => erased.has(userId),
    // The chat's own routing, as for a browser question: a phone is held behind an active desktop.
    // To the person the artifact is for (its manifest names them).
    push: (payload, { userId }) => pushToSubscribers(payload, { userId }),
    close: (tags, { userId }) => closeNotifications({ tags, userId }),
    standing: notificationStanding,
    // An artifact shared with everyone goes to every person that has a device, read from the file `pushToSubscribers` reads.
    subscribers: subscriberIds,
    teamsOn: () => tenantFeature("teams"),
    words: () => notificationsIn(tenantLocale()),
    log,
  });
  let watching = false;
  const watchOnce = () => {
    if (watching) return;
    watching = true;
    artifactsWatch.tick()
      .catch((e) => log("artifacts watch crashed:", e.message))
      .finally(() => {
        watching = false;
      });
  };
  artifactsTimer = setInterval(watchOnce, ARTIFACTS_POLL_MS);
  watchOnce();
  log(`watching ${tenantArtifactsDir()} for new artifacts`);
}

// The password requests (the shim's `request_secret`); the person answers in the head (`head-ask-route.mjs`).
const secretRoutes = createSecretRoute({
  store: secretStore,
  profileForPort: (port) => profileForCdpPort(browserProfiles, port),
  recipientOf: (profile) => profileRecipient(currentTenant(), profile),
  notifier: createGateNotifier({ gateBroker }),
  locale: tenantLocale,
  log,
});
const secretSweeper = setInterval(() => secretStore.sweep(), 15_000);
secretSweeper.unref();
// The broker keeps what pins a profile in memory only: say every open question and password again, with the time each has left, so a broker that restarted under one does not stop its browser.
const PIN_EVERY_MS = 60_000;
const pinRepeater = setInterval(() => {
  for (const h of [...browserGate.openHolds(), ...secretStore.openHolds(), ...openHandoffHolds(PIN_EVERY_MS)]) brokerPins.hold(h);
}, PIN_EVERY_MS);
pinRepeater.unref();

function shutdown() {
  screenRoute.close();
  clearInterval(secretSweeper);
  clearInterval(pollTimer);
  clearInterval(pruneTimer);
  clearInterval(handoffReapTimer);
  clearInterval(closeTimer);
  clearInterval(artifactsTimer);
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
