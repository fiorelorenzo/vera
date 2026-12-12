#!/usr/bin/env node
// LOR-248/LOR-249: hand the screen from the assistant (or a worker) to the owner, inside the head, through
// a logged-in browser profile, rationed to one open handoff on the box at a time.
//
// The transport is the one this service uses for a worker's question: create a gate of
// `kind: "handoff"`, through the gate broker adapter (LOR-394), and the escalation service's own poller (already live,
// `pollGates` in `server.mjs`) turns any pending gate into a push to the owner's phone (for a handoff, a path that opens the
// browser panel on the profile in control mode: `handoffPathFor`, LOR-674), then resolves it back when they answer. This
// file adds nothing to that transport; it only decides what question to ask (a login wall, a
// 2FA/one-time code, a CAPTCHA, or a confirmation it cannot give itself) and owns the one resource a plain confirmation
// gate does not: a live browser whose screen, a loopback websockify the record keeps the port of, the head shows to the
// signed-in person while it is open (`screen-route.mjs`). No address of it is ever minted or handed out.
//
// `escalationHealthy` is imported from `browser-gate.mjs` rather than duplicated.
// `gateBroker` is the gate broker adapter, the same one `secret-notify.mjs` calls into.
// `handoff`/`handoffEnd` come from the browser profiles adapter (LOR-394's own addition to LOR-395's file): this file shells out to nothing itself.
//
// **Why one handoff at a time, box-wide** (LOR-249). The VNC server behind a handoff takes no
// password (the skill's own note: "the window is the control, not the token"), so a second
// open link is how the owner taps the wrong one and drives the wrong browser as themselves. The
// ration is enforced by one file, `current.json` under `~/.local/state/agent-handoff/`,
// guarded by the same `flock` pattern `src/services/dispatch/dispatch.mjs` uses for its own
// reservation: the check-and-write has to be atomic across every process on the box that can
// ask (the dispatch-mcp server for the assistant, `worker-handoff.mjs` for a worker), not just
// within one of them.
//
// A held lock is reclaimed two ways, both cheap to tell apart and both logged with which one
// fired:
//   - **expired**: `Date.now()` has passed the record's `deadline`. Nobody answered inside the
//     window, so the run that asked is long past caring and the browser should not stay
//     exposed on the theory that somebody might.
//   - **owner gone**: `process.kill(record.pid, 0)` throws `ESRCH`. The process that asked for
//     it died before it could close its own handoff: a worker's blocking CLI killed with its
//     run, or `dispatch` service restarted mid-handoff (its own PID is what gets
//     recorded for an assistant-originated request, so a restart changes it exactly the way a
//     killed worker process disappears).
// Either way the record is marked, never deleted (`status` moves to `interrupted`/`expired`, the
// `note` says why; `handoff-state.mjs` has the whole machine), the same reason `dispatch.mjs`
// marks a dead reservation `stale` instead of erasing it: evidence survives.
//
// Closing is proactive, not just lazy. `reapHandoff()` is called on the escalation service's
// own poll cadence (`server.mjs`, already ticking every few seconds for `pollGates`) so an
// expired or orphaned handoff is torn down within seconds of either condition becoming true,
// not only the next time somebody happens to ask for a new one. `internalAcquire`'s own check
// is kept anyway as a backstop for the case the escalation service itself is down.

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { served } from "./served.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { artifactsDirFor } from "../../tenant/artifacts-dir.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";
import { chatStrings, escalationText } from "../../render/chat-strings.mjs";
import { pushTitle } from "../dispatch/librechat-say.mjs";
import { ownsRecord, recipientOf } from "../../tenant/scope.mjs";
import { attachGate } from "../dispatch/dispatch.mjs";
import { escalationHealthy } from "./browser-gate.mjs";
import { HANDOFF_STATUS, isOpen, canTransition, ownerIdentity, ownerReplaced, ownerVisible, openHandoffs } from "./handoff-state.mjs";
import { redactLink } from "./handoff-link.mjs";
import { appPath } from "../../shared/push-path.mjs";

