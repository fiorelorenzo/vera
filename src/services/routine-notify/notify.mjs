// Tells the owner what his scheduled chats did (and the fatigue rule).
//
// The head runs a schedule inside its api process and records every outcome as a `scheduleruns`
// row, but it has no completion hook and the web-push key lives outside the container, so
// nothing reaches the phone (`docs/develop/scheduling.md`). This module is the decision half: given the
// rows that changed since last time and the schedules the head has switched off, it says which
// messages to send and what to remember. It does no I/O of its own; `store.mjs` reads Mongo and
// `server.mjs` posts through `librechat-say.mjs`.
//
// What gets a message, and why. Each carries the two words of its notification (`services/notify/notifications.mjs`): the
// schedule's name and one fact.
//   success          a push alone, which opens the run's own conversation: the answer is already there, so nothing is written under
//                    it. It carries the first line of the answer, or says it is done when the answer is a card.
//                    A check with nothing to say sends nothing and is recorded as handled: an answer with no line and no card, or
//                    one whose first line is exactly the locale's `quiet` marker.
//   error            ONE message for the first failure after a success (or after a schedule was
//                    switched back on). A schedule that fails every night is not a notification
//                    every night; the switch-off below is the second and last message.
//   requires_action  the run is parked on an approval nobody is looking at. This is the one a
//                    silent system makes worst: the head keeps the checkpoint for 24 hours and
//                    then settles the run `interrupted`.
//   interrupted      the run stopped without a result (approval expired, crash, restart).
//   schedule off     the head disabled it (too many failures, no balance, a credential that needs
//                    him). Said once; switching it back on forgets it, so a second switch-off
//                    is said again and the failure count starts over, as in OpenBot's rule.
// `started`, `skipped_overlap` and `skipped_balance` rows are not outcomes and say nothing; a
// balance skip that repeats ends in the switch-off message.

import { chatStrings } from "../../render/chat-strings.mjs";
import { notificationsIn, clipLine, TEXT_MAX } from "../notify/notifications.mjs";

/** How many `${runId}:${status}` keys are remembered to survive the inclusive cursor. */
export const SEEN_LIMIT = 500;
/** How long a success waits for its answer to be saved before it counts as having answered nothing, and how long a refused push is asked again. */
export const ANSWER_WAIT_MS = 3600_000;
const ERROR_CLIP = 240;

/** The `code` of the error a sender throws for a push alone that every service it was sent to refused: nothing else says the run ended. */
export const PUSH_REFUSED = "push-refused";

/** The English phrasebook; `server.mjs` passes the tenant's (`chatStrings(locale).routine`). */
const DEFAULT_STRINGS = chatStrings("en").routine;

function clip(text, max) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A run's error as the person reads it: the head's own fixed texts in the phrasebook's words, anything else (a provider's or a tool's) clipped as it came. */
function errorText({ error, mcp }, strings) {
  // A run that waited for connectors that never answered is said by their names, not by the head's record of it.
  // A run that started without one, or one refused for something else too (a key, a sign-in), says its own error.
  const broken = (mcp ?? []).filter((outcome) => outcome.status !== "ready");
  const silent = /^mcp_unavailable:/.test(error ?? "") && broken.every((outcome) => outcome.detail === "not_answering") ? [...new Set(broken.map((outcome) => outcome.server))] : [];
  if (silent.length > 0) return clip(strings.notAnswering(silent.join(", ")), ERROR_CLIP);
  const flat = clip(error, ERROR_CLIP);
  return strings.errors?.[flat] ?? flat;
}

/** True when the answer's first line is the locale's quiet marker: case, surrounding space and a trailing full stop ignored, nothing else. */
export function isQuiet(line, strings) {
  if (!line || !strings.quiet) return false;
  const norm = (t) => t.trim().replace(/\.+$/, "").trim().toLowerCase();
  return norm(line) === norm(strings.quiet);
}

/** @returns {{ cursor: string|null, seen: string[], lastOutcome: Record<string,"success"|"error">, disabled: string[] }} */
export function emptyState() {
  return { cursor: null, seen: [], lastOutcome: {}, disabled: [] };
}

