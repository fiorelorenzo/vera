// Where a tap on a push notification lands: a path inside the head, never another origin.
//
// Every question and every message the product pushes opens the installed app (the PWA) on one of its own
// routes, so nothing is answered on a page outside the app. The deep links are:
//
//   /c/<conversationId>?task=<runId>         the tasks panel on that run
//   /c/new?task=<runId>                      the same, for a run that has no conversation
//   /c/new?spec=<voice>&matter=<key>         a matter of Vera's rounds, on the new chat of its voice
//   /c/new?browser=<profile>                 the browser panel on that profile
//   /c/new?browser=<profile>&control=1       ... with the screen control open
//   /c/new?browser=<profile>&ask=<gateId>    ... on that pending question (a password request, a browser question)
//   /c/new?ask=<gateId>                      a pending question that is neither a run's nor a profile's
//   /artifacts/<slug>                        an artifact
//   /projects/<id>, /share/<shareId>         what somebody was added to by name
//   /settings?area=features                  the installation's check (what stopped working, and when it works again)
//   /memory?view=maintenance                 the Memory page's Maintenance tab (the weekly digest of open questions and automatic changes)
//   /settings?area=connectors                the connectors, when one's maker changed its tools
//   /settings?area=usage                     the Spend table of the Models and accounts area (a usage-limit alert to an administrator)
//
// The service worker (`apps/librechat/client/sw/tenant-push.js`) opens or focuses an app window on the path and
// refuses everything else, and the sender (`dispatch-mcp/librechat-say.mjs`) refuses to send anything else, so a
// push can carry no address of another origin and no link that is itself a credential.

/** A path on this origin: one leading slash, no second one (that is a protocol-relative address), no backslash
 * (some browsers read it as a slash), no whitespace or control character. */
const APP_PATH = /^\/(?!\/)[^\s\\\u0000-\u001f\u007f]*$/;
export const MAX_PATH_CHARS = 512;

/** True for a string a notification may open. */
export const isAppPath = (value) => typeof value === "string" && value.length <= MAX_PATH_CHARS && APP_PATH.test(value);

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function withQuery(base, params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === false) continue;
    const text = value === true ? "1" : String(value);
    if (!SEGMENT.test(text)) throw new Error(`push path: ${key} is not a plain id`);
    query.set(key, text);
  }
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}

/**
 * The path a push opens. `conversationId` falls back to `new` (the head's new-chat route) so a deep link that
 * does not belong to a conversation still has a route to land on; the panels read their parameters on every one.
 * @param {{ conversationId?: string|null, task?: string|null, browser?: string|null, ask?: string|null, control?: boolean }} target
 */
export function appPath({ conversationId, task, browser, ask, control } = {}) {
  const conversation = conversationId ? String(conversationId) : "new";
  if (!SEGMENT.test(conversation)) throw new Error("push path: the conversation is not a plain id");
  const path = withQuery(`/c/${conversation}`, { task, browser, control: control ? true : undefined, ask });
  if (!isAppPath(path)) throw new Error("push path: not a path of this app");
  return path;
}

/** The path a usage-limit alert opens: the old Usage address, which the Models and accounts area keeps and scrolls to its spend table. */
export const usagePath = () => "/settings?area=usage";

/** The path a push about a refused key of the person's opens: Models and accounts, where their keys are. */
export const modelsPath = () => "/settings?area=models";

/** The path an installation-check push opens: the Features area of Settings, which shows the check's last result. */
export const healthPath = () => "/settings?area=features";

/** The path a push about an ended sign-in opens: the person's own connections, at that one. */
export const whoIsInPath = () => "/settings?area=who-is-in";
export const machinesPath = () => "/settings?area=my-connections&tab=machines";
export const connectionsPath = (server) => withQuery("/settings", { area: "my-connections", tab: "connectors", connection: server });

/** The path the weekly memory digest opens: the Maintenance tab of the Memory page. */
export const memoryMaintenancePath = () => "/memory?view=maintenance";

/** A matter of Vera's rounds on the new chat of its voice, as the screen's own "Open in chat" goes. */
export const matterPath = (voice, key) => withQuery("/c/new", { spec: voice, matter: key });