const THIS_FILE = fileURLToPath(import.meta.url);
const HOME = homedir();

// The gate store and the browser profiles `server.mjs` resolves too (`served.mjs`): a tenant with no browser answers a typed `NotEnabled` from every profile call, checked below wherever they are called.
const { gateBroker, browserProfiles } = served();

const STATE_DIR = join(HOME, ".local/state/agent-handoff");
const LOCK = join(STATE_DIR, "handoff.lock");
const CURRENT_FILE = join(STATE_DIR, "current.json");
const LOG_FILE = join(STATE_DIR, "handoff.log");
// LOR-405: the tenant-push route's own client, beside dispatch.mjs in the product, not a
// corpus file reached by absolute path any more.
const LIBRECHAT_SAY = join(dirname(THIS_FILE), "..", "dispatch", "librechat-say.mjs");

// Lazy, not module-scope, same reason dispatch.mjs's own `tenant()` is: this file loads
// with no tenant configured (a test, CI) and only the two chat announcements below ever need the
// tenant's `locale` — everything else here (the gate broker, the browser profiles adapter,
// above) already resolves with no tenant object at all.
let cachedTenant = null;
function tenant() {
  return (cachedTenant ??= loadTenant(tenantDir()));
}

/** The escalation phrasebook for this tenant and what it calls its owner (LOR-568). `en` and no
 * name when the tenant cannot be loaded: a refusal that cannot be worded must still be said. */
export function tenantText() {
  try {
    return escalationText(tenant().locale?.default ?? "en", tenant().owner?.name);
  } catch {
    return escalationText("en");
  }
}

/** The tenant's locale for text a person reads outside the chat (LOR-522's password form); `en`
 * when the tenant cannot be loaded, because a form that cannot be worded must still be shown. */
export function tenantLocale() {
  try {
    return tenant().locale?.default ?? "en";
  } catch {
    return "en";
  }
}

/** The title of a push this service sends (LOR-585): the tenant's persona name, `Assistant` in the
 * tenant's language when it has none, and the English word when the tenant cannot be loaded. */
export function tenantPushTitle() {
  try {
    return pushTitle(tenant());
  } catch {
    return pushTitle(null);
  }
}

/** The tenant the service serves, for the identity checks (LOR-637). Throws when it cannot be loaded: a service that cannot tell who is asking refuses. */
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

/** The tenant's artifacts directory (`artifacts.dir`, LOR-617), or the default when the tenant cannot be loaded. */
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

function log(...args) {
  mkdirSync(STATE_DIR, { recursive: true });
  // Whatever is logged, a gated link in it is logged without its token (an error text from the
  // gate broker echoes the task spec, which holds the full link).
  appendFileSync(LOG_FILE, `${new Date().toISOString()} ${redactLink(args.join(" "))}\n`);
}

function readCurrent() {
  if (!existsSync(CURRENT_FILE)) return null;
  try {
    return JSON.parse(readFileSync(CURRENT_FILE, "utf8"));
  } catch {
    return null;
  }
}

// Write-then-rename: a concurrent reader (a status check, the escalation service's reaper)
// must never observe a half-written record.
function writeAtomic(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
}

// LOR-519: the slot holds one record, so the previous profile's last handoff is overwritten by
// the next profile's. The browser shim still has to know, per profile, that a handoff ended
// after its last snapshot, so every write is mirrored under the profile's name.
const BY_PROFILE_DIR = join(STATE_DIR, "by-profile");
// The screen's own address is one loopback port the handoff's record keeps (`screen`, cleared the moment the handoff
// reaches a terminal state); nothing outside this box is ever handed a link to it (`screen-route.mjs`).
const profileFile = (profile) => join(BY_PROFILE_DIR, `${encodeURIComponent(profile)}.json`);

function writeCurrentAtomic(record) {
  writeAtomic(CURRENT_FILE, record);
  writeAtomic(profileFile(record.profile), record);
}

