#!/usr/bin/env node
// Post a message into Vera's own chat, as Vera, from outside it.
//
// Moved here from the corpus: it speaks the tenant-push route's own protocol
// (`api/server/routes/tenant.js` in the fork), so it belongs with the product code that route
// serves, the same reasoning already applied to dispatch.mjs. Everything under packages/ imports
// this file directly as a sibling.
//
// Why this exists: Vera does not exist between turns (measured 2026-09-12), so
// anything a headless worker learns while the owner is not typing used to wait for his next
// message. `tell_owner` only wrote it into the run record, which nothing reads until the
// Vera is asked something. This is the other half: the note lands in the conversation
// immediately, the open tab renders it within a couple of seconds, and a device he is not
// looking at gets a system notification (routing: `push-routing.mjs`).
//
// It is deliberately NOT `POST /api/agents/v1/events` (LibreChat's own asynchronous entry
// point). That endpoint spends a model call to have the agent write its own words; here the
// words already exist and must arrive verbatim, at no cost, with the run's identity on them.
//
// The endpoint is the tenant-only route in the LibreChat clone (`api/server/routes/tenant.js`
// on branch `product`), reachable only on loopback, authenticated with a bearer token from a
// `tenant.inbox.senders` entry (a tokens->userId map, not a single fixed pair). The
// target user is resolved server-side from the presented token: a caller that could choose
// the user would be an impersonation primitive. A person with no sender of their own (anyone
// invited) is posted to with their notice token, made here from the key the head keeps beside the
// push subscriptions: it names that one person and posts a note into their own chat, nothing else.
//
// Usage:
//   librechat-say.mjs --text "..." [--from "task-a1b2c3d4"] [--conversation <id>] [--json]
//   librechat-say.mjs --text-file -          # body from stdin
//   librechat-say.mjs --probe                # is the channel reachable and configured
//
// A note that names no conversation (or one that is gone) is never written into another one: it goes to every device of its
// recipient as a notification titled with who sent it, and nothing else. There is no chat to hold it, so a note that reached
// no device is an error the caller can retry.
//
// A note posted from inside a running turn (dispatch announces "task started" from the turn that
// started it) is held by the head until that turn's answer is saved, so it lands after the answer
// and never beside it. The head then answers 202 with `deferred: true` and the id the
// message will have; this side counts that as delivered, because the turn can be waiting on the
// very call that posted, and pushes for it as usual.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chatStrings, clipToBytes, plainPreview } from "../../render/chat-strings.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { ownerUserIdOf, recipientOf } from "../../tenant/scope.mjs";
import { resolveCredentialPath } from "../../render/render-env.mjs";
import { noticeToken } from "../../secrets/notice-key.mjs";
import { clientsDir } from "../../tenant/install.mjs";
import { sendPush } from "./web-push.mjs";
import { planPush, shouldEscalate, DEFAULT_MOBILE_DELAY_MS } from "./push-routing.mjs";
import { randomUUID } from "node:crypto";
import { chatTag, runTag, noteTag, NO_DEVICE, closePayload, isTag } from "../../shared/push-tags.mjs";
import { appPath, isAppPath } from "../../shared/push-path.mjs";
import { clipLine, TEXT_MAX, TITLE_MAX } from "./notifications.mjs";
import { parseCloseRequest, drainCloseRequests, recordClosed, recordPending, takePending, readClosed, wasClosedSince } from "./push-close.mjs";

/** The inbox route declares `express.json({ limit: '256kb' })` (`api/server/routes/tenant.js` in
 * the fork). Today the app-wide `express.json({ limit: '3mb' })` in `api/server/index.js` parses
 * the body first, so the route's own parser never runs and 3 MB is what is actually accepted.
 * The smaller, declared figure is the one honored here: it is what the route's author meant, and
 * removing the app-wide parser must not turn a long report into a 413 that loses it. The count
 * is the WHOLE request body, in bytes. */
const INBOX_BODY_LIMIT_BYTES = 256 * 1024;
/** Marks a cut made here. Neutral on purpose: this file has no tenant locale, and a cut at
 * these limits (a quarter of a megabyte of chat, a notification) is not an everyday event. */
