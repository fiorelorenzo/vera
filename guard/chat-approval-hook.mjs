// The head's PreToolUse hook for the browser mounts: a gated browser call is asked in the chat, in
// the live browser card, through LibreChat's own tool-approval pause, instead of on a phone page.
//
// Loaded by the head from `endpoints.agents.toolApproval.hooks` of the rendered `librechat.yaml`
// (`src/render/render-librechat.mjs`), from the same read-only mount as the shim
// (`/app/browser-guard`). The module contract is `hookLoader.ts`'s in the fork: the default
// export is `(options) => (context) => async (input) => HookOutput`.
//
//   options  { gateUrl, servers }  the escalation service's `/browser-gate` base and, per browser
//                                  mount, the CDP port of its Chrome (from its `--browserUrl`)
//   context  { userId, userEmail, conversationId, ... }  what the head knows about the run. `userEmail` is the
//                                  signed-in user's address: with it and `VERA_IDENTITY_KEY` the
//                                  hook signs who is asking (`x-vera-identity`, aud `escalation`), which
//                                  an installation with several users demands; without it no header is sent
//   input    { toolName, toolInput, toolUseId, ... }  one call about to run
//
// What it answers: `{}` (abstain) for anything that is not a gated call of a browser mount (a
// read, any other server), and for a gated one the verdict of `POST <gateUrl>/preflight`:
// `allow` -> `{}`, `ask` -> `{ decision: "ask", reason, allowedDecisions: ["approve", "reject"] }`
// (the head pauses and the card asks), `deny` -> `{ decision: "deny", reason }`. Every failure to
// get an answer is a `deny`, never a throw: a hook that throws is no verdict to the SDK (`ToolNode`),
// which then asks with a card that names no reason where approval is on and lets the call through
// unasked where it is off. Only `approve` and `reject` are offered: an edited or a free-text answer
// would run something nobody asked about, and the approval is bound to the exact call that was asked.
//
// This is the question; the shim (`mcp-shim.mjs`) is still the guard that holds. A call this hook
// lets through, or that never reached it, still meets the shim's own check, which approves a gated
// call only against the one-shot yes the chat recorded for it (`browser-gate-route.mjs`).

import { GATED_TOOLS, isBrowserMount } from "./gated-tools.mjs";
import { IDENTITY_HEADER, identityHeaderFor } from "./identity-header.mjs";

// A tool of an MCP server is named `<tool>_mcp_<server>` in the head.
const MCP_JOIN = "_mcp_";

const PREFLIGHT_TIMEOUT_MS = 5000;

const refuse = (why) => ({
  decision: "deny",
  reason: `The browser guard could not be asked (${why}), so this action did not run. Tell the person what you were about to do and that you could not ask; do not try again or look for another route.`,
});

/** `{ tool, server }` of a head tool name, or null when it is not an MCP tool. */
export function splitToolName(name) {
  if (typeof name !== "string") return null;
  const at = name.indexOf(MCP_JOIN);
  if (at <= 0 || at + MCP_JOIN.length >= name.length) return null;
  return { tool: name.slice(0, at), server: name.slice(at + MCP_JOIN.length) };
}

// The head adds an `intent` argument to every tool the model sees (the fork's `describeIntent`,
// `packages/api/src/agents/intent.ts`) and strips it before the MCP call, so the shim never sees it.
// The approval is bound to a hash of the arguments the shim will send, so the hook drops it too:
// with it, the yes in the chat was recorded against a call that never reached the guard (measured
// 2026-10-15, 125 against 61 characters of arguments for the same navigation).
const HEAD_ONLY_ARGS = ["intent"];

/** The arguments the browser server will receive: the call's own, minus what only the head adds. */
export function callArgs(toolInput) {
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return {};
  const args = { ...toolInput };
  for (const key of HEAD_ONLY_ARGS) delete args[key];
  return args;
}

/**
 * @param {{ gateUrl?: string, servers?: Record<string, number> }} [options]
 * @param {{ fetch?: typeof fetch, env?: Record<string, string|undefined> }} [deps] test seam
 */
export function buildHook(options = {}, { fetch: doFetch = globalThis.fetch, env = process.env } = {}) {
  const gateUrl = typeof options?.gateUrl === "string" ? options.gateUrl.replace(/\/+$/, "") : "";
  const ports = options?.servers && typeof options.servers === "object" ? options.servers : {};

  return (context) => async (input) => {
    try {
      const named = splitToolName(input?.toolName);
      if (!named || !isBrowserMount(named.server) || !GATED_TOOLS.has(named.tool)) return {};

      const cdpPort = Object.hasOwn(ports, named.server) ? ports[named.server] : undefined;
      if (!gateUrl) return refuse("the hook has no escalation address");
      // The head's env carries the key the service demands on this route (`BROWSER_GATE_KEY`, from `secrets.env`).
      const key = env.BROWSER_GATE_KEY;
      if (!key) return refuse("the head has no key for the escalation service");
      if (!Number.isInteger(cdpPort)) return refuse(`no debugging port is known for ${named.server}`);
      const identity = identityHeaderFor({ uid: context?.userId, email: context?.userEmail, aud: "escalation" }, env.VERA_IDENTITY_KEY);

      const res = await doFetch(`${gateUrl}/preflight`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-browser-gate-key": key,
          ...(identity ? { [IDENTITY_HEADER]: identity } : {}),
        },
        body: JSON.stringify({
          server: named.server,
          cdpPort,
          tool: named.tool,
          args: callArgs(input.toolInput),
          toolUseId: input.toolUseId,
          conversationId: context?.conversationId,
          userId: context?.userId,
          initiator: "person",
        }),
        signal: AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS),
      });
      if (!res.ok) return refuse(`the escalation service answered ${res.status}`);
      const verdict = await res.json();

      if (verdict?.decision === "allow") return {};
      if (verdict?.decision === "ask" && typeof verdict.reason === "string") {
        // What the guard read of the call: the head has a second model re-read the classes that pay or delete
        // (docs/develop/write-approval-gate.md) and words the card from the rest.
        const about = Object.fromEntries(["class", "host", "label", "context", "amount"].filter((key) => typeof verdict[key] === "string" && verdict[key] !== "").map((key) => [key, verdict[key]]));
        context?.noteAsk?.(input.toolUseId, about);
        return { decision: "ask", reason: verdict.reason, allowedDecisions: ["approve", "reject"] };
      }
      if (verdict?.decision === "deny" && typeof verdict.reason === "string") {
        return { decision: "deny", reason: verdict.reason };
      }
      return refuse("the escalation service gave an answer this hook does not know");
    } catch (err) {
      return refuse(err?.name === "TimeoutError" ? "the escalation service did not answer in time" : `the escalation service could not be reached: ${err?.message ?? err}`);
    }
  };
}

export default (options) => buildHook(options);