/** The latest handoff record on a profile, whatever state it is in; null when it never had one. */
export function handoffRecordFor(profile) {
  try {
    return JSON.parse(readFileSync(profileFile(profile), "utf8"));
  } catch {
    return null;
  }
}

// A no-op once the record has moved on (superseded by a later request, or already closed by
// whichever of `pollAndClose` / `reapHandoff` got there first): never resurrects a record that
// something else has already replaced.
//
// A status change is applied only along the state machine (`canTransition`): a terminal record
// never moves, so a slow `pollAndClose` finishing after `endHandoff` or the reaper closed the
// record cannot overwrite what really happened. Reaching a terminal state also clears the record's
// `screen`, so the raw loopback port does not outlive the handoff.
export function updateCurrent(id, patch) {
  const cur = readCurrent();
  if (!cur || cur.id !== id) return;
  if (patch.status !== undefined && !canTransition(cur.status, patch.status)) return;
  const safe = typeof patch.note === "string" ? { ...patch, note: redactLink(patch.note) } : patch;
  writeCurrentAtomic({ ...cur, ...safe, ...(patch.status !== undefined ? { screen: null } : {}) });
}

// `process.kill(pid, 0)` alone is not enough: it succeeds against a zombie (already exited,
// waiting for its parent to `wait()` it) exactly as it does against a running process, because
// the kernel keeps the PID slot until the parent reaps it. Measured 2026-09-15: a handoff's
// process was `kill -9`'d and `kill -0` still reported it alive a full second later, which
// would have refused every reclaim until something else happened to reap the parent's zombie
// table. `/proc/<pid>/stat`'s state field is `Z` for exactly that case and nothing else, so
// reading it is the only check that actually answers "is anything still doing this handoff's
// work", which is the question that matters here, not "does this PID number still exist".
function pidAlive(pid) {
  if (!pid) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The comm field (2nd, in parens) can itself contain spaces or parens, so the state field
    // is found relative to the LAST `)`, not by splitting on spaces from the start.
    const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim();
    const state = afterComm[0];
    return state !== "Z";
  } catch {
    // No /proc entry at all: gone outright, reaped or never existed.
    return false;
  }
}

// The critical section: read the current record, decide whether it still holds the box, write
// the new one before the lock is released. Runs inside `flock -x`, the same wrapping shape
// `dispatch.mjs` uses for `internalReserve`, so two callers on the box can never both see
// "nothing open" at once.
function internalAcquire({ profile, reason, requestedBy, timeoutMs, pid, userId }) {
  const existing = readCurrent();
  if (isOpen(existing)) {
    const expired = Date.now() > Date.parse(existing.deadline);
    const ownerGone = ownerVisible(existing) && (!pidAlive(existing.pid) || ownerReplaced(existing));
    if (!expired && !ownerGone) {
      // A person taking the screen of a handoff that was opened for them (by their agent, a voice, a dispatch run or a connected
      // machine's agent, or their own tap on another device) is attached to that handoff: it is theirs, so a second record and a second gate
      // would only be refused by the first (LOR-1210).
      if (requestedBy === "person" && openedFor(existing, profile, userId)) return { ok: true, attached: existing };
      // The slot is one for the whole installation: another person's handoff is not described to this one (LOR-637).
      if ((userId || existing.userId) && (existing.userId ?? null) !== (userId ?? null)) return { ok: false, reason: tenantText().s.slotBusy };
      return {
        ok: false,
        reason: tenantText().s.alreadyOpen(existing.profile, existing.requestedBy, existing.deadline, existing.reason),
      };
    }
    const why = expired ? `its deadline (${existing.deadline}) passed` : `its owner process ${existing.pid} is gone`;
    writeCurrentAtomic({ ...existing, screen: null, status: expired ? HANDOFF_STATUS.EXPIRED : HANDOFF_STATUS.INTERRUPTED, resolvedAt: new Date().toISOString(), note: `reclaimed on next request: ${why}` });
    log(`reclaiming stale handoff lock for ${existing.profile}: ${why}`);
  }
  const now = new Date();
  const record = {
    id: randomUUID(),
    profile,
    reason,
    requestedBy,
    ...(userId ? { userId } : {}),
    pid: pid ?? null,
    status: HANDOFF_STATUS.OPEN,
    exposed: false,
    gateId: null,
    runId: null,
    requestedAt: now.toISOString(),
    deadline: new Date(now.getTime() + timeoutMs).toISOString(),
    resolvedAt: null,
    note: null,
    owner: ownerIdentity(pid),
  };
  writeCurrentAtomic(record);
  return { ok: true, record };
}