const CUT_MARKER = "[...]";

import { tenantDir, tenantId } from "../../tenant/tenant-dir.mjs";
import { defaultStateDir } from "../../secrets/browser-gate-key.mjs";

/**
 * The title of a push whose caller named no sender: the tenant's persona name, or the
 * phrasebook's own word in the tenant's language when there is none. `tenant` may be null (a box
 * with no tenant checked out, as in this repo's own CI): the English word then.
 */
export function pushTitle(tenant) {
  return tenant?.persona?.name ?? chatStrings(tenant?.locale?.default).pushTitle;
}

// Lazy, and never fatal: the fallback title must not turn a message that is otherwise
// deliverable into a thrown error because the tenant file could not be read. Only a tenant that
// loaded is remembered, so a read that failed once is tried again by the next message.
let cachedTenant = null;
function fallbackTitle() {
  if (cachedTenant === null) {
    try {
      cachedTenant = loadTenant(tenantDir());
    } catch {
      return pushTitle(null);
    }
  }
  return pushTitle(cachedTenant);
}

const ENDPOINT = process.env.LIBRECHAT_INBOX_URL ?? "http://127.0.0.1:3080/api/tenant/inbox";
/** The head's resume route beside the inbox: same host, same sender token. */
const RESUME_ENDPOINT = process.env.LIBRECHAT_RESUME_URL ?? ENDPOINT.replace(/\/inbox$/, "/resume");
/** The host side of the Web Push volume the head's container mounts (`VERA_PUSH_STATE`,
 * `<state dir>/push` unless `render` was given another). Resolved on use, so importing this file
 * needs no tenant. */
const pushStateDir = () => process.env.VERA_PUSH_STATE ?? path.join(defaultStateDir(tenantId()), "push");
/** Why there is nothing to send to, when the cause is a missing setting rather than a head with no devices: the
 * volume the head writes subscriptions to is not where this process looks. Without it a service started with a
 * different `VERA_PUSH_STATE` than `veractl render` used would go silent and say "no subscriptions". */
function noSubscriptionsReason() {
  if (process.env.LIBRECHAT_PUSH_FILE || process.env.VERA_PUSH_STATE) return "no subscriptions recorded";
  const dir = pushStateDir();
  if (fs.existsSync(dir)) return "no subscriptions recorded";
  const reason = `no subscriptions recorded: the push state directory ${dir} does not exist; set VERA_PUSH_STATE to the directory the head mounts (install.env)`;
  console.error(`[librechat-say] ${reason}`);
  return reason;
}
/** Written by the api container through a bind mount, read here: the sender holds the VAPID
 * private key and the container never does. */
export const subscriptionFile = () => process.env.LIBRECHAT_PUSH_FILE ?? path.join(pushStateDir(), "subscriptions.json");
/** Which devices are looking at the chat right now, posted by every open page (push-routing.mjs). */
const presenceFile = () => process.env.LIBRECHAT_PRESENCE_FILE ?? path.join(path.dirname(subscriptionFile()), "presence.json");
const MOBILE_DELAY_MS = Number(process.env.PUSH_MOBILE_DELAY_MS ?? DEFAULT_MOBILE_DELAY_MS);
/** Where the head leaves close requests for this side to send (the container cannot:
 * the VAPID key is here), and the record of what was closed that the delayed wave consults. */
const closeDir = () => process.env.LIBRECHAT_CLOSE_DIR ?? path.join(path.dirname(subscriptionFile()), "close-requests");
const closedFile = () => process.env.LIBRECHAT_CLOSED_FILE ?? path.join(path.dirname(subscriptionFile()), "closed-tags.json");
const sentDir = () => process.env.LIBRECHAT_SENT_DIR ?? path.join(path.dirname(subscriptionFile()), "sent-tags");

/** The tenant this process serves, read fresh (a routing decision must not outlive a re-render in a long-lived
 * service). `deps.tenant` is the test seam and what a caller that already holds the tenant passes. */
