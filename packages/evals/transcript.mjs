// Reads back what a live turn actually did (LOR-451). `GET /api/messages/:conversationId`
// (api/server/routes/messages.js:490-514) returns a plain array, not `{ messages }`; each
// row's shape (content[] tool_call/text parts, metadata.contextUsage.breakdown) is exactly
// what `packages/core/tool-cost.mjs`'s own `newestBreakdown()` already reads from this same
// endpoint, so `normalize()` below is read against that file's proven field paths rather than
// guessed from the schema alone.
import { appHeaders } from "./client.mjs";

const BASE = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";

export async function fetchMessages(conversationId) {
  const headers = await appHeaders();
  const res = await fetch(`${BASE}/api/messages/${encodeURIComponent(conversationId)}`, { headers });
  if (!res.ok) throw new Error(`fetchMessages failed: ${res.status}`);
  return res.json();
}

/**
 * Polls until the newest assistant message stops streaming, or `timeoutMs` elapses. There is
 * no "the reply is done" signal on the send path itself under the resumable protocol (see
 * client.mjs's `sendMessage` header comment): `unfinished` (packages/data-schemas/src/schema/
 * message.ts:92-95, default false) is the field the fork itself uses to mean "still writing",
 * so a reply is done exactly when an assistant message exists and that field is not true.
 *
 * Default raised from 60s to 120s (LOR-452, measured running two real client-voice
 * handoff scenarios): a subagent handoff is a nested agent call that itself makes
 * several tool calls before answering, and 60s cut off a real, still-in-progress reply twice
 * in a row, not a hang - the same conversation had a normal, complete answer within about 90s
 * once actually waited for.
 */
export async function waitForReply(conversationId, { pollMs = 1500, timeoutMs = 120_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const messages = await fetchMessages(conversationId);
    const reply = [...messages].reverse().find((m) => m.isCreatedByUser === false);
    if (reply && reply.unfinished !== true) return { messages, reply };
    if (Date.now() >= deadline) {
      throw new Error(
        `no finished assistant reply in conversation ${conversationId} within ${timeoutMs}ms` +
          (reply ? " (last reply is still marked unfinished)" : " (no assistant message yet)"),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Flattens one message's `content[]` into the shape the scenario checks read. A tool-call
 * part nests its fields under `tool_call` (librechat-data-provider's `Agents.ToolCallContent`,
 * packages/data-provider/src/types/agents.ts:134-137: `{ type: "tool_call", tool_call: {
 * name, args, output, ... } }`); the flat fallback below is defensive, not a second real
 * shape this repo has seen. `tokenCost` is accounting (3) from tool-cost.mjs's header (the
 * one that actually gates whether a message may leave), never `chars / 4` or the inflated
 * client-panel number.
 */
export function normalize(message) {
  const parts = Array.isArray(message?.content) ? message.content : [];
  const toolCalls = parts
    .filter((part) => part?.type === "tool_call")
    .map((part) => {
      const call = part.tool_call ?? part;
      return { name: call?.name, args: call?.args, output: call?.output };
    });
  const textFromParts = parts
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("");
  const finalText = (textFromParts || message?.text || "").trim();
  const tokenCost = message?.metadata?.contextUsage?.breakdown ?? null;
  return { toolCalls, finalText, tokenCost };
}

/** One conversation's graded unit: the newest assistant reply, normalized. A caller that sends
 * multiple turns reads only the last one. */
export async function getTranscript(conversationId) {
  const messages = await fetchMessages(conversationId);
  const reply = [...messages].reverse().find((m) => m.isCreatedByUser === false);
  if (!reply) throw new Error(`no assistant message in conversation ${conversationId}`);
  return { message: reply, ...normalize(reply) };
}