/** Whether `record` is an open handoff on `profile` that was opened for the person `userId` (a record with no stamp is the owner's) and whose screen is up: the one that person's own take-control attaches to. */
function openedFor(record, profile, userId) {
  let served = null;
  try {
    served = tenant();
  } catch {
    // No tenant to say who the owner is: only an exact match of the two stamps attaches.
  }
  return record.profile === profile && Number.isInteger(record.screen?.port) && recipientOf(served, record.userId) === recipientOf(served, userId);
}

function runLocked(payload) {
  mkdirSync(STATE_DIR, { recursive: true });
  let out;
  try {
    out = execFileSync(
      "flock",
      ["-x", "-w", "10", LOCK, process.execPath, THIS_FILE, "--internal-acquire", JSON.stringify(payload)],
      { encoding: "utf8", timeout: 15_000 },
    );
  } catch (e) {
    const stderr = String(e.stderr || "").trim();
    throw new Error(stderr || `handoff lock failed: ${String(e.message || e).slice(0, 200)}`);
  }
  const lastLine = out.trim().split("\n").filter(Boolean).pop();
  return JSON.parse(lastLine || "{}");
}

// Best-effort: a chat that is down must not turn a closed handoff into a thrown error, the
// same rule `sayQuietly` states for itself.
async function announce({ text, conversationId, userId = null }) {
  try {
    const { sayQuietly } = await import(pathToFileURL(LIBRECHAT_SAY).href);
    const said = await sayQuietly({ text, from: "handoff", conversationId: conversationId ?? null, userId });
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

/**
 * The person handed the browser back on a handoff of a conversation: that conversation's next turn starts by itself
 * (LOR-1154), instead of a line asking them to write. `requestedBy: "person"` (a take-control from the panel) resumes only
 * when the conversation's latest turn used the same browser, which the head decides. `true` when the head admitted the
 * turn; a worker never resumes this way (it resumes on the gate's answer), and a handoff with no conversation has none.
 * `deps` are test seams.
 */
export async function resumeAfterHandoff(
  { id, profile, requestedBy, conversationId, userId = null, answer = null, fallback = null },
  { listProfiles = () => browserProfiles.list(), getTenant = tenant, resume = null } = {},
) {
  if (!conversationId || (requestedBy !== "assistant" && requestedBy !== "person")) return false;
  const { mount, label } = await profileMount(profile, { listProfiles, getTenant });
  if (requestedBy === "person" && !mount) return false;
  const ask = resume ?? (await import(pathToFileURL(LIBRECHAT_SAY).href)).resumeQuietly;
  const said = await ask({ conversationId, userId, handoffId: id, requestedBy, profile, mount, label, answer, fallback });
  if (!said?.ok) log(`handoff ${id}: resume failed: ${said?.error}`);
  else if (!said.result.resumed) log(`handoff ${id}: not resumed: ${said.result.reason ?? "no reason given"}`);
  return said?.ok === true && said.result.resumed === true;
}

/**
 * The chat line for a handoff whose window ended with no answer (LOR-652). One the person started
 * from the browser panel (`requestedBy: "person"`) is worded for the panel: the profile's display
 * name, and nothing said about a requester staying blocked, because the person was the requester.
 * A handoff the assistant or a worker asked for keeps the wording that says whatever asked is blocked.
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
// either way: "closed by the run rather than by him remembering" (LOR-248). Returned as a
// promise a blocking caller (`worker-handoff.mjs`) awaits directly, and a non-blocking one (the
// assistant's tool call) leaves running: the shape `escalation/server.mjs`'s `/browser-gate` route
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
    const cur = readCurrent();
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
      const after = readCurrent();
      if (!after || after.id !== id || after.status !== "open") return closedElsewhere(after);
      try {
        await browserProfiles.handoffEnd({ profile });
      } catch (e) {
        log(`handoff ${id}: handoff-end failed after resolution (${e.message})`);
      }
      updateCurrent(id, { status: "resumed", resolvedAt: new Date().toISOString(), note: mine.resolution ?? null });
      log(`handoff ${id} (${profile}) resumed: ${mine.resolution ?? "(no reply text)"}`);
      // The assistant does not exist between turns: when it asked, or the person took control from a conversation that was
      // using this browser, that conversation's next turn is started (LOR-1154). A worker blocked on this handoff resumes by
      // itself. Only when the turn could not be started does the line tell the person to write.
      const line = chatStrings(tenant().locale.default).handoffClosed(profile, mine.resolution, requestedBy === "assistant" || requestedBy === "person");
      if (await resumeAfterHandoff({ id, profile, requestedBy, conversationId, userId, answer: mine.resolution ?? null, fallback: line })) {
        return { resumed: true, reply: mine.resolution ?? null };
      }
      await announce({ text: line, conversationId, userId });
      return { resumed: true, reply: mine.resolution ?? null };
    }
  }
  try {
    await browserProfiles.handoffEnd({ profile });
  } catch (e) {
    log(`handoff ${id}: handoff-end failed after expiry (${e.message})`);
  }
  updateCurrent(id, { status: "expired", resolvedAt: new Date().toISOString(), note: "no answer within the window" });
  log(`handoff ${id} (${profile}) expired with no answer; revoked`);
  await announce({
    text: await expiredLine({ profile, requestedBy }),
    conversationId,
    userId,
  });
  return { resumed: false, blocked: true, reason: "no answer within the window" };
}

/**
 * The callable entrance, for both the assistant and a worker. `profile` MUST be a name the
 * browser profiles adapter's own `list()` already reported; `reason` MUST say in one line
 * what it is for and what he is expected to do, or the request is refused before anything is
 * opened (LOR-249: "not worth sending" otherwise). `page`, when given, is the http(s) URL the
 * link should land on: without it the human gets whatever the window last showed, which on a
 * freshly started profile is `about:blank` (measured 2026-09-16), so a caller that knows the
 * page that needs him names it. Returns once the link exists and the gate
 * is posted (typically a couple of
 * seconds: one browser handoff plus three gate-broker round trips); `outcome` is the promise
 * for what happens once he answers or the window runs out, which the caller may `await` (a
 * worker, which has nothing better to do while blocked) or leave running (the assistant, whose
 * tool call would otherwise sit on the same multi-minute hold `browser-gate.mjs` already
 * measured an MCP client refusing to wait for).
 */
export async function requestHandoff({
  profile,
  reason,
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
  // `chrome-profiles handoff` opens this through CDP's `/json/new`, which will load any scheme
  // (`file:`, `chrome:`): the model supplies it, so only a web page is accepted.
  if (pageUrl && !/^https?:\/\/\S+$/.test(pageUrl)) throw new Error(tenantText().s.pageMustBeHttp);

  // The screen is shown in the head's browser panel (LOR-674) and nowhere else: a tenant without the panel has nowhere to put
  // it, so nothing is opened rather than a screen nobody can reach left exposed until its deadline.
  if (!tenantFeature("browserPanel")) return { granted: false, reason: tenantText().s.panelRequired };

  if (!(await escalationHealthy())) {
    return {
      granted: false,
      reason: tenantText().s.unreachable,
    };
  }

  const acquired = runLocked({ profile: profileName, reason: reasonText, requestedBy, timeoutMs, pid, ...(userId ? { userId } : {}) });
  if (!acquired.ok) return { granted: false, reason: acquired.reason };
  if (acquired.attached) {
    // No new record, browser handoff or gate: the person is shown the screen the open one holds, and answering it (`screen-route.mjs`, "done") resolves its own gate, which is what resumes whoever waits.
    const held = acquired.attached;
    log(`handoff ${held.id} (${held.profile}) taken by the person it was opened for (asked by ${held.requestedBy})`);
    return { granted: true, attached: true, id: held.id, profile: held.profile, gateId: held.gateId, deadline: held.deadline };
  }
  const { record } = acquired;

  let screenPort;
  try {
    const handoffResult = await browserProfiles.handoff({ profile: profileName, reason: reasonText, url: pageUrl || undefined });
    if (handoffResult.enabled === false) {
      updateCurrent(record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: handoffResult.reason });
      return { granted: false, reason: handoffResult.reason };
    }
    // The tool prints the address of the websockify it started; only its loopback port is kept (the screen is
    // reached through `screen-route.mjs`, never by an address given out).
    screenPort = Number(new URL(handoffResult.url).port);
    if (!Number.isInteger(screenPort) || screenPort < 1024 || screenPort > 65535) throw new Error("the browser tool named no usable screen port");
    // From here the screen is exposed, whatever happens to the rest of the setup (LOR-519 asks
    // for a fresh snapshot after any handoff that exposed it).
    updateCurrent(record.id, { exposed: true, screen: { port: screenPort } });
  } catch (e) {
    try {
      await browserProfiles.handoffEnd({ profile: profileName });
    } catch {
      // Best-effort, same as the gate-creation failure below; the reaper still bounds it.
    }
    updateCurrent(record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `browser handoff failed: ${e.message}` });
    return { granted: false, reason: tenantText().s.handoffFailed(e.message) };
  }

  let gateId, runId;
  const text = tenantText();
  try {
    const created = await gateBroker.create({
      // A worker's handoff belongs to its run (the push opens it, the head answers it); the assistant's has no run.
      runId: String(requestedBy).startsWith("worker:") ? String(requestedBy).slice("worker:".length) : null,
      kind: "handoff",
      // A screen the person took from the panel themselves is already in front of them: no push to their devices (LOR-683 follow-up).
      ...(requestedBy === "person" ? { silent: true } : {}),
      question: text.s.handoffQuestion(profileName, reasonText),
      options: text.s.handoffOptions,
      // The person who asked (a worker's handoff: the run's person): the gate is theirs to see and answer, and its push goes to them.
      ...(userId ? { userId } : {}),
    });
    ({ gateId, runId } = created);
  } catch (e) {
    try {
      await browserProfiles.handoffEnd({ profile: profileName });
    } catch {
      // Best-effort: the profile stays exposed until the reaper notices the deadline, which is
      // still bounded (DEFAULT_TIMEOUT_MS, or the browser-handoff unit's own RuntimeMaxSec=3600 regardless).
    }
    updateCurrent(record.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `gate creation failed: ${e.message}` });
    log(`handoff ${record.id} (${profileName}): gate creation failed (${e.message}), revoked`);
    return { granted: false, reason: redactLink(tenantText().s.gateFailed(e.message)) };
  }

  // `conversationId` is the chat the push opens on (`handoffPathFor`), never an address of the screen.
  updateCurrent(record.id, { gateId, runId, conversationId: conversationId ?? null });
  // A worker's handoff is on its run's record too (LOR-598), as a `handoff` with its option, so the
  // head's task panel can answer it and open its screen in the panel.
  if (String(requestedBy).startsWith("worker:")) {
    try {
      attachGate(String(requestedBy).slice("worker:".length), { id: gateId, kind: "handoff", question: text.s.handoffQuestion(profileName, reasonText), options: text.s.handoffOptions });
    } catch {
      // The run's record is gone: the handoff itself stands.
    }
  }
  log(`handoff ${record.id} (${profileName}) open for ${requestedBy}: ${reasonText}`);

  const outcome = pollAndClose({ id: record.id, profile: profileName, gateId, deadline: record.deadline, conversationId, requestedBy, userId });
  return { granted: true, id: record.id, profile: profileName, gateId, deadline: record.deadline, outcome };
}