/**
 * @param {object} args
 * @param {Array<{_id: unknown, scheduleId: string, status: string, error?: string, conversationId?: string, updatedAt: Date|string}>} args.runs
 *   Rows with `updatedAt >= state.cursor`, any order.
 * @param {Array<{id: string, name?: string, disabledReason?: string}>} args.disabled
 *   Every schedule that is currently off with a reason, newest state, not just the new ones.
 * @param {Record<string, string>} args.names scheduleId -> display name, for the runs and the disabled.
 * @param {ReturnType<typeof emptyState>} args.state
 * @param {Record<string, string|false|null>|null} [args.resultLines] conversationId -> the first line of what the run answered, `""` for an answer that is
 *   only a card, `false` for one that wrote only before its last step, null for one with nothing to read; a chat with no entry has no saved answer yet. Null when the answers could not be read: each success then says it is done.
 * @param {typeof DEFAULT_STRINGS} [args.strings] `chatStrings(locale).routine`
 * @param {ReturnType<typeof notificationsIn>} [args.words] the notifications in the tenant's language
 * @returns {{ messages: Array<{key: string, text: string|null, pushOnly?: boolean, notification?: {from: string, text: string}, conversationId?: string, apply: (state: ReturnType<typeof emptyState>) => void}> }}
 *   `text` is written into the chat and pushed; `pushOnly` pushes `notification` and writes nothing; with neither, the run is only
 *   recorded. `apply` records one message as delivered. The caller applies them in order and stops at the
 *   first send that fails, so an undelivered message is planned again on the next tick.
 */
export function planNotifications({ runs, disabled, names, state, resultLines = {}, strings = DEFAULT_STRINGS, words = notificationsIn("en"), now = new Date() }) {
  const messages = [];
  const nameOf = (id) => names[id] ?? strings.unnamed;
  const seen = new Set(state.seen);
  const ordered = [...runs].sort((a, b) => new Date(a.updatedAt) - new Date(b.updatedAt) || String(a._id).localeCompare(String(b._id)));

  // `lastOutcome` as it will be after the messages planned so far, so two failures in one batch
  // (a catch-up after the notifier was down) produce one message, not two.
  const projected = { ...state.lastOutcome };
  // A schedule that is on again is forgotten: its next failure is a first failure, and a second
  // switch-off is news. `deliver` records the same forgetting in the state it returns.
  const nowDisabled = new Set(disabled.map((s) => s.id));
  const recovered = state.disabled.filter((id) => !nowDisabled.has(id));
  for (const id of recovered) delete projected[id];

  /** Schedules with a run whose answer is not saved yet: it and the later ones are planned on a later poll, in their order. */
  const waiting = new Set();
  for (const run of ordered) {
    const key = `${run._id}:${run.status}`;
    if (seen.has(key)) continue;
    const unsaved = run.status === "success" && resultLines !== null && run.conversationId != null && resultLines[run.conversationId] === undefined;
    if (waiting.has(run.scheduleId) || (unsaved && now - new Date(run.updatedAt) < ANSWER_WAIT_MS)) {
      waiting.add(run.scheduleId);
      continue;
    }
    /** The cursor stays at the oldest run still waited for, so the next poll reads it again. */
    const held = waiting.size > 0;
    const at = new Date(run.updatedAt).toISOString();
    const done = (state_) => {
      state_.seen = [...state_.seen, key].slice(-SEEN_LIMIT);
      if (!held) state_.cursor = at;
    };
    const name = nameOf(run.scheduleId);
    if (run.status === "success") {
      projected[run.scheduleId] = "success";
      const found = run.conversationId != null ? resultLines?.[run.conversationId] : undefined;
      /** Something to read that is not the result's own line (`false`) is said like an answer that could not be read: it is in the chat. */
      const unread = resultLines === null || found === false;
      const line = found === false ? undefined : found;
      /** There is an answer in the chat for the push to open. */
      const answered = run.conversationId != null && (unread || (line !== undefined && line !== null));
      messages.push({
        key,
        conversationId: run.conversationId,
        text: null,
        pushOnly: answered && !isQuiet(line, strings),
        /** A push the services refuse is asked again until then. */
        until: new Date(new Date(run.updatedAt).getTime() + ANSWER_WAIT_MS),
        notification: words.scheduleResult({ name, line, unread }),
        apply: (s) => { s.lastOutcome[run.scheduleId] = "success"; done(s); },
      });
    } else if (run.status === "error") {
      const first = projected[run.scheduleId] !== "error";
      projected[run.scheduleId] = "error";
      messages.push({
        key,
        conversationId: run.conversationId,
        text: first ? strings.failed(name, errorText(run, strings)) : null,
        notification: words.scheduleFailed({ name, reason: errorText(run, strings) }),
        apply: (s) => { s.lastOutcome[run.scheduleId] = "error"; done(s); },
      });
    } else if (run.status === "requires_action") {
      messages.push({ key, conversationId: run.conversationId, text: strings.approval(name), notification: words.scheduleApproval({ name }), apply: done });
    } else if (run.status === "interrupted") {
      messages.push({ key, conversationId: run.conversationId, text: strings.interrupted(name, errorText(run, strings)), notification: words.scheduleStopped({ name, reason: errorText(run, strings) }), apply: done });
    }
    // A run that went without a connector always says so, whatever its answer says: never quiet, never silent. One whose error already
    // names them is said once.
    const message = messages.at(-1);
    const missing = run.unanswered?.length && message?.key === key ? clip(strings.notAnswering(run.unanswered.join(", ")), ERROR_CLIP) : null;
    if (missing) {
      const found = run.conversationId != null ? resultLines?.[run.conversationId] : undefined;
      const line = typeof found === "string" && !isQuiet(found, strings) ? found : "";
      /* A success with an answer is pushed alone. With none, or one that says there is nothing to report, the chat would read as all
       * clear and gets the note. */
      if (!message.pushOnly) message.text = `${message.text ?? (run.status === "success" ? strings.success(name) : strings.failed(name, errorText(run, strings)))} ${missing}.`;
      message.notification = run.status === "success"
        ? words.scheduleResult({ name, line: `${missing}. ${line}`.trim() })
        : { ...message.notification, text: clipLine(`${missing}. ${message.notification.text}`, TEXT_MAX) };
    }
    // Everything else is not an outcome: it advances nothing and is cheap to read again.
  }

  const known = new Set(state.disabled);
  for (const schedule of disabled) {
    if (known.has(schedule.id)) continue;
    const name = schedule.name ?? nameOf(schedule.id);
    messages.push({
      key: `disabled:${schedule.id}`,
      text: strings.disabled(name, strings.reasons[schedule.disabledReason] ?? null),
      notification: words.scheduleOff({ name, reason: strings.reasons[schedule.disabledReason] }),
      apply: (s) => { s.disabled = [...new Set([...s.disabled, schedule.id])]; },
    });
  }
  return { messages, recovered };
}