function routingTenant(deps) {
  if (deps && "tenant" in deps && deps.tenant !== undefined) return deps.tenant;
  return loadTenant(tenantDir());
}

/** Keeps what belongs to the push recipient. A push that names nobody, and an entry that names nobody, match nothing. */
function forRecipient(userId) {
  const recipient = recipientOf(userId);
  const keep = (entry) => recipient !== null && entry?.userId === recipient;
  return { recipient, keep };
}

/** A push that names no person reaches nobody, said by the tag it would have had and never by its words. */
function unaddressed(payload) {
  logPush(`not sent: this push names no person (tag ${payload?.tag ?? "none"})`);
  return { sent: 0, failed: [], dropped: 0, reason: "the push names no person" };
}

/** Presence entries (`{ [deviceId]: { ..., userId } }`) of the recipient alone. */
const presenceOf = (presence, scope) => Object.fromEntries(Object.entries(presence ?? {}).filter(([, p]) => scope.keep(p)));

/** The inbox token of the recipient: the sender entry whose `userId` is the recipient's, else their own notice token, never another
 * user's (a recipient with neither is refused, saying who). */
function tokenFor(tenant, userId) {
  const recipient = recipientOf(userId);
  const sender = recipient === null ? undefined : (tenant.inbox?.senders ?? []).find((s) => s.userId === recipient);
  if (!sender) {
    const own = recipient === null ? null : noticeToken(recipient, tenant.id);
    if (own) return own;
    throw new Error(`no inbox sender for user ${recipient ?? "(none named)"}: this installation has several users and a message is posted only with the recipient's own sender token or notice token`);
  }
  const file = resolveCredentialPath(clientsDir(), tenant, tenant.credentials[sender.tokenRef]);
  try {
    const token = fs.readFileSync(file, "utf8").trim();
    if (!token) throw new Error("empty");
    return token;
  } catch {
    throw new Error(`no inbox token for user ${recipient} at ${file}`);
  }
}

/** Whether the head takes this sender's posts, asked without posting anything: an empty note is refused (400) only after the token is accepted. */
export async function probe(deps = {}) {
  const response = await fetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json", "x-tenant-token": tokenFor(routingTenant(deps), deps.userId) }, body: "{}" });
  if (response.status !== 400) throw new Error(`the inbox answered ${response.status}`);
  return response.status;
}