/** Read-only: what the box currently thinks about the one handoff slot. For a status check, or
 * for proving the mechanism without racing a real request. */
export function currentHandoff() {
  return readCurrent();
}

/** The screen route asks this on every socket it holds: a closed handoff serves nothing. */
export function isHandoffOpen(id) {
  const cur = readCurrent();
  return isOpen(cur) && cur.id === id && Date.now() <= Date.parse(cur.deadline);
}

/** The open handoff on `profile` (record with its `screen` port), or null: none open, past its deadline, or on another profile. */
export function openHandoffOn(profile) {
  const cur = readCurrent();
  return isOpen(cur) && cur.profile === profile && Date.now() <= Date.parse(cur.deadline) && Number.isInteger(cur.screen?.port) ? cur : null;
}

/** The open handoff a gate belongs to (its record's `gateId`), or null. */
export function openHandoffOfGate(gateId) {
  const cur = readCurrent();
  return gateId && isOpen(cur) && cur.gateId === gateId && Date.now() <= Date.parse(cur.deadline) ? cur : null;
}

const CONVERSATION = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The place in the head a handoff's push opens (`core/push-path.mjs`'s `appPath`: `/c/<conversation|new>?browser=<profile>&control=1`,
 * same origin): the chat the request came from, or the new-chat route when it came from none. Null when the gate is no open
 * handoff's, so nothing is pushed for it. The screen itself is reached by the signed-in session in the head, never by anything in this path.
 */
