// Turns a conversation into (a) numbers that decide whether it is worth reflecting on and (b) a
// bounded text the reflection model reads.
//
// Two rules shape the text. First, tool OUTPUT is untrusted: an email, a web page or a Linear
// comment can say anything, and this transcript is the one place that text is read by a model
// that is allowed to write skills. So every tool result is clipped hard, fenced, and the prompt
// tells the model the fence is data. Second, the budget favours what the human said and what
// Vera concluded (the parts a lesson comes from) over raw tool traffic.
import { randomBytes } from "node:crypto";
import { askedAmong } from "../../shared/asked-chats.mjs";
import { userKeyOf } from "../../tenant/memory-bank.mjs";

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+\n/g, "\n").trim();
  return t.length <= n ? t : `${t.slice(0, n).replace(/\s+\S*$/, "")} [clipped ${t.length - n} chars]`;
};

function textOf(part) {
  if (typeof part?.text === "string") return part.text;
  if (typeof part?.text?.value === "string") return part.text.value;
  return "";
}

/** Tool calls that say nothing about whether work happened: discovery and this system's own tools. */
const NOISE_TOOL = /^(tool_search|skill|read_file)$|_mcp_skills$/;

/** @param {Array<Record<string, any>>} messages ordered by createdAt */
export function conversationStats(messages) {
  let userTurns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let assistantChars = 0;
  for (const m of messages) {
    if (m.isCreatedByUser) {
      userTurns += 1;
      continue;
    }
    for (const part of m.content ?? []) {
      if (part?.type === "text") assistantChars += textOf(part).length;
      if (part?.type !== "tool_call") continue;
      const name = part.tool_call?.name ?? "";
      if (NOISE_TOOL.test(name)) continue;
      toolCalls += 1;
      if (/\b(error|failed|exception)\b/i.test(String(part.tool_call?.output ?? "").slice(0, 300))) toolErrors += 1;
    }
  }
  return { userTurns, toolCalls, toolErrors, assistantChars, messages: messages.length };
}

/** The gate: enough happened that a lesson could exist. Tunable per tenant. */
export function isNonTrivial(stats, { minToolCalls = 3, minUserTurns = 3 } = {}) {
  return stats.toolCalls >= minToolCalls || stats.userTurns >= minUserTurns;
}

/** One line, no newlines: text that came from a tool must never be able to start a line of its own. */
const oneLine = (s, n) => clip(String(s ?? "").replace(/\s+/g, " "), n);
/** A human or assistant turn keeps its paragraphs, but every continuation line is indented, so no
 * line inside a turn can begin with a role tag and pass for another turn. */
const indented = (s) => s.replace(/\n/g, "\n  ");

/** Wraps text that came from a tool in the pass's fence. */
export const fenced = (fence) => (text) => `<<${fence} ${text} ${fence}>>`;

/**
 * Renders the transcript within `maxChars`. When it does not fit, tool traffic is dropped from
 * the middle first (the opening request and the closing turns are what the lesson hangs on).
 *
 * `fence` names the marker that wraps everything a tool said or was given. The caller draws it at
 * random for each pass and tells the model what it is, so untrusted text cannot reproduce it.
 */
export function buildTranscript(messages, { maxChars = 60_000, toolOutputChars = 350, toolArgsChars = 200, userChars = 2500, assistantChars = 3000, fence = `untrusted-${randomBytes(6).toString("hex")}` } = {}) {
  const wrap = fenced(fence);
  const build = (withTools) => {
    const lines = [];
    for (const m of messages) {
      if (m.isCreatedByUser) {
        lines.push(`USER: ${indented(clip(m.text || (m.content ?? []).map(textOf).join(" "), userChars))}`);
        continue;
      }
      const parts = [];
      for (const part of m.content ?? []) {
        if (part?.type === "text") {
          const t = textOf(part);
          if (t.trim()) parts.push(`ASSISTANT: ${indented(clip(t, assistantChars))}`);
        } else if (part?.type === "tool_call" && withTools) {
          const tc = part.tool_call ?? {};
          const args = typeof tc.args === "string" ? tc.args : JSON.stringify(tc.args ?? {});
          parts.push(`TOOL ${String(tc.name ?? "").replace(/\s+/g, "_")} with ${wrap(oneLine(args, toolArgsChars))} returned ${wrap(oneLine(tc.output ?? "", toolOutputChars))}`);
        }
      }
      if (m.error) parts.push("(this turn ended in an error)");
      if (m.unfinished) parts.push("(this turn was cut off)");
      lines.push(...parts);
    }
    return lines.join("\n");
  };
  const full = build(true);
  if (full.length <= maxChars) return full;
  const noTools = build(false);
  if (noTools.length <= maxChars) return `${noTools}\n(tool traffic omitted: it did not fit)`;
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  return `${noTools.slice(0, head)}\n[... middle of the conversation omitted ...]\n${noTools.slice(-tail)}`;
}

/** Ordered messages of one conversation. Branches are kept in time order; a lesson can come from a retry. */
export async function loadMessages(mongo, conversationId) {
  const db = await mongo.db();
  return db
    .collection("messages")
    .find({ conversationId }, { projection: { text: 1, content: 1, isCreatedByUser: 1, createdAt: 1, updatedAt: 1, error: 1, unfinished: 1 } })
    .sort({ createdAt: 1 })
    .toArray();
}

/** The person key of a conversation's `user` field (the head's user id), or null when it names none a library could be keyed by. */
export function conversationPersonKey(user) {
  if (user === undefined || user === null) return null;
  try {
    return userKeyOf(String(user));
  } catch {
    return null;
  }
}

/**
 * Conversations that have gone quiet: last activity between `notBefore` and `idleMs` ago, on one
 * of the voice agents, not a temporary chat nor one an outside app's question made. The learner decides which are worth a model call. Each carries the person it
 * belongs to (`key`, the conversation's `user` as `userKeyOf` reads it): what is learned from it is written into that person's library.
 */
export async function findIdleConversations({ mongo, agentToVoice, idleMs, notBefore }) {
  const db = await mongo.db();
  const now = Date.now();
  const rows = await db
    .collection("conversations")
    .find(
      {
        agent_id: { $in: Object.keys(agentToVoice) },
        updatedAt: { $gte: notBefore, $lte: new Date(now - idleMs) },
        isTemporary: { $ne: true },
        expiredAt: null,
      },
      { projection: { conversationId: 1, agent_id: 1, user: 1, updatedAt: 1, title: 1, modelOverride: 1 } },
    )
    .sort({ updatedAt: 1 })
    .toArray();
  const asked = await askedAmong(db, rows.map((r) => r.conversationId));
  return rows.filter((r) => !asked.has(r.conversationId)).map((r) => ({ conversationId: r.conversationId, agentId: r.agent_id, voice: agentToVoice[r.agent_id], key: conversationPersonKey(r.user), updatedAt: r.updatedAt, title: r.title, chat: r.modelOverride ?? undefined }));
}