function parseArgs(argv) {
  const out = { json: false, probe: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg === "--text") out.text = next();
    else if (arg === "--text-file") out.textFile = next();
    else if (arg === "--from") out.from = next();
    else if (arg === "--conversation") out.conversationId = next();
    else if (arg === "--json") out.json = true;
    else if (arg === "--probe") out.probe = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

/**
 * Everything a closed chat needs, in one call: the message, then a push to every browser that
 * subscribed (with no chat to write in, the push is the message). The two are independent on purpose: the message is durable in Mongo whether or
 * not a push lands, and a dead push endpoint must not look like a failed write.
 *
 * `run` is the identifier of the dispatch run speaking, when one is: its notification is then
 * tagged `run-<run>`, so its start, its notes and its end replace one another, and one with no
 * conversation opens the tasks panel (`/c/new?task=<run>`).
 *
 * `preview` is the plain text a toast and a system notification show, for a caller whose message does not lead with what the person came for (a finished research run's note leads
 * with its heading and the question; its preview leads with the answer, `finish-notice.mjs`). Given none, it is the message reduced to plain text.
 *
 * `notification` (`{ from, text }`, from `notifications.mjs`) is what the system notification says when it is not the message's own
 * preview: the chat keeps the whole note, the lock screen its subject and one fact.
 *
 * `write: false` writes nothing in `conversationId`, which already holds what `notification` is about (a scheduled chat's answer):
 * the push is the one a written message would have had, and the head shows the person's open pages the same toast. A push every
 * device refused shows no toast, since the caller sends it again.
 *
 * Exported so the dispatch layer posts through one implementation instead of two.
 */
export async function say({ text, from, conversationId, run, push = true, userId, preview: given, notification, write = true } = {}, pushDeps = {}) {
  const tenant = routingTenant(pushDeps);
  const full = String(text ?? "").trim();
  if (write && !full) throw new Error("say: a message needs text");
  if (!write && !(conversationId && notification)) throw new Error("say: a push with nothing written needs its conversation and its words");
  /** The chat message keeps its markdown; every plain-text surface (the toast, the system
   * notification) is given this one reduction instead of reducing it on its own. */
  const preview = typeof given === "string" && given.trim() ? given.trim() : plainPreview(full);
  const envelope = { from, conversationId, ...(run ? { run } : {}) };
  const words = () => notification ?? { from: from ?? fallbackTitle(), text: preview };
  const body = clipToBytes(
    full,
    INBOX_BODY_LIMIT_BYTES - Buffer.byteLength(JSON.stringify({ text: "", preview, ...envelope })),
    CUT_MARKER,
  );
  /** The note as a notification of its own, for when there is no conversation to write it in. */
  const notify = async () => {
    const task = run && isTag(runTag(run)) ? run : null;
    const outcome = push
      ? await pushToEveryDevice({
        ...words(),
        path: appPath({ task }),
        tag: task ? runTag(task) : noteTag(randomUUID()),
      }, { ...pushDeps, tenant, userId })
      : { sent: 0, reason: "the push was turned off" };
    if (!outcome.sent) {
      const error = new Error(`the note names no conversation and reached no device: ${outcome.reason ?? outcome.failed?.join(", ")}`);
      /** Nobody has a device to send to, so asking again changes nothing: a caller with other notes behind this one can tell it from a failed send. */
      if (!outcome.failed?.length) error.code = NO_DEVICE;
      throw error;
    }
    return { notified: true, push: outcome };
  };
  /** The toast on the person's open pages, with no message behind it. Never fatal: the push is what carries the news. */
  const toast = async () => {
    try {
      const { from: title, text: line } = words();
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tenant-token": tokenFor(tenant, userId) },
        body: JSON.stringify({ notice: true, conversationId, from, preview: `${title}: ${line}` }),
      });
      if (!response.ok) logPush(`no toast: the inbox answered ${response.status}`);
    } catch (error) {
      logPush(`no toast: ${String(error.message ?? error)}`);
    }
  };
  /** The push that opens `id`, under its chat's tag. */
  const pushFor = async (id) => {
    try {
      return await pushToSubscribers({
        ...words(),
        conversationId: id,
        path: appPath({ conversationId: id }),
        /** One notification per conversation, the newest replacing the older (a run's own words:
         * one per run), so a handled one can be closed on every device by this name. */
        tag: run && isTag(runTag(run)) ? runTag(run) : chatTag(id),
      }, { ...pushDeps, tenant, userId });
    } catch (error) {
      /** A push that cannot be built (an id that is no tag) must not make a posted message look like
       * a failed write, as a dead push endpoint does not. */
      logPush(`push not sent: ${String(error.message ?? error)}`);
      return { sent: 0, reason: String(error.message ?? error) };
    }
  };
  if (!write) {
    const pushed = await pushFor(conversationId);
    if (!(pushed.sent === 0 && pushed.failed?.length)) await toast();
    return { conversationId, push: pushed };
  }
  if (!conversationId) return notify();
  const token = tokenFor(tenant, userId);
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-token": token },
    body: JSON.stringify({ text: body, preview, ...envelope }),
  });
  const payload = await response.text();
  /** The conversation was deleted since: the note still arrives. */
  if (response.status === 404) return notify();
  if (!response.ok) {
    /** The status is the useful half: 401 is a rotated or unrecognized token, 503 an
     * unconfigured deployment. */
    throw new Error(`inbox refused the message (${response.status}): ${payload.slice(0, 200)}`);
  }
  const result = JSON.parse(payload);
  if (push) result.push = await pushFor(result.conversationId);
  return result;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const logPush = (line) => process.stderr.write(`[push] ${line}\n`);