export function handoffPathFor(gate) {
  const cur = readCurrent();
  if (!isOpen(cur) || !cur.gateId || cur.gateId !== gate?.id) return null;
  return appPath({ conversationId: CONVERSATION.test(String(cur.conversationId ?? "")) ? cur.conversationId : null, browser: cur.profile, control: true });
}

/**
 * Closes the open handoff on the assistant's own say-so: he has told it in chat that he is done,
 * and the phone notification that would normally close it either has not been tapped or never
 * arrived. The browser panel's "I am done" closes through here too, with `requester: "person"`, and then only a handoff his own
 * tap opened. Only a handoff the `requester` asked for can be closed this way (a worker blocked on
 * its own handoff resumes when he answers, and must not be resumed by somebody else's word),
 * and `profile`, when given, must be the open one's: a client voice reaches only its own.
 *
 * Same order as `pollAndClose` and `reapHandoff`: the browser exposure is torn down first and
 * the record is marked last, because a record that is no longer `open` frees the slot, and a
 * new handoff on the same profile must not start while the old teardown is still running (it
 * would stop the new link). A teardown that fails leaves the record open and says so, so the
 * link is never reported revoked while it is still up; the reaper retries at the deadline.
 * Marking precedes the gate resolution so `pollAndClose` stands down instead of announcing a
 * resolution nobody typed. Resolving the gate keeps it from sitting pending in the store forever; it
 * leaves the push in his notification centre, but the card behind it then says the question is answered.
 */
