#!/usr/bin/env node
// hand the screen from Vera (or a worker) to the owner, inside the head, through
// a logged-in browser profile, at most one open handoff per profile.
//
// The transport is the one this service uses for a worker's question: create a gate of
// `kind: "handoff"`, through the gate broker adapter, and the escalation service's own poller (already live,
// `pollGates` in `server.mjs`) turns any pending gate into a push to the owner's phone (for a handoff, a path that opens the
// browser panel on the profile in control mode: `handoffPathFor`), then resolves it back when they answer. This
// file adds nothing to that transport; it only decides what question to ask (a login wall, a
// 2FA/one-time code, a CAPTCHA, or a confirmation it cannot give itself) and owns the one resource a plain confirmation
// gate does not: a live browser whose screen, a loopback websockify the record keeps the port of, the head shows to the
// signed-in person while it is open (`screen-route.mjs`). No address of it is ever minted or handed out.
//
// `escalationHealthy` is imported from `browser-gate.mjs` rather than duplicated.
// `gateBroker` is the gate broker adapter, the same one `secret-notify.mjs` calls into.
// `handoff`/`handoffEnd` come from the browser profiles adapter : this file shells out to nothing itself.
//
// **One open handoff per profile.** A profile has one display, one deadline and one control state (`HUMAN_HAS_CONTROL`), so a
// second handoff on it would tear the first one's screen down when it closed. Across profiles nothing is shared: each has a
// container, a screen and a record of its own (`by-profile/<profile>.json` under `~/.local/state/agent-handoff/`), and the
// check-and-write that opens one is guarded by a `flock`, atomic across every process on the box that can ask.
//
// A handoff nothing supports any more is closed, each logged with which reason fired:
//   - **expired**: `Date.now()` has passed the record's `deadline`.
//   - **owner gone**: the process that asked for it died before it could close it.
//   - **browser gone**: the profile's browser stopped, or its screen is shut.
//   - **answered**: its question was answered, or is gone, and nothing closed it (the process that waited was restarted).
// Either way the record is marked, never deleted (`status` moves to a terminal state, the `note` says why; `handoff-state.mjs`
// has the whole machine), evidence survives.
//
// Closing is proactive, not just lazy. `reapHandoffs()` is called on the escalation service's own poll cadence (`server.mjs`,
// already ticking every few seconds for `pollGates`). The check in `acquireSlot` is kept as a backstop for the case the
// escalation service itself is down.

import { askedOf } from "./handoff-state.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, dirname } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { served } from "./served.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";
import { chatStrings, escalationText } from "../../render/chat-strings.mjs";
import { notificationsIn } from "../notify/notifications.mjs";
import { pushTitle } from "../notify/librechat-say.mjs";
import { ownedBy, ownerUserIdOf, ownsRecord, recipientOf } from "../../tenant/scope.mjs";
import { escalationHealthy } from "./browser-gate.mjs";
import { HANDOFF_STATUS, isOpen, canTransition, ownerReplaced, ownerVisible, openHandoffs } from "./handoff-state.mjs";
import { redactLink } from "./handoff-link.mjs";
import { LOCK, STATE_DIR, listRecords, log, pidAlive, profileFile, readRecord, retireLegacyRecord, writeRecord } from "./handoff-lock.mjs";
import { appPath } from "../../shared/push-path.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const LOCK_FILE = join(dirname(THIS_FILE), "handoff-lock.mjs");
const execFileAsync = promisify(execFile);

// The gate store and the browser profiles `server.mjs` resolves too (`served.mjs`): a tenant with no browser answers a typed `NotEnabled` from every profile call, checked below wherever they are called.
const { gateBroker, browserProfiles } = served();

// The tenant-push route's own client.
const LIBRECHAT_SAY = join(dirname(THIS_FILE), "..", "notify", "librechat-say.mjs");

// Lazy, not module-scope, this file loads
// with no tenant configured (a test, CI) and only the two chat announcements below ever need the
// tenant's `locale` — everything else here (the gate broker, the browser profiles adapter,
// above) already resolves with no tenant object at all.
let cachedTenant = null;
function tenant() {
  return (cachedTenant ??= loadTenant(tenantDir()));
}

/** The escalation phrasebook for this tenant and what it calls its owner. `en` and no
 * name when the tenant cannot be loaded: a refusal that cannot be worded must still be said. */
export function tenantText() {
  try {
    return escalationText(tenant().locale?.default ?? "en", tenant().owner?.name);
  } catch {
    return escalationText("en");
  }
}

/** The tenant's locale for text a person reads outside the chat (the password form); `en`
 * when the tenant cannot be loaded, because a form that cannot be worded must still be shown. */
export function tenantLocale() {
  try {
    return tenant().locale?.default ?? "en";
  } catch {
    return "en";
  }
}

/** The title of a push this service sends: the tenant's persona name, `Vera` in the
 * tenant's language when it has none, and the English word when the tenant cannot be loaded. */
export function tenantPushTitle() {
  try {
    return pushTitle(tenant());
  } catch {
    return pushTitle(null);
  }
}