/**
 * Sends `payload` to `subscriptions` and drops the ones the push service reports dead. A
 * `410`/`404` is that verdict, and removing the entry here is what keeps the list from
 * growing into a list of failures. `Urgency: high` because this is a chat message: with the
 * default `normal`, an Android phone in Doze holds the push until its next maintenance window,
 * which reads as "the notification never came".
 */
async function deliver(subscriptions, payload, send) {
  const results = await Promise.all(subscriptions.map(async (subscription) => {
    try {
      return { subscription, ...(await send(subscription, payload, { urgency: "high" })) };
    } catch (error) {
      return { subscription, ok: false, gone: false, status: 0, detail: String(error.message ?? error) };
    }
  }));

  /** What reached a device is what a later close has to find (`push-close.mjs`'s ledger). */
  if (results.some((r) => r.ok)) recordPending(sentDir(), payload, results.filter((r) => r.ok).map((r) => r.subscription.endpoint));
  const gone = new Set(results.filter((r) => r.gone).map((r) => r.subscription.endpoint));
  if (gone.size > 0) {
    try {
      const current = readJson(subscriptionFile(), []);
      const live = current.filter((s) => !gone.has(s.endpoint));
      fs.writeFileSync(subscriptionFile(), `${JSON.stringify(live, null, 2)}\n`, { mode: 0o600 });
    } catch {
      /** Losing the cleanup is harmless: the next send retries the same dead endpoints. */
    }
  }
  return {
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).map((r) => `${r.status}${r.detail ? ` ${r.detail}` : ""}`),
    dropped: gone.size,
  };
}

/**
 * Fans the same note out over Web Push, routed like Slack does (`push-routing.mjs`): devices
 * he is not looking at are notified, a phone waits behind an active desktop. The VAPID
 * private key stays on the host (the api container runs third-party MCP servers and a
 * browser), so the container only records subscriptions and presence and this side signs and
 * sends.
 *
 * `deps` are test seams: `send` replaces the network call, `schedule` the detached process
 * that sends the delayed second wave, `now` the clock.
 */
export async function pushToSubscribers(payload, { now = Date.now(), send = sendPush, schedule = scheduleEscalation, userId, tenant: given } = {}) {
  const message = stamped(payload, now);
  const scope = forRecipient(userId);
  if (scope.recipient === null) return unaddressed(message);
  const subscriptions = readJson(subscriptionFile(), []);
  const mine = Array.isArray(subscriptions) ? subscriptions.filter(scope.keep) : [];
  if (mine.length === 0) {
    return { sent: 0, reason: noSubscriptionsReason() };
  }

  const plan = planPush({ subscriptions: mine, presence: presenceOf(readJson(presenceFile(), {}), scope), now, mobileDelayMs: MOBILE_DELAY_MS });
  const outcome = plan.now.length ? await deliver(plan.now, message, send) : { sent: 0, failed: [], dropped: 0 };
  const result = { ...outcome, plan: plan.reason };
  if (plan.later.length) {
    schedule({ payload: message, endpoints: plan.later.map((s) => s.endpoint), delayMs: plan.delayMs, scheduledAt: now, userId: scope.recipient });
    result.escalation = { devices: plan.later.length, afterMs: plan.delayMs };
  }
  logPush(`${plan.reason}; sent ${result.sent}, failed ${result.failed.length}, dropped ${result.dropped}${result.escalation ? `, ${result.escalation.devices} more in ${Math.round(plan.delayMs / 1000)}s if he leaves` : ""}`);
  return result;
}

/**
 * Sends `payload` to every recorded subscription at once, whatever the presence file says. Not
 * the chat's routing (`pushToSubscribers` holds a phone behind an active desktop): a decision
 * link has to reach every device, including the one he is looking at, because the page it opens
 * is the only place the question can be answered. Dead subscriptions are pruned
 * exactly as `deliver` does. `deps.send` is the test seam.
 */