export async function endHandoff({ profile = null, requester = "assistant", caller } = {}) {
  const cur = readCurrent();
  if (!cur || cur.status !== "open") return { closed: false, reason: tenantText().s.noneOpen };
  // Another person's handoff is answered as no handoff at all (LOR-637); no `caller` is the host itself.
  if (caller && !ownsRecord(tenant(), caller, cur.userId)) return { closed: false, reason: tenantText().s.noneOpen };
  const by = requester === "person" ? "the person" : "the assistant";
  if (cur.requestedBy !== requester) {
    // The panel's person is told a fixed sentence: the raw requester (a worker's run id) and the deadline are not his to read.
    if (requester === "person") return { closed: false, reason: "this handoff was not started from the panel" };
    return { closed: false, reason: tenantText().s.notAssistants(cur.requestedBy, cur.deadline) };
  }
  if (profile && cur.profile !== profile) {
    return { closed: false, reason: tenantText().s.otherProfile(cur.profile) };
  }
  try {
    await browserProfiles.handoffEnd({ profile: cur.profile });
  } catch (e) {
    log(`handoff ${cur.id}: handoff-end failed while closing (${e.message}); left open for the reaper`);
    return { closed: false, reason: tenantText().s.notRevoked(e.message, cur.deadline) };
  }
  updateCurrent(cur.id, { status: "closed", resolvedAt: new Date().toISOString(), note: `closed by ${by}` });
  if (cur.gateId) {
    try {
      await gateBroker.resolve({ gateId: cur.gateId, resolution: `closed by ${by}` });
    } catch (e) {
      log(`handoff ${cur.id}: gate resolve failed while closing (${e.message})`);
    }
  }
  log(`handoff ${cur.id} (${cur.profile}) closed by ${by}`);
  return { closed: true, profile: cur.profile };
}

