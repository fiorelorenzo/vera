// The browser panel's "take control", the one write the panel offers.
//
// It lives on the dispatch server's /head surface (`server.mjs`), the URL only the head's own routes are given, so
// nothing the model writes can reach it. It starts the same screen handoff `request_handoff` starts, for the signed-in
// person who tapped the button. The chat voice cannot close it: it is recorded as requested by the person (`requestedBy: "person"`), so `end_handoff`, which only
// closes a handoff Vera asked for, refuses it, and a page's text that talks the model into calling it cannot end the
// screen while he is typing. He ends it with "Done" in the screen (the escalation service's `/head/screen/done`, which
// closes a handoff his own tap opened at once), by his answer to the handoff's gate, or at its deadline. Refused when
// `features.browserPanel` is off. The reason the phone and the screen's gate show is the tenant's own wording for it and
// names no person.
//
// A profile that is off is started first (`ensureUp`, the harness adapter's `up`): the person tapped "take control" on a
// profile with nothing running, and the screen they asked for has to exist. A start that fails is the answer, in words.
//
// What it answers is `{ granted, deadline }` and never an address: the screen is shown inside the head over the signed-in
// session (`escalation/screen-route.mjs`), so there is no link to hand back.

const PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {{ profile?: unknown, conversationId?: unknown }} args
 * @param {{ userId?: string|null, enabled: () => boolean, reason: () => string, ensureUp?: (profile: string) => Promise<void>, requestHandoff: (args: object) => Promise<{ granted: boolean, reason?: string, deadline?: string, outcome?: Promise<unknown>, id?: string }> , log?: (line: string) => void }} deps
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export async function headRequestHandoff(args, { enabled, requestHandoff, reason, ensureUp = async () => {}, log = () => {}, userId = null }) {
  if (!enabled()) return { isError: true, text: "the browser panel is not enabled for this tenant" };
  const profile = String(args?.profile ?? "");
  if (!PROFILE.test(profile)) return { isError: true, text: "profile is required: the name the panel was given" };
  const conversationId = CONVERSATION.test(String(args?.conversationId ?? "")) ? String(args.conversationId) : null;
  const startedAt = Date.now();
  try {
    await ensureUp(profile);
  } catch (e) {
    log(`could not start ${profile} for a handoff: ${e.message}`);
    return { isError: false, text: JSON.stringify({ granted: false, reason: `the browser could not be started: ${String(e.message).slice(0, 200)}` }) };
  }
  const page = typeof args?.page === "string" && /^https?:\/\/\S+$/.test(args.page) ? args.page : null;
  const startedHandoffAt = Date.now();
  const result = await requestHandoff({ profile, reason: reason(), requestedBy: "person", conversationId, ...(page ? { page } : {}), ...(userId ? { userId } : {}) });
  if (!result.granted) return { isError: false, text: JSON.stringify({ granted: false, reason: result.reason }) };
  // What the person waits for on this side of the head, and where it went: the browser's start (none when it is running), then the handoff itself.
  log(`take control of ${profile} granted in ${Date.now() - startedAt} ms (browser ${startedHandoffAt - startedAt}, handoff ${Date.now() - startedHandoffAt})`);
  // Not awaited: the outcome runs for the length of the handoff window.
  Promise.resolve(result.outcome).catch((e) => log(`handoff ${result.id} outcome failed: ${e.message}`));
  return { isError: false, text: JSON.stringify({ granted: true, deadline: result.deadline, ...(result.asked ? { asked: result.asked } : {}) }) };
}
