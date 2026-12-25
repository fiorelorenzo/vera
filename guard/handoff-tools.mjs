// The two tools a browser mount adds for its own Chrome profile when its args carry `--handoff-tools`:
//
//   request_handoff({ reason, steps?, page? })  hands this mount's profile screen to the person, for a login wall, a one-time code or a CAPTCHA.
//   end_handoff()                       closes the handoff the voice opened, when the person writes in chat that they are done.
//
// They are not a second implementation of the handoff. The escalation service serves `/handoff/<profile>` (one profile fixed by the
// URL, the person's signed identity checked against the tenant file, the one open handoff per profile, the push, `HUMAN_HAS_CONTROL` while it
// is open), and this module is its client: one JSON-RPC session over HTTP, the same two tools called by name. What it adds is only what
// decides WHICH profile and WHO: the URL names the mount's own profile (the head's renderer builds it from the mount, `BROWSER_HANDOFF_URL`)
// and the person is the signed-in user the head spawned this process for (`BROWSER_USER_ID`, `BROWSER_USER_EMAIL`), signed here with the
// head's identity key as the approval hook signs for the same service. The door is the head's key (`BROWSER_GATE_KEY`, the one the shim already
// presents to that service's other routes). Nothing the model passes names a profile or a person.
//
// Pure of the shim and import-light: the shim runs in the head's container where this directory is mounted and nothing else of the repo is.
import { identityHeaderFor, IDENTITY_HEADER } from "./identity-header.mjs";

export const HANDOFF_TOOL_NAMES = Object.freeze(["request_handoff", "end_handoff"]);