/** The tenant the service serves, for the identity checks. Throws when it cannot be loaded: a service that cannot tell who is asking refuses. */
export const servedTenant = () => tenant();

/** The tenant's `gates` settings (how long the gate store keeps a question); the schema's defaults
 * when the tenant cannot be loaded, because housekeeping must not stop for a settings file. */
export function tenantGateTtl() {
  try {
    const { pendingTtlHours, resolvedTtlDays } = tenant().gates;
    return { pendingTtlMs: pendingTtlHours * 3_600_000, resolvedTtlMs: resolvedTtlDays * 86_400_000 };
  } catch {
    return { pendingTtlMs: 48 * 3_600_000, resolvedTtlMs: 7 * 86_400_000 };
  }
}

/** Whether a `features.<name>` flag of this tenant is on (`features.browserPanel`, `artifacts`). Off when the
 * tenant cannot be loaded: a switch that cannot be read must not be assumed to be on. Read once per
 * process, like the rest of the tenant, so a change takes effect when this service restarts. */
export function tenantFeature(name) {
  try {
    return tenant().features?.[name] === true;
  } catch {
    return false;
  }
}

/** The tenant's artifacts directory (`artifacts.dir`), or the default when the tenant cannot be loaded. */
export function tenantArtifactsDir() {
  try {
    return artifactsDirFor(tenant());
  } catch {
    return artifactsDirFor(undefined);
  }
}

// Long enough that a real login-wall handoff (find the 2FA email, type a code) does not expire
// mid-task; short enough that a forgotten one does not sit open for hours. Well inside
// the browser-handoff unit's own `RuntimeMaxSec=3600`, so THIS expiry is always
// the one that fires first and the reason reported is always "no answer", never a unit teardown
// racing underneath with nothing attached to explain it.
const DEFAULT_TIMEOUT_MS = Number(process.env.HANDOFF_TIMEOUT_MS ?? 20 * 60 * 1000);
const POLL_INTERVAL_MS = 3000;
// How long a browser must stay gone, or a question stay answered, before the handoff is closed for it: a health probe that times out on a busy
// machine is not a stopped browser, and the handoff's own poller is given the time to see the answer first.
const GONE_GRACE_MS = 10_000;

/** The latest handoff record on a profile, whatever state it is in; null when it never had one. */
export function handoffRecordFor(profile) {
  return readHandoffRecord(profile).record;
}

/** The same record, and whether it could be read: a profile that never had one is `{ record: null, readable: true }`, a file that exists but cannot be read
 * (a permission error) or parsed (a corrupt file) is `{ record: null, readable: false }`. */
export function readHandoffRecord(profile) {
  let text;
  try {
    text = readFileSync(profileFile(profile), "utf8");
  } catch (e) {
    return { record: null, readable: e?.code === "ENOENT" };
  }
  try {
    return { record: JSON.parse(text), readable: true };
  } catch {
    return { record: null, readable: false };
  }
}

// A no-op once the record has moved on (superseded by a later request on the same profile, or already closed by
// whichever of `pollAndClose` / `reapHandoffs` got there first): never resurrects a record that
// something else has already replaced.
//
// A status change is applied only along the state machine (`canTransition`): a terminal record
// never moves, so a slow `pollAndClose` finishing after `endHandoff` or the reaper closed the
// record cannot overwrite what really happened. Reaching a terminal state also clears the record's
// `screen`, so the raw loopback port does not outlive the handoff.
export function updateRecord(profile, id, patch) {
  const cur = readRecord(profile);
  if (!cur || cur.id !== id) return;
  if (patch.status !== undefined && !canTransition(cur.status, patch.status)) return;
  const safe = typeof patch.note === "string" ? { ...patch, note: redactLink(patch.note) } : patch;
  writeRecord({ ...cur, ...safe, ...(patch.status !== undefined ? { screen: null } : {}) });
}

/** Whether the open handoff `record` was opened for the person `userId` (a record with no stamp is nobody's) and its screen is up: the one that person's own take-control attaches to. */
function openedFor(record, userId) {
  let served = null;
  try {
    served = tenant();
  } catch {
    // No tenant to say who the owner is: only an exact match of the two stamps attaches.
  }
  return Number.isInteger(record.screen?.port) && recipientOf(record.userId) !== null && recipientOf(record.userId) === recipientOf(userId);
}

/**
 * Takes the profile under `flock` (`handoff-lock.mjs`). Asynchronous: the child takes a moment to start, and this service answers its sockets (a screen
 * that is already open, the live stream) meanwhile.
 * @returns {Promise<{ ok: true, record: object } | { ok: false, held: object }>}
 */
async function runLocked(payload) {
  mkdirSync(STATE_DIR, { recursive: true });
  let out;
  try {
    ({ stdout: out } = await execFileAsync("flock", ["-x", "-w", "10", LOCK, process.execPath, LOCK_FILE, JSON.stringify(payload)], { encoding: "utf8", timeout: 15_000 }));
  } catch (e) {
    const stderr = String(e.stderr || "").trim();
    throw new Error(stderr || `handoff lock failed: ${String(e.message || e).slice(0, 200)}`);
  }
  const lastLine = out.trim().split("\n").filter(Boolean).pop();
  return JSON.parse(lastLine || "{}");
}

