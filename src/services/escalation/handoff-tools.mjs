// The browser handoff tools, in one place for the two services that answer them.
//
// The escalation service is where they live: it owns the handoff record, the gate, the screen route and the push (`handoff.mjs`), and it is the
// address a browser mount's `--handoff-tools`, the head's "take control", a connected machine's relay and a voice's `escalation` server all call
// (`handoff-mcp.mjs`, and the `/head/handoff/*` routes of `server.mjs`). The dispatch service still answers the same tools on the addresses a
// tenant file rendered before the move (`/mcp`, `/handoff/<profile>`, `/head`): it builds the same handlers from here, with its own copy of the
// served tenant, so the two cannot disagree about who may use which profile. That copy goes with the dispatch service.
//
// Every tool acts for the caller the head signed (`x-vera-identity`), never for a name in an argument: a profile is one person's
// (`profile-access.mjs`), so `request_handoff`, `end_handoff` and the panel's "take control" refuse a profile the caller may not use before any
// handoff is made, and `list_browser_profiles` is built from the profiles that caller may use alone.
import { mayUseProfileNamed, profileRecordsFile, readProfileRecords } from "../browser-broker/profile-access.mjs";
import { browserGateKeyFile, defaultStateDir, readBrowserGateKey } from "../../secrets/browser-gate-key.mjs";
import { LIST_BROWSER_PROFILES_TOOL, listBrowserProfiles } from "./browser-profiles-tool.mjs";
import { headRequestHandoff } from "./head-handoff.mjs";
import { machineHandoff, machineRequester } from "./machine-handoff.mjs";

export { machineRequester };

/** The capability every one of these tools asks. */
export const BROWSER_USE = "browser.use";

export const REQUEST_HANDOFF_TOOL = {
  // Named after what it does, not after the transport: the model asks for a handoff, it does not know or care that a confirmation gate carries it.
  name: "request_handoff",
  description: "Hand the live browser to the owner for a login wall, a 2FA or one-time code, a CAPTCHA, or a confirmation you may not give yourself. Call it yourself as soon as you hit one; never tell them to log in on their own. Their devices get a notification that opens the live screen inside the app (also in its browser panel); there is no link to pass on, so tell them the screen is waiting in the app. Returns `granted` and a `deadline` (UTC). It closes when they tap \"I'm done\", when you call `end_handoff` after they say in chat they are done, or at `deadline`. One handoff at a time on this profile, shared with agents: a second on it is refused with the reason. Never use it for a decision you can make, or to ask permission to continue.",
  inputSchema: {
    type: "object",
    properties: {
      profile: { type: "string", description: "chrome-profiles profile name exactly as `chrome-profiles list` shows it; never invent one" },
      reason: { type: "string", maxLength: 90, description: "What site and what is needed, at most 90 characters: it is the whole notification on his phone (\"AWS sign-in: password and MFA code\")" },
      steps: { type: "array", maxItems: 10, items: { type: "string", maxLength: 200 }, description: "What he has to do, one step a line: the app shows them beside the screen until he is done" },
      page: { type: "string", description: "http(s) URL of the page that needs him, e.g. the sign-in page; the screen opens on it. No #fragment: it is dropped on the way. Omit only if the window already shows it" },
    },
    required: ["profile", "reason"],
  },
};

export const END_HANDOFF_TOOL = {
  name: "end_handoff",
  description: "Close the handoff you opened. Call it when they write in chat that they are done or the login worked, before you go back to the page; otherwise the screen stays open to them until the deadline. Only a handoff you requested closes this way; an agent's closes when they answer it. Returns `closed: false` with the reason when none is open, several are, or it could not be closed: then it is still open, so say so.",
  inputSchema: { type: "object", properties: { profile: { type: "string", description: "Which profile's handoff to close. Omit for the one this conversation opened" } } },
};

export { LIST_BROWSER_PROFILES_TOOL };

/** What a voice mounting the service whole is offered. */
export const HANDOFF_TOOLS = [REQUEST_HANDOFF_TOOL, END_HANDOFF_TOOL, LIST_BROWSER_PROFILES_TOOL];

