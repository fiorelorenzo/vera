// Puts cookies into a running Chrome over the DevTools Protocol and says how many of them the browser's own store holds
// afterwards. The rules are the ones the box's cookie importer learned the expensive way (a real migration had 200 of 697
// cookies silently dropped before them), kept here as the one implementation both harnesses' `importCookies` call:
//
//   - `Storage.setCookies` hands Chrome the plaintext and lets Chrome own the persistence, so the on-disk schema of the
//     cookie store never matters;
//   - `SameSite=None` is legal only on a Secure cookie and an unspecified one is NOT None: both are sent with no `sameSite`
//     and Chrome applies its own default (Lax);
//   - a `__Host-` cookie is valid only host-only, Secure, `path=/` and with no Domain attribute, so it goes with a `url`
//     and never a `domain`;
//   - the call returns nothing per cookie and Chrome drops what it dislikes without an error, so the store is read back
//     (`Storage.getCookies`) and that is what is reported, never "the call did not fail";
//   - the batch is all-or-nothing: one field Chrome refuses fails every cookie, so a refused batch is retried one cookie at
//     a time.
//
// A cookie's name and value are never in an error message, a log line or the result: the result is counts and domains.

import { metaOf } from "./cookie-meta.mjs";

const DEFAULT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 20_000;

const stripDot = (host) => host.replace(/^\./, "");

/** The host a CDP cookie is for, with no leading dot. */
const hostOfCdp = (cookie) => stripDot(cookie.domain ?? new URL(cookie.url).hostname);

/**
 * One normalised cookie in the shape `Storage.setCookies` takes.
 * @param {import("../harness-container/profiles.mjs").ImportCookie} c
 */
export function toCdpCookie(c) {
  const hostOnlyPrefix = c.name.startsWith("__Host-");
  const secure = c.secure === true || hostOnlyPrefix;
  const cookie = { name: c.name, value: c.value, path: c.path || "/", secure, httpOnly: c.httpOnly === true };
  if (c.sameSite === "Strict" || c.sameSite === "Lax" || (c.sameSite === "None" && secure)) cookie.sameSite = c.sameSite;
  if (hostOnlyPrefix) {
    cookie.url = `https://${stripDot(c.domain)}/`;
    cookie.path = "/";
  } else {
    cookie.domain = c.domain;
  }
  if (typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > 0) cookie.expires = c.expires;
  return cookie;
}

const keyOf = (cookie) => `${hostOfCdp(cookie)}|${cookie.name}|${cookie.path}`;

/** A WebSocket the CDP calls go over, answering each `send` with the message that carries its id. */
export function openCdp(webSocketUrl, { timeoutMs, WebSocketImpl }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(webSocketUrl);
    let id = 0;
    const pending = new Map();
    const timer = setTimeout(() => {
      reject(new Error("the browser did not answer in time"));
      ws.close();
    }, timeoutMs);
    timer.unref?.();
    const failAll = (error) => {
      for (const done of pending.values()) done({ error: { message: error.message } });
      pending.clear();
    };
    ws.onopen = () =>
      resolve({
        send: (method, params = {}) =>
          new Promise((done) => {
            const mine = ++id;
            const callTimer = setTimeout(() => {
              pending.delete(mine);
              done({ error: { message: `${method} timed out` } });
            }, CALL_TIMEOUT_MS);
            callTimer.unref?.();
            pending.set(mine, (msg) => {
              clearTimeout(callTimer);
              done(msg);
            });
            ws.send(JSON.stringify({ id: mine, method, params }));
          }),
        close: () => {
          clearTimeout(timer);
          failAll(new Error("closed"));
          ws.close();
        },
      });
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
      } catch {
        return;
      }
      const done = pending.get(msg.id);
      if (done) {
        pending.delete(msg.id);
        done(msg);
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("could not open the browser's debugging socket"));
    };
    ws.onclose = () => failAll(new Error("the browser closed the socket"));
  });
}

/**
 * `cookies` as the store can hold them: the same cookie twice (same host, name and path) is one cookie, last one wins, and the counts say what the store can hold.
 * @param {import("../harness-container/profiles.mjs").ImportCookie[]} cookies
 */
function convert(cookies) {
  const byKey = new Map();
  for (const c of cookies) {
    const cdp = toCdpCookie(c);
    byKey.set(keyOf(cdp), cdp);
  }
  return [...byKey.values()];
}

/**
 * The write and the read-back, over any way of sending one CDP command: `send(method, params)` answers `{ result }` or `{ error }` for what the
 * browser said, and throws when the browser could not be asked at all.
 * @param {(method: string, params?: object) => Promise<{ result?: any, error?: any }>} send
 * @param {object[]} converted
 * @returns {Promise<import("../harness-container/profiles.mjs").ImportCookiesResult>}
 */
async function store(send, converted) {
  const batch = await send("Storage.setCookies", { cookies: converted });
  if (batch.error) {
    // One cookie Chrome dislikes costs the whole batch: salvage the rest one at a time.
    for (const cookie of converted) await send("Storage.setCookies", { cookies: [cookie] });
  }
  const after = await send("Storage.getCookies");
  if (after.error) throw new Error("the browser would not list its cookies afterwards, so what landed is unknown");
  const live = new Set((after.result?.cookies ?? []).map((c) => `${stripDot(c.domain)}|${c.name}|${c.path}`));
  const landed = converted.filter((c) => live.has(keyOf(c)));
  const rejected = converted.filter((c) => !live.has(keyOf(c)));
  const count = (list) => {
    const byDomain = new Map();
    for (const c of list) byDomain.set(hostOfCdp(c), (byDomain.get(hostOfCdp(c)) ?? 0) + 1);
    return byDomain;
  };
  return {
    total: converted.length,
    landed: landed.length,
    rejectedDomains: [...count(rejected).keys()].sort(),
    domains: [...count(landed).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([domain, n]) => ({ domain, count: n })),
    // What the whole store held afterwards, as names, domains and expiry (never a value): the profile may be stopped as soon as this returns, and the
    // Settings area works out what it is signed in to from this (LOR-775).
    cookies: metaOf(after.result?.cookies),
  };
}

/**
 * For a browser whose debugging port is not reachable from here but which has a door of its own that carries one command at a time (the container
 * harness's `POST /cdp`).
 * @param {{ send: (method: string, params?: object) => Promise<{ result?: any, error?: any }>, cookies: import("../harness-container/profiles.mjs").ImportCookie[] }} input
 * @returns {Promise<import("../harness-container/profiles.mjs").ImportCookiesResult>}
 */
export async function injectCookiesVia({ send, cookies }) {
  const converted = convert(cookies);
  if (converted.length === 0) return { total: 0, landed: 0, rejectedDomains: [], domains: [] };
  return store(send, converted);
}

/**
 * @param {{ cdpUrl: string, cookies: import("../harness-container/profiles.mjs").ImportCookie[], timeoutMs?: number, WebSocketImpl?: typeof WebSocket, fetchImpl?: typeof fetch }} input
 * @returns {Promise<import("../harness-container/profiles.mjs").ImportCookiesResult>}
 */
export async function injectCookies({ cdpUrl, cookies, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch }) {
  const converted = convert(cookies);
  if (converted.length === 0) return { total: 0, landed: 0, rejectedDomains: [], domains: [] };

  const version = await (await fetchImpl(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
  if (typeof version?.webSocketDebuggerUrl !== "string") throw new Error("the browser did not name its debugging socket");
  const cdp = await openCdp(version.webSocketDebuggerUrl, { timeoutMs, WebSocketImpl });
  try {
    return await store(cdp.send, converted);
  } finally {
    cdp.close();
  }
}