/**
 * What an asker is told when the profile is held by an open handoff: nothing is written either way. A person taking the screen of a handoff that was opened for them (by their agent, a voice, a
 * dispatch run or a connected machine's agent, or their own tap on another device) is attached to that handoff: it is theirs, so a second record and a second gate would only be refused by
 * the first.
 * @returns {{ ok: true, attached: object } | { ok: false, reason: string }}
 */
function heldAnswer(held, { requestedBy, userId }) {
  if (requestedBy === "person" && openedFor(held, userId)) return { ok: true, attached: held };
  // A profile two people may use: another person's handoff on it is not described to this one.
  if ((held.userId ?? null) !== (userId ?? null)) return { ok: false, reason: tenantText().s.slotBusy };
  return { ok: false, reason: tenantText().s.alreadyOpen(held.profile, held.requestedBy, held.deadline, held.reason) };
}

// Best-effort: a chat that is down must not turn a closed handoff into a thrown error, the
// same rule `sayQuietly` states for itself.
async function announce({ text, conversationId, userId = null, notification = null }) {
  try {
    const { sayQuietly } = await import(pathToFileURL(LIBRECHAT_SAY).href);
    /** The line stays in the chat; a push goes out only for a handoff that ended while something still waits for it. */
    const said = await sayQuietly({ text, from: "handoff", conversationId: conversationId ?? null, userId, push: notification !== null, ...(notification ? { notification } : {}) });
    if (!said?.ok) log(`chat announce failed: ${said?.error}`);
  } catch (e) {
    log(`chat announce threw: ${e.message}`);
  }
}

/**
 * The browser mount a profile is reached through, and its name as the browser panel shows it (the mount's title in the
 * tenant's language, the word "Chrome" dropped), found through the debugging port the host's own profile list gives it. No
 * mount and the profile's own name when the list, the tenant or a matching mount is missing: a line that cannot be worded
 * nicely is still said.
 */
async function profileMount(profile, { listProfiles, getTenant }) {
  try {
    const listed = await listProfiles();
    const found = listed?.enabled === false ? undefined : listed?.profiles?.find((p) => p.name === profile);
    if (!found) return { mount: null, label: profile };
    const port = Number(new URL(found.cdpUrl).port);
    const t = getTenant();
    const { profilesOf } = await import("../browser-live/live-server.mjs");
    const { isBrowserMount } = await import("../../../guard/gated-tools.mjs");
    const mount = profilesOf(t, isBrowserMount).find((p) => p.port === port);
    return { mount: mount?.name ?? null, label: mount?.label?.[t.locale?.default === "it" ? "it" : "en"] || profile };
  } catch {
    return { mount: null, label: profile };
  }
}

async function profileDisplayName(profile, deps) {
  return (await profileMount(profile, deps)).label;
}

/** The push for a handoff closed unanswered, with what is blocked; null for a screen the person took themselves, which nothing waits for. */
export async function blockedNotice({ profile, requestedBy, reason }, { listProfiles = () => browserProfiles.list(), getTenant = tenant } = {}) {
  if (requestedBy === "person") return null;
  const label = await profileDisplayName(profile, { listProfiles, getTenant });
  return notificationsIn(getTenant().locale.default).screenBlocked({ label, reason });
}

/** What a handoff gate's push says: the browser it hands over, by the name the panel shows, and why. Null when no open handoff has that gate. */
export async function handoffNoticeOf(gateId) {
  const record = openHandoffOfGate(gateId);
  if (!record) return null;
  return { label: await profileDisplayName(record.profile, { listProfiles: () => browserProfiles.list(), getTenant: tenant }), reason: record.reason };
}

/**
 * The person handed the browser back on a handoff of a conversation: that conversation's next turn starts by itself,
 * instead of a line asking them to write. `requestedBy: "person"` (a take-control from the panel) resumes only
 * when the conversation's latest turn used the same browser, which the head decides. `true` when the head admitted the
 * turn; a worker never resumes this way (it resumes on the gate's answer), and a handoff with no conversation has none.
 * `deps` are test seams.
 */
export async function resumeAfterHandoff(
  { id, profile, requestedBy, conversationId, userId = null, answer = null, fallback = null },
  { listProfiles = () => browserProfiles.list(), getTenant = tenant, resume = null } = {},
) {
  if (!conversationId || (requestedBy !== "vera" && requestedBy !== "person")) return false;
  const { mount, label } = await profileMount(profile, { listProfiles, getTenant });
  if (requestedBy === "person" && !mount) return false;
  const ask = resume ?? (await import(pathToFileURL(LIBRECHAT_SAY).href)).resumeQuietly;
  const said = await ask({ conversationId, userId, handoffId: id, requestedBy, profile, mount, label, answer, fallback });
  if (!said?.ok) log(`handoff ${id}: resume failed: ${said?.error}`);
  else if (!said.result.resumed) log(`handoff ${id}: not resumed: ${said.result.reason ?? "no reason given"}`);
  return said?.ok === true && said.result.resumed === true;
}