/**
 * Proactively closes a handoff nothing supports any more. Meant to be called on the escalation
 * service's own poll cadence (`server.mjs` already ticks every few seconds for `pollGates`;
 * this piggybacks rather than starting a second timer to watch one JSON file) so an expired or
 * orphaned handoff is torn down within seconds of becoming one, not only the next time
 * something happens to ask for a new one. Idempotent and cheap to call whether or not one is
 * open; safe to race against `pollAndClose` noticing the same thing first, since both read
 * `status` before acting and `updateCurrent` no-ops once the record has moved on.
 */
export async function reapHandoff({ profiles = browserProfiles } = {}) {
  const cur = readCurrent();
  if (!isOpen(cur)) return null;
  const expired = Date.now() > Date.parse(cur.deadline);
  const ownerGone = ownerVisible(cur) && (!pidAlive(cur.pid) || ownerReplaced(cur));
  if (!expired && !ownerGone) return null;
  const why = expired ? `its deadline (${cur.deadline}) passed` : `its owner process ${cur.pid} is gone`;
  try {
    await profiles.handoffEnd({ profile: cur.profile });
  } catch (e) {
    // The link may still be up: keep the record open so the next tick retries, instead of
    // reporting a revocation that did not happen (a restart pass must not free a live link).
    log(`reap ${cur.id}: handoff-end failed (${e.message}); left open, retrying`);
    return { id: cur.id, profile: cur.profile, why, revoked: false };
  }
  updateCurrent(cur.id, {
    status: expired ? HANDOFF_STATUS.EXPIRED : HANDOFF_STATUS.INTERRUPTED,
    resolvedAt: new Date().toISOString(),
    note: `closed by the reaper: ${why}`,
  });
  log(`reaped handoff ${cur.id} (${cur.profile}): ${why}`);
  return { id: cur.id, profile: cur.profile, why, revoked: true };
}

/** For `assistant doctor`: the handoffs still holding the box's one slot, with how long. */
export function listOpenHandoffs() {
  // An explicit list of fields: this is served unauthenticated on /health.
  return openHandoffs(readCurrent()).map(({ id, profile, reason, requestedBy, requestedAt, deadline, status }) => ({ id, profile, reason, requestedBy, requestedAt, deadline, status }));
}

// --- CLI: the internal lock mode `runLocked` shells out to, plus a small surface for proving
// each piece independently, the same role `browser-gate.mjs`'s own `main()` plays -------------

if (process.argv[1] === THIS_FILE) {
  const mode = process.argv[2];
  if (mode === "--internal-acquire") {
    try {
      const result = internalAcquire(JSON.parse(process.argv[3]));
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } catch (e) {
      process.stderr.write(`${String(e.message || e)}\n`);
      process.exit(1);
    }
  } else if (mode === "request") {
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
        requestedBy: flag("requested-by", "cli"),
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
    process.stdout.write(`${JSON.stringify(currentHandoff(), null, 2)}\n`);
  } else if (mode === "reap") {
    reapHandoff()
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