/** The names above: the tools the escalation server serves to a voice. */
export const HANDOFF_TOOL_NAMES = Object.freeze(HANDOFF_TOOLS.map((tool) => tool.name));

/** The panel's "take control": only on the head's own surface, never on what a model reaches. */
export const HEAD_REQUEST_HANDOFF_TOOL = {
  name: "head_request_handoff",
  description: "Take control of a browser profile's screen from the head's browser panel: starts the same screen handoff as request_handoff, for the signed-in user who tapped the button. `profile` is the name the panel was given for that profile. Returns { granted: true, deadline } (the screen is then shown in the panel, over the head's own session: no link exists) or { granted: false, reason }. Refused when features.browserPanel is off.",
  inputSchema: {
    type: "object",
    properties: { profile: { type: "string" }, conversationId: { type: "string" }, page: { type: "string", description: "A web address (http or https) the screen opens on" } },
    required: ["profile"],
  },
};

/**
 * What `/handoff/<profile>` lists: `request_handoff` and `end_handoff` and nothing else, with the profile fixed by the URL. A client voice drives one Chrome profile of
 * its own and reaches a login wall in it exactly as `chat` does, but it may not open the owner's browser or another client's: the boundary is the URL each side
 * is handed, not a prompt asking it to stay in its lane.
 */
export function handoffScopeTools(profile) {
  const { profile: _fixed, ...properties } = REQUEST_HANDOFF_TOOL.inputSchema.properties;
  return [
    {
      ...REQUEST_HANDOFF_TOOL,
      description: `${REQUEST_HANDOFF_TOOL.description} It always opens the \`${profile}\` profile, the one you drive.`,
      inputSchema: { type: "object", properties, required: ["reason"] },
    },
    { ...END_HANDOFF_TOOL, inputSchema: { type: "object", properties: {} } },
  ];
}

/** Where the browser broker answers `POST /ensure` (the shim's own default; the compose services share the host's network). */
const DEFAULT_BROKER_URL = "http://127.0.0.1:8322/ensure";

/**
 * The handlers of one service.
 * @param {object} deps
 * @param {() => object} deps.tenant the tenant as the file holds it now (an access change, a new mount, shows without a restart)
 * @param {() => { list: Function, up?: Function, screenDriver?: Function }} deps.browserProfiles the harness's browser profiles
 * @param {(args: object) => Promise<object>} deps.requestHandoff `handoff.mjs`
 * @param {(args: object) => Promise<object>} deps.endHandoff `handoff.mjs`
 * @param {(flag: string) => boolean} deps.tenantFeature `handoff.mjs`
 * @param {() => { s: { panelHandoffReason: string } }} deps.tenantText `handoff.mjs`
 * @param {(line: string) => void} [deps.log]
 * @param {NodeJS.ProcessEnv} [deps.env]
 */
