// Closes the tabs one Google sign-in left in a browser (LOR-1134), over the DevTools Protocol: `Target.getTargets`, then `Target.closeTarget` for the tabs that carry
// THAT sign-in's OAuth `state` and for no other. The state is a one-time random value of the flow: the redirect tab keeps it in its `localhost` address, and Google's
// sign-in pages carry it nested in `continue=` and other query parameters, once or twice percent-encoded. A tab that does not carry it (another Google tab, the person's
// own pages) is left alone. Shared by both `BrowserProfiles` adapters; each gives its own way of sending one CDP command.
import { openCdp } from "./cookie-inject.mjs";

/** @typedef {{ up: boolean, closed: number }} ClosePagesResult  up: false means the browser is not running (it is not started for this) and nothing was closed. */

const DEFAULT_TIMEOUT_MS = 15_000;
/** A state shorter than this is not a flow's value: matching on it could close tabs of anything. */
const MIN_STATE_LENGTH = 8;
/** How many times an address is percent-decoded to find a state Google nested inside another address. */
const MAX_DECODES = 3;

function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Whether `address` holds `state` raw, percent-encoded, or encoded again inside another address. */
function carries(address, state) {
  let seen = address;
  for (let round = 0; round <= MAX_DECODES; round++) {
    if (seen.includes(state)) return true;
    const next = decoded(seen);
    if (next === seen) return false;
    seen = next;
  }
  return false;
}

/**
 * The tabs of a `Target.getTargets` answer that belong to the flow of `state`: web pages (`type: "page"`, an http(s) address) whose address carries it.
 * @param {unknown} targetInfos
 * @param {string} state
 * @returns {string[]} the target ids
 */
export function flowTargetIds(targetInfos, state) {
  if (typeof state !== "string" || state.length < MIN_STATE_LENGTH) return [];
  const ids = [];
  for (const target of Array.isArray(targetInfos) ? targetInfos : []) {
    if (target?.type !== "page" || typeof target.targetId !== "string" || typeof target.url !== "string") continue;
    if (!/^https?:\/\//i.test(target.url) || !carries(target.url, state)) continue;
    ids.push(target.targetId);
  }
  return ids;
}

/**
 * Over any way of sending one CDP command (`send(method, params)` answers `{ result }` or `{ error }`, as in `session-read.mjs`). The tab list is required (an error is thrown);
 * a tab that will not close is not counted. When the flow's tabs are every tab the browser has, a blank one is opened first, so closing them does not close the browser's last window.
 * @param {{ send: (method: string, params?: object) => Promise<{ result?: any, error?: any }>, state: string }} input
 * @returns {Promise<ClosePagesResult>}
 */
export async function closePagesVia({ send, state }) {
  const listed = await send("Target.getTargets");
  if (listed.error) throw new Error("the browser would not list its tabs");
  const infos = Array.isArray(listed.result?.targetInfos) ? listed.result.targetInfos : [];
  const ids = flowTargetIds(infos, state);
  if (ids.length === 0) return { up: true, closed: 0 };
  const tabs = infos.filter((target) => target?.type === "page").length;
  if (ids.length >= tabs) await send("Target.createTarget", { url: "about:blank" });
  let closed = 0;
  for (const targetId of ids) {
    const answer = await send("Target.closeTarget", { targetId });
    if (!answer.error && answer.result?.success !== false) closed += 1;
  }
  return { up: true, closed };
}

/**
 * @param {{ cdpUrl: string, state: string, timeoutMs?: number, WebSocketImpl?: typeof WebSocket, fetchImpl?: typeof fetch }} input
 * @returns {Promise<ClosePagesResult>}
 */
export async function closePages({ cdpUrl, state, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch }) {
  const version = await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  if (typeof version?.webSocketDebuggerUrl !== "string") throw new Error("the browser did not name its debugging socket");
  const cdp = await openCdp(version.webSocketDebuggerUrl, { timeoutMs, WebSocketImpl });
  try {
    return await closePagesVia({ send: cdp.send, state });
  } finally {
    cdp.close();
  }
}