/**
 * The chat line for a handoff whose window ended with no answer. One the person started
 * from the browser panel (`requestedBy: "person"`) is worded for the panel: the profile's display
 * name, and nothing said about a requester staying blocked, because the person was the requester.
 * A handoff Vera or a worker asked for keeps the wording that says whatever asked is blocked.
 * `deps` are test seams.
 */
export async function expiredLine(
  { profile, requestedBy },
  { listProfiles = () => browserProfiles.list(), getTenant = tenant } = {},
) {
  const strings = chatStrings(getTenant().locale.default);
  if (requestedBy !== "person") return strings.handoffExpired(profile);
  return strings.handoffExpired(await profileDisplayName(profile, { listProfiles, getTenant }), { byPerson: true });
}

// Polls the gate to resolution or expiry, then revokes the exposure and releases the lock
// either way: "closed by the run rather than by him remembering". Returned as a
// promise a blocking caller (`worker-handoff.mjs`) awaits directly, and a non-blocking one (the
// Vera's tool call) leaves running: the shape `escalation/server.mjs`'s `/browser-gate` route
// keeps for the same measured reason (an MCP client gives up on a held-open call long before six hours pass).
async function pollAndClose({ id, profile, gateId, deadline, conversationId, requestedBy, userId = null }) {
  /** The record moved on without this poller: the person's own "I'm done" (`endHandoff`) resumes the conversation. */
  const closedElsewhere = async (cur) => {
    if (cur?.id === id && cur.status === "closed" && requestedBy === "person" && cur.note === "closed by the person") {
      await resumeAfterHandoff({ id, profile, requestedBy, conversationId, userId });
    }
    return { resumed: false, blocked: true, reason: cur?.note ?? "closed elsewhere" };
  };
  const deadlineMs = Date.parse(deadline);
  while (Date.now() < deadlineMs) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    // Another process (the escalation service's reaper) may have already closed this record
    // out from under us, e.g. because this very process is about to be killed: check before
    // spending a poll on a gate nothing is waiting for any more.
    const cur = readRecord(profile);
    if (!cur || cur.id !== id || cur.status !== "open") return closedElsewhere(cur);
    let gates;
    try {
      const listed = await gateBroker.list({ gateId });
      if (listed.enabled === false) return { resumed: false, blocked: true, reason: listed.reason };
      ({ gates } = listed);
    } catch (e) {
      log(`handoff ${id}: gate-list failed (${e.message}), retrying`);
      continue;
    }
    const mine = gates.find((g) => g.id === gateId);
    if (mine && mine.status !== "pending") {
      // `endHandoff` marks the record closed before it resolves this gate, so a resolution it
      // caused is not announced as his answer.
      const after = readRecord(profile);
      if (!after || after.id !== id || after.status !== "open") return closedElsewhere(after);
      try {
        await browserProfiles.handoffEnd({ profile });
      } catch (e) {
        log(`handoff ${id}: handoff-end failed after resolution (${e.message})`);
      }
      updateRecord(profile, id, { status: "resumed", resolvedAt: new Date().toISOString(), note: mine.resolution ?? null });
      log(`handoff ${id} (${profile}) resumed: ${mine.resolution ?? "(no reply text)"}`);
      // Vera does not exist between turns: when it asked, or the person took control from a conversation that was
      // using this browser, that conversation's next turn is started. A worker blocked on this handoff resumes by
      // itself. Only when the turn could not be started does the line tell the person to write.
      // "Write here" only where there is a chat to write in.
      const line = chatStrings(tenant().locale.default).handoffClosed(profile, mine.resolution, Boolean(conversationId) && (requestedBy === "vera" || requestedBy === "person"));
      if (await resumeAfterHandoff({ id, profile, requestedBy, conversationId, userId, answer: mine.resolution ?? null, fallback: line })) {
        return { resumed: true, reply: mine.resolution ?? null };
      }
      // He closed it himself: the line stays in the chat and nothing is pushed.
      await announce({ text: line, conversationId, userId });
      return { resumed: true, reply: mine.resolution ?? null };
    }
  }
  try {
    await browserProfiles.handoffEnd({ profile });
  } catch (e) {
    log(`handoff ${id}: handoff-end failed after expiry (${e.message})`);
  }
  updateRecord(profile, id, { status: "expired", resolvedAt: new Date().toISOString(), note: "no answer within the window" });
  log(`handoff ${id} (${profile}) expired with no answer; revoked`);
  await announce({
    text: await expiredLine({ profile, requestedBy }),
    conversationId,
    userId,
    notification: await blockedNotice({ profile, requestedBy, reason: readRecord(profile)?.reason }),
  });
  return { resumed: false, blocked: true, reason: "no answer within the window" };
}