export function createHandoffTools({ tenant, browserProfiles, requestHandoff, endHandoff, tenantFeature, tenantText, log = (line) => process.stderr.write(`${line}\n`), env = process.env }) {
  /**
   * A browser profile is one person's: the profile may be a mount's (by its own `identity`) or one made in Settings (the same list the panel shows,
   * `profile-access.mjs`), and on several users it has to be one this caller may use. Null when it is.
   */
  const profileRefusal = (caller, profile) =>
    mayUseProfileNamed(tenant(), caller, String(profile ?? ""), readProfileRecords(profileRecordsFile(tenant().id, env))) ? null : "this browser profile is not available to this account";

  /** The installation's browser profiles; empty when it has none. */
  async function browserRegistry() {
    const listed = await browserProfiles().list().catch(() => null);
    return listed?.enabled !== false && Array.isArray(listed?.profiles) ? listed.profiles : [];
  }

  /**
   * Starts the profile when it is off; the screen cannot be handed over otherwise. A profile is a `docker run`, and the Docker socket's guard belongs to the browser broker
   * alone: this asks the broker, as the browser shim does before every call.
   */
  async function ensureProfileUp(profile) {
    const harness = browserProfiles();
    const known = (await browserRegistry()).find((p) => p.name === profile);
    if (!known || known.up) return;
    if (typeof harness.screenDriver === "function") {
      const key = readBrowserGateKey(env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenant().id)));
      const res = await fetch(env.BROWSER_BROKER_URL || DEFAULT_BROKER_URL, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-browser-gate-key": key } : {}) }, body: JSON.stringify({ profile }), signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`the browser broker could not start profile ${profile} (${res.status})`);
      return;
    }
    const started = await harness.up({ name: profile });
    if (started?.enabled === false) throw new Error(started.reason);
  }

  /** `list_browser_profiles`, `end_handoff` and `request_handoff` for a voice that mounts the service whole. */
  async function callTool(name, args, conversationId, caller) {
    if (name === "list_browser_profiles") {
      return listBrowserProfiles({ tenant: tenant(), caller, registry: browserRegistry, records: () => readProfileRecords(profileRecordsFile(tenant().id, env)) });
    }
    if (name === "end_handoff") {
      try {
        if (args?.profile) {
          const refused = profileRefusal(caller, args.profile);
          if (refused) return { isError: false, text: JSON.stringify({ closed: false, reason: refused }) };
        }
        return { isError: false, text: JSON.stringify(await endHandoff({ profile: args?.profile, caller, conversationId })) };
      } catch (e) {
        return { isError: true, text: String(e.message || e) };
      }
    }
    if (name === "request_handoff") {
      if (!args?.profile) return { isError: true, text: "profile is required" };
      if (!args?.reason) return { isError: true, text: "reason is required: one line naming what this is for and what he is expected to do" };
      const refused = profileRefusal(caller, args.profile);
      if (refused) return { isError: false, text: JSON.stringify({ granted: false, reason: refused }) };
      try {
        const result = await requestHandoff({ profile: args.profile, reason: args.reason, steps: args.steps, requestedBy: "vera", conversationId, page: args.page, userId: caller.userId });
        if (!result.granted) return { isError: false, text: JSON.stringify({ granted: false, reason: result.reason }) };
        // Deliberately not awaited past this point: `result.outcome` can run for the length of the handoff window, and holding this tool call open for it would hit the same MCP
        // client timeout `browser-gate.mjs` already measured (~2 minutes) against a blocking gate. The reply, when it comes, reaches this same chat through `requestHandoff`'s own
        // announcement, not through this call returning late.
        //
        // No address of the screen is returned, or exists: the screen opens inside the head, for the signed-in person, through the notification this raises or the browser panel.
        // The model is told so, and holds nothing it could leak.
        result.outcome.catch((e) => log(`handoff ${result.id} outcome failed: ${e.message}`));
        return { isError: false, text: JSON.stringify({ granted: true, deadline: result.deadline, opensIn: "the app: the owner was notified and the screen is in the browser panel" }) };
      } catch (e) {
        return { isError: true, text: String(e.message || e) };
      }
    }
    return { isError: true, text: `unknown tool: ${name}` };
  }

  /** The tools of `/handoff/<profile>`: the profile is the URL's, never the call's. A connected machine's agent (the head's relay names it) closes and opens its own handoffs (`machine-handoff.mjs`). */
  async function callScoped(profile, name, args, conversationId, caller, machine = null) {
    if (name !== "request_handoff" && name !== "end_handoff") return { isError: true, text: `unknown tool: ${name}` };
    if (machine) {
      try {
        return await machineHandoff(name, args, { profile, machine, caller, refusal: profileRefusal, requestHandoff, endHandoff, log });
      } catch (e) {
        return { isError: true, text: String(e.message || e) };
      }
    }
    // The profile is overwritten, never defaulted: whatever the model passed is ignored.
    return callTool(name, { ...args, profile }, conversationId, caller);
  }

  /** The panel's "take control" for the person who tapped it. */
  async function callHead(args, caller) {
    const refused = profileRefusal(caller, args?.profile);
    if (refused) return { isError: false, text: JSON.stringify({ granted: false, reason: refused }) };
    return headRequestHandoff(args ?? {}, { userId: caller.userId, ensureUp: ensureProfileUp, enabled: () => tenantFeature("browserPanel"), reason: () => tenantText().s.panelHandoffReason, requestHandoff, log });
  }

  return { profileRefusal, callTool, callScoped, callHead };
}