export async function pushToEveryDevice(payload, { send = sendPush, now = Date.now(), userId, tenant: given } = {}) {
  const message = stamped(payload, now);
  const scope = forRecipient(userId);
  if (scope.recipient === null) return unaddressed(message);
  const subscriptions = readJson(subscriptionFile(), []);
  const mine = Array.isArray(subscriptions) ? subscriptions.filter(scope.keep) : [];
  if (mine.length === 0) {
    return { sent: 0, failed: [], dropped: 0, reason: noSubscriptionsReason() };
  }
  const outcome = await deliver(mine, message, send);
  logPush(`every device: sent ${outcome.sent}, failed ${outcome.failed.length}, dropped ${outcome.dropped}`);
  return outcome;
}

/** Whether a page of the recipient is in front of them now: what would be pushed is then on their screen. */
export function isLooking({ userId, now = Date.now(), tenant: given } = {}) {
  const scope = forRecipient(userId);
  return !shouldEscalate(presenceOf(readJson(presenceFile(), {}), scope), now);
}

/**
 * The user ids that have a push subscription, one each, read from the same file
 * `pushToSubscribers` sends to. Who an artifact shared with everyone is pushed to (`src/services/escalation/artifacts-watch.mjs`).
 */
export function subscriberIds() {
  const stored = readJson(subscriptionFile(), []);
  const ids = new Set();
  for (const entry of Array.isArray(stored) ? stored : []) if (recipientOf(entry?.userId)) ids.add(entry.userId);
  return [...ids];
}

/** The people who have a device here, with the address they signed in with: `[{ userId, email }]`, how a service that knows someone by address alone finds them. */
export function devicePeople() {
  let file;
  try {
    file = subscriptionFile();
  } catch {
    return []; // no tenant to find the push directory of
  }
  const stored = readJson(file, []);
  const people = new Map();
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (entry?.userId && typeof entry.email === "string") people.set(String(entry.userId), entry.email.trim().toLowerCase());
  }
  return [...people].map(([userId, email]) => ({ userId, email }));
}

/**
 * The delayed second wave. The caller may be a short-lived CLI (a worker's `librechat-say`),
 * so the wait happens in a detached copy of this file that outlives it: no long-lived service
 * and no queue file, just a process that sleeps and then decides.
 */
function scheduleEscalation(job) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--escalate"], {
    detached: true,
    stdio: ["pipe", "ignore", "inherit"],
    env: process.env,
  });
  child.stdin.end(JSON.stringify(job));
  child.unref();
}

/** Runs one delayed job: still nobody looking after `delayMs` means he left, so the devices
 * that were held back are notified now. Not if the notification was handled meanwhile (a
 * close went out for its tag or conversation after the job was scheduled): the
 * device it was held for would only be shown something he already dealt with. Exported for
 * the test; `deps` as in `pushToSubscribers`. */
export async function escalate(job, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), send = sendPush, tenant: given } = {}) {
  await sleep(job.delayMs);
  const scope = forRecipient(job.userId);
  if (!shouldEscalate(presenceOf(readJson(presenceFile(), {}), scope), now())) {
    logPush("escalation skipped: he is looking at the chat");
    return { sent: 0, skipped: true };
  }
  if (Number.isFinite(job.scheduledAt) && wasClosedSince(readClosed(closedFile()), job.payload, job.scheduledAt)) {
    logPush("escalation skipped: he handled it on another device");
    return { sent: 0, skipped: true, handled: true };
  }
  const wanted = new Set(job.endpoints);
  const held = readJson(subscriptionFile(), []).filter((s) => wanted.has(s.endpoint) && scope.keep(s));
  const outcome = held.length ? await deliver(held, job.payload, send) : { sent: 0, failed: [], dropped: 0 };
  logPush(`escalation: sent ${outcome.sent}, failed ${outcome.failed.length}, dropped ${outcome.dropped}`);
  return outcome;
}