/**
 * The callable entrance, for both Vera and a worker. `profile` MUST be a name the
 * browser profiles adapter's own `list()` already reported; `reason` MUST say in one line
 * what it is for and what he is expected to do, or the request is refused before anything is
 * opened ("not worth sending" otherwise). `page`, when given, is the http(s) URL the
 * link should land on: without it the human gets whatever the window last showed, which on a
 * freshly started profile is `about:blank` (measured 2026-09-16), so a caller that knows the
 * page that needs him names it. Returns once the link exists and the gate
 * is posted (typically a couple of
 * seconds: one browser handoff plus three gate-broker round trips); `outcome` is the promise
 * for what happens once he answers or the window runs out, which the caller may `await` (a
 * worker, which has nothing better to do while blocked) or leave running (Vera, whose
 * tool call would otherwise sit on the same multi-minute hold `browser-gate.mjs` already
 * measured an MCP client refusing to wait for).
 */
/** A screen request's reason is what the phone shows: what site, and what is needed. */
export const REASON_MAX = 90;
/** The steps the panel shows beside the screen until the person is done. */
export const STEPS_MAX = 10;
export const STEP_MAX = 200;

/** The steps as a list of lines, or null when they are not at most `STEPS_MAX` lines of at most `STEP_MAX` characters. */
function stepsOf(steps) {
  if (steps === null || steps === undefined) return [];
  if (!Array.isArray(steps) || steps.length > STEPS_MAX) return null;
  const lines = steps.map((step) => (typeof step === "string" ? step.replace(/\s+/g, " ").trim() : ""));
  return lines.every((line) => line && line.length <= STEP_MAX) ? lines : null;
}

export async function requestHandoff({
  profile,
  reason,
  steps,
  requestedBy = "unknown",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pid = process.pid,
  conversationId = null,
  page = null,
  userId = null,
} = {}) {
  const profileName = String(profile ?? "").trim();
  const reasonText = String(reason ?? "").trim();
  const pageUrl = page == null ? "" : String(page).trim();
  if (!profileName) throw new Error(tenantText().s.requiresProfile);
  if (!reasonText) throw new Error(tenantText().s.requiresReason);
  // A screen the person takes themselves names no site: its sentence is the product's own.
  if (requestedBy !== "person" && reasonText.length > REASON_MAX) return { granted: false, reason: tenantText().s.reasonTooLong(reasonText.length, REASON_MAX) };
  const stepLines = stepsOf(steps);
  if (stepLines === null) return { granted: false, reason: tenantText().s.stepsRefused(STEPS_MAX, STEP_MAX) };
  // `chrome-profiles handoff` opens this through CDP's `/json/new`, which will load any scheme
  // (`file:`, `chrome:`): the model supplies it, so only a web page is accepted.
  if (pageUrl && !/^https?:\/\/\S+$/.test(pageUrl)) throw new Error(tenantText().s.pageMustBeHttp);

  // The screen is shown in the head's browser panel and nowhere else: a tenant without the panel has nowhere to put
  // it, so nothing is opened rather than a screen nobody can reach left exposed until its deadline.
  if (!tenantFeature("browserPanel")) return { granted: false, reason: tenantText().s.panelRequired };

  if (!(await escalationHealthy())) {
    return {
      granted: false,
      reason: tenantText().s.unreachable,
    };
  }

  // What the person waits for is timed stage by stage and logged with the grant, so a slow handoff says where it was slow.
  const startedAt = Date.now();
  const taken = await runLocked({ profile: profileName, reason: reasonText, ...(stepLines.length ? { steps: stepLines } : {}), requestedBy, timeoutMs, pid, ...(userId ? { userId } : {}) });
  const acquired = taken.ok ? taken : heldAnswer(taken.held, { requestedBy, userId });
  if (!acquired.ok) return { granted: false, reason: acquired.reason };
  if (acquired.attached) {
    // No new record, browser handoff or gate: the person is shown the screen the open one holds, and answering it (`screen-route.mjs`, "done") resolves its own gate, which is what resumes whoever waits.
    const held = acquired.attached;
    log(`handoff ${held.id} (${held.profile}) taken by the person it was opened for (asked by ${held.requestedBy})`);
    return { granted: true, attached: true, ...askedOf(held), id: held.id, profile: held.profile, gateId: held.gateId, deadline: held.deadline };
  }
  const { record } = acquired;
  const lockedAt = Date.now();

  let screenPort;
  try {
    const handoffResult = await browserProfiles.handoff({ profile: profileName, reason: reasonText, url: pageUrl || undefined });
    if (handoffResult.enabled === false) {
      updateRecord(profileName, record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: handoffResult.reason });
      return { granted: false, reason: handoffResult.reason };
    }
    // The tool prints the address of the websockify it started; only its loopback port is kept (the screen is
    // reached through `screen-route.mjs`, never by an address given out).
    screenPort = Number(new URL(handoffResult.url).port);
    if (!Number.isInteger(screenPort) || screenPort < 1024 || screenPort > 65535) throw new Error("the browser tool named no usable screen port");
    // From here the screen is exposed, whatever happens to the rest of the setup (the guard asks
    // for a fresh snapshot after any handoff that exposed it).
    updateRecord(profileName, record.id, { exposed: true, screen: { port: screenPort } });
  } catch (e) {
    try {
      await browserProfiles.handoffEnd({ profile: profileName });
    } catch {
      // Best-effort, same as the gate-creation failure below; the reaper still bounds it.
    }
    updateRecord(profileName, record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `browser handoff failed: ${e.message}` });
    return { granted: false, reason: tenantText().s.handoffFailed(e.message) };
  }

  const screenedAt = Date.now();
  let gateId, runId;
  const text = tenantText();
  try {
    const created = await gateBroker.create({
      // A worker's handoff belongs to its run (the push opens it, the head answers it); Vera's has no run.
      runId: String(requestedBy).startsWith("worker:") ? String(requestedBy).slice("worker:".length) : null,
      kind: "handoff",
      // A screen the person took from the panel themselves is already in front of them: no push to their devices.
      ...(requestedBy === "person" ? { silent: true } : {}),
      question: text.s.handoffQuestion(profileName, reasonText),
      options: text.s.handoffOptions,
      // The person who asked (a worker's handoff: the run's person): the gate is theirs to see and answer, and its push goes to them.
      userId,
    });
    ({ gateId, runId } = created);
  } catch (e) {
    try {
      await browserProfiles.handoffEnd({ profile: profileName });
    } catch {
      // Best-effort: the profile stays exposed until the reaper notices the deadline, which is
      // still bounded (DEFAULT_TIMEOUT_MS, or the browser-handoff unit's own RuntimeMaxSec=3600 regardless).
    }
    updateRecord(profileName, record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `gate creation failed: ${e.message}` });
    log(`handoff ${record.id} (${profileName}): gate creation failed (${e.message}), revoked`);
    return { granted: false, reason: redactLink(tenantText().s.gateFailed(e.message)) };
  }

  // `conversationId` is the chat the push opens on (`handoffPathFor`), never an address of the screen.
  updateRecord(profileName, record.id, { gateId, runId, conversationId: conversationId ?? null });
  log(`handoff ${record.id} (${profileName}) open for ${requestedBy}: ${reasonText}`);
  log(`handoff ${record.id} (${profileName}) granted in ${Date.now() - startedAt} ms (slot ${lockedAt - startedAt}, screen ${screenedAt - lockedAt}, gate ${Date.now() - screenedAt})`);

  const outcome = pollAndClose({ id: record.id, profile: profileName, gateId, deadline: record.deadline, conversationId, requestedBy, userId });
  return { granted: true, id: record.id, profile: profileName, gateId, deadline: record.deadline, outcome };
}