/**
 * Applies the plan: sends each message with text, in order, records it, and stops at the first
 * send that throws (nothing after it is recorded, so it is planned again next tick). Silent
 * messages (no `text` and no `pushOnly`: a repeated failure, a quiet success) are recorded without a send.
 *
 * `persist(state)` is awaited after each recorded message; if it throws, delivery stops and the
 * error propagates (the caller must not keep sending into state it cannot save).
 * @returns {Promise<{ sent: number, failed: string|null, state: ReturnType<typeof emptyState> }>}
 */
export async function deliver({ plan, state, send, persist = async () => {}, now = new Date() }) {
  const next = structuredClone(state);
  for (const id of plan.recovered) {
    next.disabled = next.disabled.filter((x) => x !== id);
    delete next.lastOutcome[id];
  }
  let sent = 0;
  for (const message of plan.messages) {
    if (message.text != null || message.pushOnly) {
      try {
        await send({ text: message.text, conversationId: message.conversationId, notification: message.notification });
      } catch (error) {
        // A device that refuses for an hour is not asked for ever: the messages behind it must go out.
        if (!(error?.code === PUSH_REFUSED && now >= message.until)) return { sent, failed: String(error?.message ?? error), state: next };
      }
      sent += 1;
    }
    message.apply(next);
    // After every message, not once at the end: a crash, a SIGTERM or a full disk part-way
    // through a batch must cost at most the one message in flight, never the whole batch again.
    await persist(next);
  }
  return { sent, failed: null, state: next };
}
