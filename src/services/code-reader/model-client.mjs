// How a reader asks a model: through the websearch service's relay (`websearch/model-relay.mjs`), which holds the providers' keys, with
// the relay's own key and the identity of the person whose research it is. This service holds no provider's key.
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { RELAY_PATH } from "../websearch/model-relay.mjs";

/** The relay gives a provider the call's own time; this is what waking the service and the way there may add. */
const SLACK_MS = 15_000;

/**
 * @param {object} deps
 * @param {string} deps.url the websearch service, on the loopback.
 * @param {() => string | null} deps.key the relay's key.
 * @returns {(call: { identity: string, system: string, messages: object[], maxTokens: number, timeoutMs: number, signal?: AbortSignal }) => Promise<{ content: object[], stopReason: string | null, usage: object, costUsd: number | null, plan: boolean }>}
 */
export function createModelClient({ url, key, fetch: fetchImpl = globalThis.fetch }) {
  return async function complete({ identity, signal, ...call }) {
    const bearer = key();
    if (!bearer) throw new Error("the model relay is not set up: its key is missing");
    let res;
    try {
      res = await fetchImpl(`${url}${RELAY_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", [IDENTITY_HEADER]: identity },
        body: JSON.stringify(call),
        signal: AbortSignal.any([AbortSignal.timeout(call.timeoutMs + SLACK_MS), ...(signal ? [signal] : [])]),
      });
    } catch (error) {
      throw new Error(signal?.aborted ? "stopped" : `the model could not be asked (${error.message})`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) throw new Error(body?.message ?? `the model could not be asked (${res.status})`);
    return body;
  };
}