const openRecords = () => openHandoffs(listRecords());
const live = (record) => Date.now() <= Date.parse(record.deadline);

/** Read-only: the handoffs that are open. For a status check, or for proving the mechanism without racing a real request. */
export function currentHandoffs() {
  return openRecords();
}

/** The screen route asks this on every socket it holds: a closed handoff serves nothing. */
export function isHandoffOpen(id) {
  return openRecords().some((record) => record.id === id && live(record));
}

/** The open handoff on `profile` (record with its `screen` port), or null: none open, or past its deadline. */
export function openHandoffOn(profile) {
  const cur = readRecord(profile);
  return isOpen(cur) && cur.profile === profile && live(cur) && Number.isInteger(cur.screen?.port) ? cur : null;
}

/** The open handoff a gate belongs to (its record's `gateId`), or null. */
export function openHandoffOfGate(gateId) {
  return (gateId && openRecords().find((record) => record.gateId === gateId && live(record))) || null;
}

const CONVERSATION = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The place in the head a handoff's push opens (`core/push-path.mjs`'s `appPath`: `/c/<conversation|new>?browser=<profile>&control=1`,
 * same origin): the chat the request came from, or the new-chat route when it came from none. Null when the gate is no open
 * handoff's, so nothing is pushed for it. The screen itself is reached by the signed-in session in the head, never by anything in this path.
 */
export function handoffPathFor(gate) {
  const cur = gate?.id ? openRecords().find((record) => record.gateId === gate.id) : null;
  if (!cur) return null;
  return appPath({ conversationId: CONVERSATION.test(String(cur.conversationId ?? "")) ? cur.conversationId : null, browser: cur.profile, control: true });
}

/**
 * Closes an open handoff on somebody's own say-so: the person told Vera in chat that they are done and the phone notification that
 * would normally close it has not been tapped or never arrived, or they tapped Done. A handoff is closed only by the `requester` that
 * asked for it (a worker blocked on its own resumes when the person answers, and must not be resumed by somebody else's word);
 * `requester: "owner"` is the person at the head, who may end any handoff of theirs. `profile` names which one, and a client voice
 * reaches only its own. With no profile it is the one the same conversation asked for; when that still leaves several, nothing is closed
 * and the profiles are listed.
 *
 * Same order as `pollAndClose` and `reapHandoffs`: the browser exposure is torn down first and
 * the record is marked last, because a record that is no longer `open` frees the profile, and a
 * new handoff on it must not start while the old teardown is still running (it
 * would stop the new link). A teardown that fails leaves the record open and says so, so the
 * link is never reported revoked while it is still up; the reaper retries at the deadline.
 * Marking precedes the gate resolution so `pollAndClose` stands down instead of announcing a
 * resolution nobody typed. Resolving the gate keeps it from sitting pending in the store forever; it
 * leaves the push in the notification centre, but the card behind it then says the question is answered.
 */