const REQUEST_HANDOFF = {
  name: "request_handoff",
  description:
    "Hand the live browser to the person for a login wall, a 2FA or one-time code, a CAPTCHA, or a confirmation you may not give yourself. "
    + "Call it yourself as soon as you hit one; never tell them to log in on their own. Their devices get a notification that opens the live screen "
    + "inside the app (also in its browser panel); there is no link to pass on, so tell them the screen is waiting in the app. It always opens the "
    + "browser profile this connector drives, never another. Returns `granted` and a `deadline` (UTC). It closes when they tap \"I'm done\", when you "
    + "call `end_handoff` after they say in chat they are done, or at `deadline`. One handoff at a time on this profile, shared with agents: a second "
    + "is refused with the reason. Never use it for a decision you can make, or to ask permission to continue.",
  inputSchema: {
    type: "object",
    properties: {
      reason: { type: "string", maxLength: 90, description: "What site and what is needed, at most 90 characters: it is the whole notification on the person's phone" },
      steps: { type: "array", maxItems: 10, items: { type: "string", maxLength: 200 }, description: "What the person has to do, one step a line: the app shows them beside the screen until they are done" },
      page: { type: "string", description: "http(s) URL of the page that needs them, e.g. the sign-in page; the screen opens on it. No #fragment: it is dropped on the way. Omit only if the window already shows it" },
    },
    required: ["reason"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

const END_HANDOFF = {
  name: "end_handoff",
  description:
    "Close the handoff you opened. Call it when they write in chat that they are done or the login worked, before you go back to the page; otherwise "
    + "the screen stays open to them until the deadline. Only a handoff you requested closes this way; one the person started from the browser panel "
    + "closes when they tap Done. Returns `closed: false` with the reason when none is open or it could not be closed: then it is still open, so say so.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

/** The two tool definitions for `tools/list`. */
export const handoffTools = () => [REQUEST_HANDOFF, END_HANDOFF];

/** The arguments the service is sent: only what each tool takes, so whatever else the model passes (a `profile`, above all) goes nowhere. */
function argumentsFor(name, args) {
  if (name !== "request_handoff") return {};
  const out = {};
  if (typeof args?.reason === "string") out.reason = args.reason;
  if (Array.isArray(args?.steps)) out.steps = args.steps;
  if (typeof args?.page === "string" && args.page !== "") out.page = args.page;
  return out;
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A client of one escalation handoff surface.
 * @param {{ env?: Record<string, string | undefined>, fetchFn?: typeof fetch, now?: () => number, timeoutMs?: number }} [opts] `env` is the shim's own environment.
 * @returns {{ call: (name: string, args: unknown, meta?: unknown) => Promise<{ isError: boolean, text: string }> }}
 */
export function createHandoffClient({ env = process.env, fetchFn = fetch, now = Date.now, timeoutMs = 30_000 } = {}) {
  let session = null;

  const post = async (body, extra = {}) => {
    const identity = identityHeaderFor({ uid: env.BROWSER_USER_ID, email: env.BROWSER_USER_EMAIL, aud: "escalation" }, env.VERA_IDENTITY_KEY, { now: now() });
    if (!identity) return { status: 0, reason: "identity" };
    const res = await fetchFn(env.BROWSER_HANDOFF_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${env.BROWSER_GATE_KEY}`,
        [IDENTITY_HEADER]: identity,
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON-RPC: the status says what it was */
    }
    return { status: res.status, json, sessionId: res.headers.get("mcp-session-id") };
  };

  async function open() {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "browser-guard", version: "1.0.0" } } });
    if (init.status !== 200 || !init.sessionId) return init;
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { "mcp-session-id": init.sessionId });
    session = init.sessionId;
    return init;
  }

  async function callOnce(name, args, meta) {
    if (!session) {
      const opened = await open();
      if (!session) return opened;
    }
    const conversationId = typeof meta?.["librechat/conversationId"] === "string" && CONVERSATION_ID.test(meta["librechat/conversationId"]) ? meta["librechat/conversationId"] : null;
    return post(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: argumentsFor(name, args), ...(conversationId ? { _meta: { "librechat/conversationId": conversationId } } : {}) } },
      { "mcp-session-id": session },
    );
  }

  return {
    async call(name, args, meta) {
      if (!HANDOFF_TOOL_NAMES.includes(name)) return { isError: true, text: `unknown tool: ${name}` };
      if (!env.BROWSER_HANDOFF_URL || !env.BROWSER_GATE_KEY) return { isError: true, text: "this browser connector is not set up to hand over its screen (no handoff service address). Tell the person and stop." };
      let answer;
      try {
        answer = await callOnce(name, args, meta);
        // The service forgot the session (it restarted): one new session, then the call again.
        if (answer.status === 404) {
          session = null;
          answer = await callOnce(name, args, meta);
        }
      } catch {
        session = null;
        return { isError: true, text: "the handoff service could not be reached. Say so; do not tell the person to log in on their own." };
      }
      if (answer.reason === "identity") return { isError: true, text: "this browser connector could not tell whose chat this is, so it cannot hand over the screen. Tell the person and stop." };
      if (answer.status === 401 || answer.status === 403) {
        session = null;
        return { isError: true, text: "the handoff service refused this account. Tell the person and stop." };
      }
      const result = answer.json?.result;
      if (answer.status !== 200 || !result) return { isError: true, text: `the handoff service answered ${answer.status || "nothing"}. Say so; do not tell the person to log in on their own.` };
      const text = (Array.isArray(result.content) ? result.content : []).filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
      return { isError: result.isError === true, text };
    },
  };
}

/**
 * What only the shim's own handoff client reads: the address of the escalation handoff surface, the identity key that signs for it and the
 * person it signs for. The browser server the shim spawns after the `--` (the HTTP client of a container browser, chrome-devtools-mcp) and anything
 * that server starts has no use for them, and a page the model drives must never be one bug away from a key that signs as any person.
 * (The head's key it presents, `BROWSER_GATE_KEY`, stays: the child asks the browser broker with it.)
 */
export const HANDOFF_ENV = Object.freeze(["BROWSER_HANDOFF_URL", "VERA_IDENTITY_KEY", "BROWSER_USER_ID", "BROWSER_USER_EMAIL"]);

/**
 * `env` as the child of the shim gets it: a copy without the handoff variables and without `also` (the other variables only the shim itself reads: the workspace address and bearer of `workspace-tools.mjs`).
 * Everything else (the browser token, the gate key the HTTP client asks the broker with) is the child's as before.
 */
export function childEnv(env = process.env, also = []) {
  const out = { ...env };
  for (const name of [...HANDOFF_ENV, ...also]) delete out[name];
  return out;
}