/**
 * Closes the notifications under `tags` (and, for `conversationId`, the conversation's own
 * chat tag and whatever else it holds that a conversation answers for). Not routed by
 * presence, on purpose: the device he is looking at may have shown the very notification that was
 * just handled elsewhere, and a close is invisible. Two exclusions keep an idle close from
 * reaching a device with nothing to close, which on Chrome can draw the browser's own "updated in
 * the background" notice:
 *   - `exceptEndpoint`, the device that reported the click: it closed its own notification first;
 *   - every device that was not sent the tag (`sent-tags/`, the endpoints that took each push):
 *     a phone the push was held back from, or that refused it, is not sent a close for it.
 * What was never pushed (nothing in the ledger) sends nothing. The close is remembered in
 * `closed-tags.json` first, so a delayed second wave scheduled earlier never fires for it.
 *
 * With no record of who took a tag, nothing is sent: a close shows nothing, and Chromium may answer
 * one that found nothing with its own "updated in the background" notice.
 *
 * `deps.send` is the test seam, `deps.now` the clock.
 */
export async function closeNotifications({ tags = [], conversationId, exceptEndpoint, at, userId } = {}, { send = sendPush, now = Date.now(), tenant: given } = {}) {
  const request = parseCloseRequest({ tags, conversationId, exceptEndpoint, at: at ?? now }, now);
  if (!request) return { sent: 0, failed: [], dropped: 0, reason: "nothing to close" };
  /** A close that names its recipient (`userId`) reaches only that person's devices; one that does not, only the
   * devices the ledger says took the push. */
  const keep = userId === undefined ? () => true : forRecipient(userId).keep;
  recordClosed(closedFile(), request, request.at, now);
  const stored = readJson(subscriptionFile(), []);
  const subscriptions = Array.isArray(stored) ? stored.filter(keep) : [];
  const mine = new Set(subscriptions.map((s) => s.endpoint));
  /** tag -> the endpoints that hold it. A close naming its user leaves another user's ledger entries in place. */
  const wanted = new Map(takePending(sentDir(), request, userId === undefined ? {} : { owns: (endpoint) => mine.has(endpoint) }).map(({ tag, endpoints }) => [tag, new Set(endpoints)]));
  if (wanted.size === 0) return { sent: 0, failed: [], dropped: 0, reason: "nothing pending under those tags" };
  if (subscriptions.length === 0) {
    return { sent: 0, failed: [], dropped: 0, reason: "no subscriptions recorded" };
  }
  /** Devices that share a tag list share one push. */
  const groups = new Map();
  for (const subscription of subscriptions) {
    if (subscription.endpoint === request.exceptEndpoint) continue;
    const held = [...wanted].filter(([, endpoints]) => endpoints.has(subscription.endpoint)).map(([tag]) => tag);
    if (!held.length) continue;
    const key = held.join("\n");
    if (!groups.has(key)) groups.set(key, { tags: held, subscriptions: [] });
    groups.get(key).subscriptions.push(subscription);
  }
  const outcome = { sent: 0, failed: [], dropped: 0 };
  for (const group of groups.values()) {
    const result = await deliver(group.subscriptions, closePayload({ tags: group.tags, conversationId: request.conversationId, at: request.at }), send);
    outcome.sent += result.sent;
    outcome.failed.push(...result.failed);
    outcome.dropped += result.dropped;
  }
  logPush(`close ${[...wanted.keys()].join(",")}: sent ${outcome.sent}, failed ${outcome.failed.length}, dropped ${outcome.dropped}`);
  return outcome;
}

/** Whether what was pushed under `tag` still stands on a device: the ledger holds it until something closes it. */
export const notificationStanding = (tag) => fs.existsSync(path.join(sentDir(), `${tag}.json`));

/** Sends the closes the head asked for (its route cannot: the VAPID key is on this side). Run on
 * a timer by the escalation service, the one long-lived process on the host that already holds
 * this module; returns how many requests it handled. */
export function drainClosures(deps = {}) {
  return drainCloseRequests({
    dir: closeDir(),
    handle: (request) => closeNotifications(request, deps),
    log: logPush,
  });
}

/** A push is not sent without the tag that lets it be closed. A programming error, so it throws
 * (and a caller's own handler logs it) rather than falling back to a tag nobody would think to
 * close. `at` is when the sender decided to send, which the worker puts on the notification so
 * a late close can tell it from a newer one.
 *
 * Where the tap lands is a path of this app (`path`, `push-path.mjs`), never an address: a payload with a
 * `url`, or a `path` that leaves this origin, is refused here, once, for every sender. The limits of a notification's
 * title and text (`notifications.mjs`) are held here too, for whatever a sender was handed in words of its own. */