export async function endHandoff({ profile = null, requester = "vera", caller, conversationId = null } = {}) {
  // Another person's handoff is answered as no handoff at all; no `caller` is the host itself.
  const open = openRecords().filter((r) => (!profile || r.profile === profile) && (!caller || ownsRecord(caller, r.userId)));
  if (open.length === 0) return { closed: false, reason: profile ? tenantText().s.noneOpenOn(profile) : tenantText().s.noneOpen };
  let mine = requester === "owner" ? open : open.filter((r) => r.requestedBy === requester);
  if (mine.length === 0) {
    // The panel's person is told a fixed sentence: the raw requester (a worker's run id) and the deadline are not theirs to read.
    if (requester === "person") return { closed: false, reason: "this handoff was not started from the panel" };
    return { closed: false, reason: open.map((r) => tenantText().s.notAssistants(r.profile, r.requestedBy, r.deadline)).join("; ") };
  }
  if (mine.length > 1) {
    const here = conversationId ? mine.filter((r) => r.conversationId === conversationId) : [];
    if (here.length !== 1) return { closed: false, reason: tenantText().s.severalOpen((here.length ? here : mine).map((r) => r.profile).sort()) };
    mine = here;
  }
  const [cur] = mine;
  const by = requester === "vera" ? "Vera" : requester === "person" || requester === "owner" ? "the person" : requester;
  try {
    await browserProfiles.handoffEnd({ profile: cur.profile });
  } catch (e) {
    log(`handoff ${cur.id}: handoff-end failed while closing (${e.message}); left open for the reaper`);
    return { closed: false, reason: tenantText().s.notRevoked(e.message, cur.deadline) };
  }
  updateRecord(cur.profile, cur.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `closed by ${by}` });
  await resolveGate(cur, `closed by ${by}`);
  log(`handoff ${cur.id} (${cur.profile}) closed by ${by}`);
  return { closed: true, profile: cur.profile };
}

async function resolveGate({ id, gateId }, resolution) {
  if (!gateId) return;
  try {
    await gateBroker.resolve({ gateId, resolution });
  } catch (e) {
    log(`handoff ${id}: gate resolve failed while closing (${e.message})`);
  }
}

// Handoff id -> when the reaper first saw its browser gone, or its question answered.
const gone = new Map();
const answered = new Map();

/** Whether `condition` has held for `id` for the whole grace period, as far as successive ticks saw it. */
function held(map, id, condition, now) {
  if (!condition) {
    map.delete(id);
    return false;
  }
  if (!map.has(id)) map.set(id, now);
  return now - map.get(id) >= GONE_GRACE_MS;
}

/** Why `record` must be closed now, or null. */
async function staleReason(record, { profiles, gates, now }) {
  if (now > Date.parse(record.deadline)) return { status: HANDOFF_STATUS.EXPIRED, why: `its deadline (${record.deadline}) passed` };
  if (ownerVisible(record) && (!pidAlive(record.pid) || ownerReplaced(record))) return { status: HANDOFF_STATUS.INTERRUPTED, why: `its owner process ${record.pid} is gone` };
  // Only once the screen is up: before that, the request that opens it is still at work.
  if (record.screen && profiles.screenState) {
    const state = await profiles.screenState({ profile: record.profile }).catch(() => "unknown");
    if (held(gone, record.id, state === "stopped" || state === "closed", now)) return { status: HANDOFF_STATUS.INTERRUPTED, why: state === "stopped" ? "its browser stopped" : "its screen is shut" };
  }
  if (record.gateId) {
    // A listing that fails says nothing about the question.
    const listed = await gates.list({ gateId: record.gateId }).catch(() => null);
    const pending = !listed || listed.enabled === false || listed.gates.some((g) => g.id === record.gateId && g.status === "pending");
    if (held(answered, record.id, !pending, now)) return { status: HANDOFF_STATUS.CLOSED, why: "its question was answered" };
  }
  return null;
}

/**
 * Proactively closes every handoff nothing supports any more. Meant to be called on the escalation
 * service's own poll cadence (`server.mjs` already ticks every few seconds for `pollGates`;
 * this piggybacks rather than starting a second timer). Idempotent and cheap to call whether or not one is
 * open; safe to race against `pollAndClose` noticing the same thing first, since both read
 * `status` before acting and `updateRecord` no-ops once the record has moved on.
 * @returns {Promise<{ id: string, profile: string, why: string, revoked: boolean }[]>} what was closed, or could not be yet
 */
