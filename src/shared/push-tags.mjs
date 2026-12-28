// The identity of a push notification, so a handled one can be closed on every device.
//
// Every Web Push this product sends carries a `tag`. The service worker shows the notification
// under that tag (a newer push with the same tag replaces the older one on the device) and, when
// a `{ type: "close", tags: [...] }` push arrives, closes whatever it shows under those tags.
// The tag is therefore the only handle the host has on a notification that already left it, and
// it has to be computable from what the closer knows: a conversation id, a gate id, a tool-use
// id, a run identifier.
//
//   chat-<conversationId>   a chat message: one notification per conversation, the newest wins
//   note-<id>               a note that belongs to no conversation: one notification each
//   run-<identifier>        a dispatch run's own words (start, note, end) or its question
//   gate-<gateId>           an escalation gate's decision link
//   usage-<provider>-<window>-<percent>  a usage-limit alert to the administrators
//   memory-digest           the weekly memory digest: next week's replaces this one
//   browser-ask-<toolUseId> a browser action waiting for his yes in the chat
//   matter-<key>            a matter of Vera's rounds that cannot wait
//   health-<check>          the installation's own check: a part stopped working, and the same part working again
//
// Pure: no I/O. The sender (`dispatch-mcp/librechat-say.mjs`) and the head's close route
// (`api/server/routes/tenant.js` in the fork) both validate against the same shape.

/** `matter-<key>`: a matter of Vera's rounds that cannot wait. */
export const matterTag = (key) => `matter-${key}`;
export const chatTag = (conversationId) => `chat-${conversationId}`;
/** The `code` of the error `say` throws for a note with no conversation whose recipient has no device at all. */
export const NO_DEVICE = "no-device";
export const noteTag = (id) => `note-${id}`;
export const runTag = (identifier) => `run-${identifier}`;
export const gateTag = (gateId) => `gate-${gateId}`;
/** `usage-<provider>-<window>-<percent>`: one usage alert, so the next window's replaces it. */
export const usageTag = (providerId, windowId, percent) => `usage-${providerId}-${windowId}-${percent}`;
/** One tag for the weekly memory digest, so a new one replaces the last on a device. */
export const memoryDigestTag = () => "memory-digest";
export const ownKeyTag = (providerId) => `own-key-${String(providerId).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80)}`;
export const browserAskTag = (toolUseId) => `browser-ask-${toolUseId}`;
/** An ended sign-in of a connected service: one notification per service, taken down when it works again. */
export const connectionTag = (server) => `connection-${String(server).replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 100)}`;

/** A notice about one access of an app outside Vera: one per access and kind. */
export const outsideTag = (kind, id) => `outside-${kind}-${String(id).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 80)}`;

/** `health-<check>`: a check's break and its recovery share a tag, so the recovery replaces the break on the device. A check's name is any text; the tag keeps its letters and digits. */
export const healthTag = (check) => `health-${String(check).replace(/[^A-Za-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100) || "installation"}`;

/** What a tag may look like: an ASCII token, no spaces. Conversation, gate and tool-use ids are
 * UUIDs or short ids and a run identifier is `ENG-600` or `task-ab12cd34`. */
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,126}$/;

export const MAX_TAGS_PER_CLOSE = 20;

export const isTag = (value) => typeof value === "string" && TAG_PATTERN.test(value);
export const isConversationId = (value) => typeof value === "string" && ID_PATTERN.test(value);

/** The tags of a close request that are well-formed, deduplicated, at most `MAX_TAGS_PER_CLOSE`. */
export function cleanTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.filter(isTag))].slice(0, MAX_TAGS_PER_CLOSE);
}

/**
 * The payload of a close push. `conversationId` lets the worker also close what a conversation's
 * own tags do not name (a run's note, a browser question: both carry the conversation in their
 * data), except a gate's decision link, which only its answer closes. `at` is the host's clock
 * when the close was decided: the worker leaves a notification newer than that alone, so a close
 * delivered late never takes down the message that came after it.
 */
export function closePayload({ tags, conversationId, at }) {
  return {
    type: "close",
    tags: cleanTags(tags),
    ...(isConversationId(conversationId) ? { conversationId } : {}),
    at,
  };
}