function stamped(payload, now) {
  if (!isTag(payload?.tag)) throw new Error("a push needs a tag: chat-<conversation>, run-<run>, gate-<gate> or browser-ask-<tool use>");
  if (payload.url !== undefined) throw new Error("a push opens a path of the app (`path`), never an address (`url`)");
  if (payload.path !== undefined && !isAppPath(payload.path)) throw new Error("a push's path must be a path of this app, not an address of another origin");
  return {
    ...payload,
    ...(payload.from === undefined ? {} : { from: clipLine(payload.from, TITLE_MAX) }),
    ...(payload.text === undefined ? {} : { text: clipLine(payload.text, TEXT_MAX) }),
    at: payload.at ?? now,
  };
}

/**
 * Fire-and-forget for callers whose real job is something else (a finishing run, a worker
 * tool). A chat that is down must never fail the work it was reporting on, so this resolves
 * to null and returns the reason instead of throwing.
 */
export async function sayQuietly(args) {
  try {
    return { ok: true, result: await say(args) };
  } catch (error) {
    return { ok: false, error: String(error.message ?? error) };
  }
}

/**
 * Asks the head to start a conversation's next turn because the person handed a browser back (* `api/server/services/tenantResume.js` in the fork). `requestedBy` is the handoff's: `vera` always resumes, `person` (a
 * take-control from the panel) only when the conversation's latest turn used `mount`. Answers the head's `{ resumed, reason? }`,
 * a conversation that is gone or has no agent included; a refused token or a failing head throws.
 */
export async function resume({ conversationId, userId, handoffId, requestedBy, profile, mount = null, label = null, answer = null, fallback = null }, deps = {}) {
  const tenant = routingTenant(deps);
  const response = await fetch(RESUME_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-token": tokenFor(tenant, userId) },
    body: JSON.stringify({ kind: "handoff", conversationId, handoffId, requestedBy, profile, ...(mount ? { mount } : {}), ...(label ? { label } : {}), ...(answer ? { answer } : {}), ...(fallback ? { fallback } : {}) }),
  });
  const payload = await response.text();
  let body = {};
  try {
    body = JSON.parse(payload);
  } catch {
    /* not JSON: the status below says what happened */
  }
  if (!response.ok && response.status !== 404 && response.status !== 409) {
    throw new Error(`the head refused the resume (${response.status}): ${payload.slice(0, 200)}`);
  }
  return { resumed: body.resumed === true, ...(typeof body.reason === "string" ? { reason: body.reason } : {}) };
}

/** {@link resume} that never throws, for the handoff's poller: `{ ok, result }` or `{ ok: false, error }`. */
export async function resumeQuietly(args, deps) {
  try {
    return { ok: true, result: await resume(args, deps) };
  } catch (error) {
    return { ok: false, error: String(error.message ?? error) };
  }
}

async function main() {
  if (process.argv[2] === "--escalate") {
    await escalate(JSON.parse(fs.readFileSync(0, "utf8")));
    return;
  }
  const args = parseArgs(process.argv.slice(2));

  // Run by hand on the host, for nobody in particular: it speaks to the installation's owner.
  const userId = ownerUserIdOf(routingTenant());
  if (args.probe) {
    const result = await probe({ userId }).then((status) => ({ ok: true, status }), (error) => ({ ok: false, error: String(error.message ?? error) }));
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
  }

  let text = args.text;
  if (args.textFile) {
    text = args.textFile === "-"
      ? fs.readFileSync(0, "utf8")
      : fs.readFileSync(args.textFile, "utf8");
  }
  const result = await say({ text, from: args.from, conversationId: args.conversationId, userId });
  console.log(args.json ? JSON.stringify(result) : result.notified ? `notified ${result.push.sent} device(s): no conversation to post into` : `${result.deferred ? "queued" : "posted"} ${result.messageId} into ${result.conversationId}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(String(error.message ?? error));
    process.exit(1);
  });
}