export async function reapHandoffs({ profiles = browserProfiles, gates = gateBroker, now = Date.now() } = {}) {
  retireLegacyRecord(now);
  const open = openRecords();
  for (const map of [gone, answered]) for (const id of map.keys()) if (!open.some((r) => r.id === id)) map.delete(id);
  const results = await Promise.all(open.map(async (cur) => {
    const stale = await staleReason(cur, { profiles, gates, now });
    if (!stale) return null;
    const { status, why } = stale;
    // The probes above take time: a record that moved on meanwhile is somebody else's to close.
    const latest = readRecord(cur.profile);
    if (!isOpen(latest) || latest.id !== cur.id) return null;
    try {
      await profiles.handoffEnd({ profile: cur.profile });
    } catch (e) {
      // The link may still be up: keep the record open so the next tick retries, instead of
      // reporting a revocation that did not happen (a restart pass must not free a live link).
      log(`reap ${cur.id}: handoff-end failed (${e.message}); left open, retrying`);
      return { id: cur.id, profile: cur.profile, why, revoked: false };
    }
    updateRecord(cur.profile, cur.id, { status, resolvedAt: new Date().toISOString(), note: `closed by the reaper: ${why}` });
    // A question nobody can act on any more must not stay on the phone as if it could.
    if (why === "its browser stopped" || why === "its screen is shut") {
      await resolveGate(cur, `closed: ${why}`);
      // The poller stands down on a record closed by somebody else, so whoever was waiting learns it from here.
      await announce({ text: chatStrings(tenantLocale()).handoffStopped(cur.profile), conversationId: cur.conversationId, userId: cur.userId ?? null, notification: await blockedNotice(cur) });
    }
    log(`reaped handoff ${cur.id} (${cur.profile}): ${why}`);
    return { id: cur.id, profile: cur.profile, why, revoked: true };
  }));
  return results.filter(Boolean);
}

/** Whether a turn of a chat that started at `since` (ms) has handed a screen to the person who still has it: the handoff is what tells them, so the turn's reply is not pushed too. */
export function hasOpenHandoffIn(conversationId, since = 0) {
  return openRecords().some((record) => record.conversationId === conversationId && Date.parse(record.requestedAt) >= since);
}

/** For `veractl doctor`: the open handoffs, with how long. */
export function listOpenHandoffs() {
  // An explicit list of fields: this is served unauthenticated on /health.
  return openRecords().map(({ id, profile, reason, requestedBy, requestedAt, deadline, status }) => ({ id, profile, reason, requestedBy, requestedAt, deadline, status }));
}

/**
 * The open handoffs as pins for the browser broker: the profile a person was asked to take, held until the next time the service says it. The ttl is short on purpose, so a handoff
 * that is closed lets go within the window without a release; `everyMs` is how often the caller says them again.
 * @returns {{ profile: string, key: string, kind: "approval", ttlMs: number }[]}
 */
export function openHandoffHolds(everyMs) {
  return openRecords().map((h) => ({ profile: h.profile, key: `handoff-${h.id}`, kind: "approval", ttlMs: Math.max(0, Math.min(2 * everyMs, Date.parse(h.deadline) - Date.now())) }));
}

// --- CLI: a small surface for proving each piece independently, the same role `browser-gate.mjs`'s own `main()` plays ---

if (process.argv[1] === THIS_FILE) {
  const mode = process.argv[2];
  if (mode === "request") {
    const profile = process.argv[3];
    const rest = process.argv.slice(4);
    const flagStart = rest.findIndex((a) => a.startsWith("--"));
    const reasonWords = flagStart === -1 ? rest : rest.slice(0, flagStart);
    const flagArgs = flagStart === -1 ? [] : rest.slice(flagStart);
    const flag = (name, fallback) => {
      const i = flagArgs.indexOf(`--${name}`);
      return i >= 0 && flagArgs[i + 1] !== undefined ? flagArgs[i + 1] : fallback;
    };
    const timeoutMin = Number(flag("timeout-min", "20"));
    (async () => {
      const result = await requestHandoff({
        profile,
        reason: reasonWords.join(" "),
        steps: flagArgs.flatMap((arg, i) => (arg === "--step" && flagArgs[i + 1] !== undefined ? [flagArgs[i + 1]] : [])),
        requestedBy: flag("requested-by", "cli"),
        // Run by hand on the host: the screen is the installation owner's to take.
        userId: ownerUserIdOf(tenant()),
        timeoutMs: timeoutMin * 60_000,
      });
      if (!result.granted) {
        process.stderr.write(`handoff refused: ${result.reason}\n`);
        process.exit(2);
        return;
      }
      process.stdout.write(`${JSON.stringify({ gateId: result.gateId, deadline: result.deadline })}\n`);
      const outcome = await result.outcome;
      process.stdout.write(`${JSON.stringify(outcome)}\n`);
      process.exit(outcome.resumed ? 0 : 3);
    })().catch((e) => {
      process.stderr.write(`${e.stack || e.message}\n`);
      process.exit(1);
    });
  } else if (mode === "current") {
    process.stdout.write(`${JSON.stringify(currentHandoffs(), null, 2)}\n`);
  } else if (mode === "reap") {
    reapHandoffs()
      .then((r) => process.stdout.write(`${JSON.stringify(r)}\n`))
      .catch((e) => {
        process.stderr.write(`${e.stack || e.message}\n`);
        process.exit(1);
      });
  } else {
    process.stderr.write("usage: handoff.mjs <request <profile> <reason...> [--requested-by x] [--timeout-min n] | current | reap>\n");
    process.exit(2);
  }
}
