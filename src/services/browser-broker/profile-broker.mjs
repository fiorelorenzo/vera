#!/usr/bin/env node
// The browser profiles are off by default and a tool call gets one
// without the model deciding anything.
//
// His ask, 2026-09-15: "i profili sono spenti di default e si accendono on demand, tutto nel
// modo piu deterministico possibile, lasciando meno libertà all'agente possibile". So the
// mechanism owns the decision: the shim asks for a profile before every call, this service
// starts it if it is down, lends it if it is up, waits when the box is short on memory, and
// stops it again when nothing has used it for a while. No prompt line asks a voice to manage a
// browser, because a voice that can forget is not a mechanism.
//
// It has to be a host service rather than library code inside the shim: the shim runs inside
// the LibreChat container, where the harness's browser profile adapter has nothing to talk to
// (measured 2026-09-15: the vendor CLI it wraps answers nothing in `vera-librechat`) and
// the network is `host`. That is the same reason `escalation/browser-gate.mjs` is reached over
// loopback, so this follows that shape instead of inventing a second one.
//
// What the measurements changed about the obvious design:
//
//   - **Starting is nearly free**: 1.22 s and 1.29 s from a cold profile to CDP answering. So
//     off-by-default costs a caller about one second, once, and a queue for the start itself
//     would be machinery around noise.
//   - **A stale server instance heals itself**: an MCP server that has already failed against
//     a stopped browser recovered 2.06 s after the browser came up, with no restart of the
//     process or the container. So the mount can stay up forever while the browser comes and
//     goes, and the shim only needs a bounded retry.
//   - **Concurrency needs no second profile**: the installed chrome-devtools-mcp 1.9.0 requires
//     an explicit `pageId` on 26 of its 29 tools, four server instances on one Chrome ran 12
//     parallel `evaluate_script` calls with zero errors and zero cross-talk, and they share
//     cookies. So one browser per identity serves every concurrent task, and the three `-b`
//     clone profiles were retired the same day.
//   - **A floor sized on summed RSS is four times too big**: 8 real pages showed 2,890 MB of
//     summed RSS but cost 612 MB of MemAvailable, because summing RSS over a Chrome tree
//     counts shared memory once per process. The floor is 1.5 GB of MemAvailable, which still
//     leaves room for two profiles working at once.
//
// Two things are deliberately NOT here:
//
//   - **No per-call lease.** A lease is renewed by use and expires by silence, because a gated
//     call sits for up to six hours waiting for his answer (the shim's own gate timeout) and a
//     per-call lease would have to be special-cased for exactly that. Renewal by use means a
//     conversation in progress is never stopped under itself.
//   - **No stopping of a profile a human is in.** `isPinned` covers a handoff screen and an attached VNC client. Every other browser container the
//     tenant owns is this service's to stop: the sweep walks the whole profile list, not only what it started since its own last restart, and a profile found up
//     at first sight (after a broker restart, a backup, a `docker start`) gets a full idle window from that moment.
//
// This file takes the browser profiles (`list`, `up`: `src/browsers/profiles.mjs`) and the two broker-only helpers (`stop`, `isPinned`) that
// `browserLifecycleFor(tenant)` hands it (`src/browsers/for-tenant.mjs`): the only code allowed to name Docker. The production wiring at the bottom
// asks for them; `createBroker` exists so a test can swap in fake profiles and a fake clock and prove the idle-stop and `startedByUs` behaviour without a real Chrome.

import { createServer, request as httpRequest } from "node:http";
import { UPDATE_RUNNING } from "../../secrets/identity.mjs";
import { connect as netConnect } from "node:net";
import { plainlyFramed } from "../../../deploy/browser-container/egress-proxy.mjs";
import { BROWSER_GATE_KEY_HEADER, browserGateKeyFile, browserGateKeyMatches, defaultStateDir, readBrowserGateKey } from "../../secrets/browser-gate-key.mjs";
import { readAvailableMemoryGB, listPages, closePage } from "./profile-policy.mjs";
import { closeTurnTabs, openBrowserCdp } from "./turn-tabs.mjs";
import { browserLifecycleFor } from "../../browsers/for-tenant.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { tenantDir } from "../../tenant/tenant-dir.mjs";

const PORT = Number(process.env.BROWSER_BROKER_PORT ?? 8322);
/** `{ authorization }` for a header value, nothing for none. */
export const authHeaders = (value) => (value ? { authorization: value } : undefined);
// The idle window is the tenant's `containerBrowser.idleMinutes` (15 by default), read where the broker starts.
const SWEEP_MS = Number(process.env.BROWSER_BROKER_SWEEP_MS ?? 30 * 1000);
// `MemAvailable`, never summed RSS: see the header. Same override shape as the old policy's
// BROWSER_MEMORY_FLOOR_GB so a demonstration run can move it.
const FLOOR_GB = Number(process.env.BROWSER_MEMORY_FLOOR_GB ?? 1.5);
// How long a caller waits for the box to have room before it is told no. Well inside the 120 s
// per-call budget in `librechat.yaml`, so the answer arrives as an answer and not as a timeout.
const WAIT_MS = Number(process.env.BROWSER_BROKER_WAIT_MS ?? 60 * 1000);
const POLL_MS = 500;
// Pages a profile may hold before this service closes its own oldest ones. 6 x ~306 MB of RSS
// is the working set measured on 2026-09-15; the pages a task opens are what costs memory, not
// the profile.
const PAGE_CAP = Number(process.env.BROWSER_BROKER_PAGE_CAP ?? 6);
const PAGE_MIN_AGE_MS = Number(process.env.BROWSER_BROKER_PAGE_MIN_AGE_MS ?? 10 * 60 * 1000);

// The longest a hold told to the broker may pin a profile, whatever the caller asks.
const MAX_HOLD_MS = Number(process.env.BROWSER_BROKER_MAX_HOLD_MS ?? 30 * 60 * 1000);

const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

/**
 * Builds the broker's core logic against an injected `BrowserProfiles` (its `list`/`up`
 * methods only) plus the two broker-only helpers the harness adapter exports beside it
 * (`stop`, `isPinned`). Production wiring at the bottom of this file passes the real
 * `src/browsers` implementation; a test passes a fake to prove the idle-stop and
 * `startedByUs` behaviour without a real Chrome, and a fake `now` to skip the real 15-minute
 * wait.
 *
 * @param {object} deps
 * @param {{ list: () => Promise<import("../../browsers/profiles.mjs").ListProfilesResult>,
 *           up: (args: {name: string}) => Promise<import("../../browsers/profiles.mjs").UpResult> }} deps.browserProfiles
 * @param {(args: {name: string}) => Promise<void>} deps.stop
 * @param {(args: {name: string}) => {pinned: boolean, reason?: string} | Promise<{pinned: boolean, reason?: string}>} deps.isPinned
 * @param {() => Promise<Array<{ name: string, port: number, purpose: string }>>} [deps.made] - the profiles made from Settings, read fresh from where the harness
 *   keeps them (the container browsers: the labels on its profile volumes). This service holds the Docker access (through its guard) that the services asking
 *   for a handoff do not, so they ask it (`GET /made`); a harness with no made profiles answers none.
 * @param {typeof listPages} [deps.listPagesFn]
 * @param {typeof closePage} [deps.closePageFn]
 * @param {typeof readAvailableMemoryGB} [deps.readAvailableMemoryGBFn]
 * @param {() => number} [deps.now]
 * @param {number} [deps.idleMs]
 * @param {number} [deps.floorGb]
 * @param {number} [deps.waitMs]
 * @param {number} [deps.pollMs]
 * @param {number} [deps.pageCap]
 * @param {number} [deps.pageMinAgeMs]
 * @param {(cdpPort: number) => Promise<{ send: Function, close: () => void }>} [deps.openBrowser] - the browser's debugging socket, for closing a turn's tabs
 */
export function createBroker({
  browserProfiles,
  stop,
  isPinned,
  made = async () => [],
  listPagesFn = listPages,
  closePageFn = closePage,
  readAvailableMemoryGBFn = readAvailableMemoryGB,
  now = Date.now,
  idleMs = 15 * 60 * 1000,
  floorGb = FLOOR_GB,
  waitMs = WAIT_MS,
  pollMs = POLL_MS,
  pageCap = PAGE_CAP,
  pageMinAgeMs = PAGE_MIN_AGE_MS,
  authorizationForPort = null,
  maxHoldMs = MAX_HOLD_MS,
  openBrowser = openBrowserCdp,
}) {
  // Work in flight that a stop would break, told to us by the services that hold it: a browser call waiting for the owner's yes, a password asked for or held. profile -> (key -> expiry).
  // Only the fact of a hold and when it lapses is kept, never what it is about. Every hold lapses by itself (`maxHoldMs` at most), so a forgotten question cannot keep a profile up.
  const holds = new Map();

  /** Pins `profile` until `ttlMs` from now (capped), under `key`; the same key again moves the expiry. */
  function hold({ profile, key, kind, ttlMs }) {
    const until = now() + Math.min(Math.max(Number(ttlMs) || 0, 0), maxHoldMs);
    let m = holds.get(profile);
    if (!m) holds.set(profile, (m = new Map()));
    m.set(key, { kind, until });
    return { until };
  }

  /** Lets go of one hold; the idle clock restarts so the work that was waiting gets a full window to land. */
  function release({ profile, key }) {
    const m = holds.get(profile);
    if (!m?.delete(key)) return;
    if (m.size === 0) holds.delete(profile);
    const e = state.get(profile);
    if (e && e.lastUse) e.lastUse = now();
  }

  /** The kind of a hold still standing on `profile`, or null. Lapsed ones are dropped. */
  function heldKind(profile) {
    const m = holds.get(profile);
    if (!m) return null;
    const t = now();
    let kind = null;
    for (const [k, h] of m) {
      if (h.until <= t) m.delete(k);
      else kind ??= h.kind;
    }
    if (m.size === 0) holds.delete(profile);
    return kind;
  }

  // One entry per profile this service has been asked about.
  //   startedByUs  true once the broker started it or first saw it up; the sweep stops every profile it sees up
  //   baseline     page ids present when we started it, never reaped (someone else's tabs)
  //   opened       page id -> first time we saw it, so the oldest can be closed under the cap
  //   lastUse      last `ensure`, which is what the idle sweep reads
  //   turns        the conversations whose calls used it since their last turn ended
  //   tabs         page id -> { conversation, kept, typed }: the tabs their calls opened, and the last conversation that acted
  //                on each (`turn-tabs.mjs`)
  const state = new Map();

  // An open WebSocket on a profile's raw door is activity. `sockets` counts them; the idle sweep never stops a profile while one is open, and the idle clock restarts (`lastUse`) when the
  // last one closes, so a profile used for an hour by a coding agent still gets its full idle window after it lets go.

  function entry(profile) {
    let e = state.get(profile);
    if (!e) {
      e = { startedByUs: false, baseline: new Set(), opened: new Map(), lastUse: 0, starting: null, sockets: 0, turns: new Set(), tabs: new Map() };
      state.set(profile, e);
    }
    return e;
  }

  async function waitForRoom(profile) {
    const started = now();
    let available = readAvailableMemoryGBFn();
    if (available >= floorGb) return { ok: true, available, waitedMs: 0 };
    // His call, 2026-09-15: below the floor this waits. The old policy refused with the
    // figure, which was right while the model was the caller and is surprising once the
    // mechanism is.
    log(`wait profile=${profile} reason=below-floor available=${available.toFixed(2)}GB floor=${floorGb}`);
    while (now() - started < waitMs) {
      await new Promise((r) => setTimeout(r, pollMs));
      available = readAvailableMemoryGBFn();
      if (available >= floorGb) {
        const waitedMs = now() - started;
        log(`wait profile=${profile} cleared after=${waitedMs}ms available=${available.toFixed(2)}GB`);
        return { ok: true, available, waitedMs };
      }
    }
    return { ok: false, available, waitedMs: now() - started };
  }

  // Under the cap, close the pages this service saw appear, oldest first, and only those old
  // enough that no call is plausibly mid-flight on them. Never a page from the baseline, and
  // never below the cap, so a task working on a handful of tabs is untouched.
  async function trimPages(profile, cdpPort, e) {
    let pages;
    try {
      pages = await listPagesFn(cdpPort);
    } catch {
      return 0;
    }
    const nowMs = now();
    for (const p of pages) if (!e.baseline.has(p.id) && !e.opened.has(p.id)) e.opened.set(p.id, nowMs);
    for (const id of [...e.opened.keys()]) if (!pages.some((p) => p.id === id)) e.opened.delete(id);
    if (pages.length <= pageCap) return 0;
    // Oldest first, and the tie-break matters: several pages first seen in the same sweep
    // share a timestamp, and CDP lists the newest target first (measured), so a higher index
    // is the older page. Without it the sort is insertion-ordered and closes the newest, which
    // is the page a call is most likely working on right now.
    const order = new Map(pages.map((p, i) => [p.id, i]));
    const candidates = [...e.opened.entries()]
      .filter(([, seen]) => nowMs - seen >= pageMinAgeMs)
      .sort((a, b) => a[1] - b[1] || (order.get(b[0]) ?? 0) - (order.get(a[0]) ?? 0));
    let closed = 0;
    for (const [id] of candidates) {
      if (pages.length - closed <= pageCap) break;
      try {
        await closePageFn(cdpPort, id);
        e.opened.delete(id);
        closed++;
      } catch {
        /* already gone */
      }
    }
    log(`trim profile=${profile} pages=${pages.length} cap=${pageCap} closed=${closed}`);
    return closed;
  }

  // A caller names the profile, or names the CDP url it was configured with; `resolveTarget`
  // accepts either against a fresh `list()`, so the profile name is never written twice in two
  // places that could disagree.
  async function resolveTarget({ profile, cdpPort }) {
    const { profiles } = await browserProfiles.list();
    if (typeof cdpPort === "number") {
      const found = profiles.find((p) => Number(new URL(p.cdpUrl).port) === cdpPort);
      if (!found) throw new Error(`no profile with CDP port ${cdpPort}`);
      return found;
    }
    const found = profiles.find((p) => p.name === profile);
    if (!found) throw new Error(`no profile named "${profile}"`);
    return found;
  }

  async function ensure(target) {
    const { name, up, cdpUrl: resolvedCdpUrl } = target;
    const e = entry(name);
    // Two callers arriving together share one start rather than racing it. `up` is already
    // idempotent (measured: two concurrent calls, both exit 0, one Chrome), but sharing the
    // promise also shares the memory wait.
    if (e.starting) return e.starting;
    e.starting = (async () => {
      let cdpUrl = resolvedCdpUrl;
      let startedMs = 0;
      let waitedMs = 0;
      if (!up) {
        const room = await waitForRoom(name);
        if (!room.ok) {
          return {
            ok: false,
            profile: name,
            reason:
              `available memory is ${room.available.toFixed(2)} GB, below the ${floorGb.toFixed(2)} GB floor, ` +
              `and it stayed there for ${Math.round(room.waitedMs / 1000)}s. Nothing was started.`,
            availableGB: room.available,
            floorGB: floorGb,
            waitedMs: room.waitedMs,
          };
        }
        waitedMs = room.waitedMs;
        const t0 = now();
        const started = await browserProfiles.up({ name });
        cdpUrl = started.cdpUrl;
        startedMs = now() - t0;
        e.startedByUs = true;
        e.opened.clear();
        const cdpPortNum = Number(new URL(cdpUrl).port);
        e.baseline = new Set((await listPagesFn(cdpPortNum).catch(() => [])).map((p) => p.id));
        log(`start profile=${name} in=${startedMs}ms available=${room.available.toFixed(2)}GB waited=${room.waitedMs}ms`);
      } else if (e.lastUse === 0) {
        // Up before we were ever asked (after a broker restart, say): its pages are all baseline, and the idle clock starts now.
        const cdpPortNum = Number(new URL(cdpUrl).port);
        e.baseline = new Set((await listPagesFn(cdpPortNum).catch(() => [])).map((p) => p.id));
        e.startedByUs = true;
        log(`adopt profile=${name} pages=${e.baseline.size}`);
      }
      e.lastUse = now();
      const cdpPortNum = Number(new URL(cdpUrl).port);
      await trimPages(name, cdpPortNum, e);
      return {
        ok: true,
        profile: name,
        cdpPort: cdpPortNum,
        cdpUrl,
        startedMs,
        waitedMs,
        startedByUs: e.startedByUs,
        idleStopInMs: idleMs,
      };
    })().finally(() => {
      e.starting = null;
    });
    return e.starting;
  }

  // A profile nobody has asked about for idleMs, with no human in it, is reaped and stopped. It walks every profile the harness lists, not the ones this process started: after a
  // restart of the broker or a backup the containers are up and the broker's own state is empty, and the first sight of one seeds its idle clock. Stopping Chrome under a human
  // would be the one unforgivable failure of this service, so `isPinned` covers both pins that matter: a login/handoff marker, which exists from the instant a human is dropped
  // into the profile, and an attached VNC client, which only exists once somebody actually connects.
  async function sweep() {
    const nowMs = now();
    let profiles;
    try {
      ({ profiles } = await browserProfiles.list());
    } catch {
      return;
    }
    for (const target of profiles) {
      const name = target.name;
      if (!target.up) continue;
      const e = entry(name);
      if (e.starting || e.sockets > 0) continue;
      if (e.lastUse === 0) {
        const cdpPortNum = Number(new URL(target.cdpUrl).port);
        e.baseline = new Set((await listPagesFn(cdpPortNum).catch(() => [])).map((p) => p.id));
        e.startedByUs = true;
        e.lastUse = nowMs;
        log(`adopt profile=${name} pages=${e.baseline.size}`);
        continue;
      }
      if (nowMs - e.lastUse < idleMs) continue;
      const heldBy = heldKind(name);
      if (heldBy) {
        log(`keep profile=${name} reason=${heldBy}-held`);
        e.lastUse = nowMs;
        continue;
      }
      const pin = await isPinned({ name });
      if (pin.pinned) {
        log(`keep profile=${name} reason=${pin.reason}`);
        e.lastUse = nowMs;
        continue;
      }
      const cdpPort = Number(new URL(target.cdpUrl).port);
      let reaped = 0;
      try {
        for (const p of await listPagesFn(cdpPort)) {
          if (e.baseline.has(p.id)) continue;
          await closePageFn(cdpPort, p.id).catch(() => {});
          reaped++;
        }
      } catch {
        /* browser already gone */
      }
      try {
        await stop({ name });
        log(`stop profile=${name} idle=${Math.round((nowMs - e.lastUse) / 1000)}s reaped=${reaped}`);
      } catch (err) {
        log(`stop profile=${name} failed: ${err.message}`);
        continue;
      }
      e.startedByUs = false;
      e.lastUse = 0;
      e.opened.clear();
      e.baseline = new Set();
      e.turns.clear();
      e.tabs.clear();
    }
  }

  // The calls of each conversation seen so far: a turn's tabs stop closing when one more arrives, the next turn having begun.
  const calls = new Map();

  /**
   * What the shim tells of a conversation's calls on `profile`: that it used it, the tabs it `opened`, the ones it `used`,
   * `kept` and `typed` into. A tab a turn opened is the last conversation's that acted on it, and closes with its turn.
   */
  function noteTabs({ profile, conversation, opened = [], used = [], kept = [], typed = [] }) {
    const e = entry(profile);
    e.turns.add(conversation);
    for (const id of opened) if (!e.tabs.has(id)) e.tabs.set(id, { conversation, kept: false, typed: false });
    for (const id of used) {
      const tab = e.tabs.get(id);
      if (tab) tab.conversation = conversation;
    }
    for (const id of kept) e.tabs.set(id, { typed: false, ...e.tabs.get(id), conversation, kept: true });
    for (const id of typed) {
      const tab = e.tabs.get(id);
      if (tab) tab.typed = true;
    }
  }

  /**
   * The turn of `conversation` is over: in every profile it used, its tabs close, and so do walls left behind
   * (`turn-tabs.mjs`). A profile a person has on screen (a handoff, a VNC client) keeps everything, to be looked at
   * again at the conversation's next turn end. A call of the conversation that arrives meanwhile is its next turn, and
   * stops the closing. `pending` says whether any profile is still to be looked at.
   */
  async function endTurn(conversation) {
    let closed = 0;
    const seen = calls.get(conversation) ?? 0;
    const current = () => (calls.get(conversation) ?? 0) === seen;
    for (const [name, e] of state) {
      if (!e.turns.has(conversation)) continue;
      if (!current()) break;
      try {
        const target = await resolveTarget({ profile: name });
        if (!target.up) {
          e.turns.delete(conversation);
          continue;
        }
        const pin = await isPinned({ name });
        if (pin.pinned) {
          log(`turn-end profile=${name} kept reason=${pin.reason}`);
          continue;
        }
        const turn = new Map([...e.tabs].filter(([, tab]) => tab.conversation === conversation && !tab.kept));
        const spared = new Set([...e.tabs].filter(([, tab]) => tab.conversation !== conversation || tab.kept).map(([id]) => id));
        const cdp = await openBrowser(Number(new URL(target.cdpUrl).port));
        let done;
        try {
          // A person's own tool may be driving the profile, and a held call is waiting on a page: neither loses one to a wall check.
          done = await closeTurnTabs(cdp, { turn, spared, walls: e.sockets === 0 && !heldKind(name), current });
        } finally {
          cdp.close();
        }
        for (const id of done.closed) e.tabs.delete(id);
        for (const id of [...e.tabs.keys()]) if (!done.open.includes(id)) e.tabs.delete(id);
        if (![...e.tabs.values()].some((tab) => tab.conversation === conversation && !tab.kept)) e.turns.delete(conversation);
        closed += done.closed.length;
        if (done.closed.length > 0) log(`turn-end profile=${name} closed=${done.closed.length}`);
      } catch (err) {
        log(`turn-end profile=${name} failed: ${err.message}`);
      }
    }
    return { closed, pending: [...state.values()].some((e) => e.turns.has(conversation)) };
  }

  /** One more call of `conversation` is here: whatever of its last turn is still closing stops. */
  function called(conversation) {
    calls.set(conversation, (calls.get(conversation) ?? 0) + 1);
  }

  function snapshot() {
    const nowMs = now();
    return {
      floorGB: floorGb,
      availableGB: Number(readAvailableMemoryGBFn().toFixed(2)),
      idleMs,
      pageCap,
      profiles: [...state.entries()].map(([profile, e]) => ({
        profile,
        startedByUs: e.startedByUs,
        idleForMs: e.lastUse ? nowMs - e.lastUse : null,
        baselinePages: e.baseline.size,
        trackedPages: e.opened.size,
      })),
    };
  }

  /** Counts one open socket on `profile`; returns the function that releases it (idempotent). */
  function holdSocket(profile) {
    const e = entry(profile);
    e.sockets++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      e.sockets--;
      if (e.sockets === 0) e.lastUse = now();
    };
  }

  /** The `authorization` header value a profile's front wants, or none for a harness whose profiles have no front. */
  async function authorization(target) {
    if (!authorizationForPort) return undefined;
    return authorizationForPort(Number(new URL(target.cdpUrl).port));
  }

  return { ensure, sweep, snapshot, resolveTarget, made, holdSocket, authorization, hold, release, noteTabs, endTurn, called };
}

// The broker's raw door, `/raw/<profile>/(json|devtools)/...`. A coding agent on a connected machine drives a person's profile with plain DevTools HTTP + WebSocket through it; the
// head's machine relay is the caller and signs the person's identity. This hop authenticates (service key AND a signed identity allowed to use that profile), starts the profile on demand
// like `/ensure`, forwards to the profile's front under `/cdp-raw` with the profile's own bearer, and rewrites the addresses in JSON answers to its own `/raw/<profile>` so the caller only
// ever sees this hop. The shim's gate does not see these calls, so every WebSocket opened and every `/json/new` and `/json/close` is written to the decision log first (audit before act, a
// row that cannot be written refuses the call), with the person and the profile and never a URL, a query or page content.
const RAW_ROUTE = /^\/raw\/([a-zA-Z0-9_-]+)(\/.*)?$/;
const RAW_PATH = /^\/(json|devtools)(\/|$)/;
const RAW_JSON_TIMEOUT_MS = 30_000;
const REASONS = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 502: "Bad Gateway", 503: "Service Unavailable", 500: "Internal Server Error" };
const REWRITTEN_KEYS = new Set(["webSocketDebuggerUrl", "devtoolsFrontendUrl"]);
const STRIPPED_REQUEST_HEADERS = new Set(["host", "authorization", BROWSER_GATE_KEY_HEADER, "x-vera-identity", "x-vera-machine", "connection", "upgrade", "content-length", "transfer-encoding"]);

/** Every address the front put under its own `/cdp-raw` becomes this hop's `/raw/<profile>`; only the two address fields of a target are touched, never a page's own url or title. */
function rewriteAddresses(value, host, profile) {
  const own = `${host}/raw/${profile}`;
  const fix = (s) =>
    s
      .replace(/\b(wss?|https?):\/\/[^/\s?]+\/cdp-raw/g, (_, scheme) => `${scheme.startsWith("ws") ? "ws" : "http"}://${own}`)
      .replace(/([?&]wss?=)[^/&\s]+\/cdp-raw/g, `$1${own}`)
      .replace(/^\/cdp-raw(?=\/)/, `/raw/${profile}`);
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, REWRITTEN_KEYS.has(k) && typeof x === "string" ? fix(x) : walk(x)]));
    return v;
  };
  return walk(value);
}

/**
 * @param {ReturnType<typeof createBroker>} broker
 * @param {(line: string) => void} logLine
 * @param {{ readKey?: (() => string|null)|null, identity?: object|null, audit?: { append: (row: object) => string }|null }} deps
 */
function createRawDoor(broker, logLine, { readKey = null, identity = null, audit = null } = {}) {
  /** Everything that decides whether the call may go on, in the order the refusals are documented; `{ ok: false, status, reason }` or the admitted call. */
  async function admit(req) {
    const url = new URL(req.url, "http://broker.invalid");
    const m = RAW_ROUTE.exec(url.pathname);
    const rest = m?.[2] ?? "/";
    if (!m || !RAW_PATH.test(rest)) return { ok: false, status: 404, reason: "the raw door serves /raw/<profile>/json/... and /raw/<profile>/devtools/... only" };
    const profile = m[1];
    if (!readKey) return { ok: false, status: 401, reason: "the browser broker refused: it has no key configured" };
    const expected = readKey();
    if (!expected) return { ok: false, status: 503, reason: "the browser broker has no key, so it answers nobody" };
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return { ok: false, status: 401, reason: "the browser broker refused: missing or wrong key" };
    if (!identity || req.headers["x-vera-identity"] === undefined) return { ok: false, status: 401, reason: "the browser broker refused: a signed identity is required" };
    const checked = identity.authorize(req.headers);
    if (!checked.ok) return { ok: false, status: checked.status === 403 ? 403 : 401, reason: `the browser broker refused: ${checked.reason?.endsWith(UPDATE_RUNNING) ? UPDATE_RUNNING : "the identity could not be checked"}` };
    let target;
    try {
      target = await broker.resolveTarget({ profile });
    } catch {
      return { ok: false, status: 404, reason: `the browser broker has no profile ${profile}` };
    }
    if (!identity.mayUse(checked.caller, target.name)) return { ok: false, status: 403, reason: `the browser broker refused: this identity may not use profile ${profile}` };
    // Which of the person's machines asks, as the head's relay names it (never its key): the trail says which machine drove the browser.
    const machine = typeof req.headers["x-vera-machine"] === "string" ? req.headers["x-vera-machine"].slice(0, 80) : null;
    return { ok: true, profile: target.name, caller: checked.caller, machine, target, path: rest, search: url.search, pathname: url.pathname };
  }

  /** Audit before act: false when the row could not be written. */
  function record(tool, a) {
    try {
      audit.append({ event: "raw", tool, verdict: "allowed", initiator: "machine-raw-cdp", person: a.caller?.email ?? null, profile: a.profile, machine: a.machine, args: {} });
      return true;
    } catch (err) {
      logLine(`raw profile=${a.profile} audit failed: ${err.message}`);
      return false;
    }
  }

  async function start(a) {
    if (!audit) return { ok: false, status: 503, reason: "the browser broker has no decision log, so it will not open a raw session" };
    const started = await broker.ensure(a.target);
    if (!started.ok) return { ok: false, status: 503, reason: started.reason };
    return { ok: true, front: new URL(started.cdpUrl), authorization: await broker.authorization(a.target) };
  }

  const jsonTool = (path) => (/^\/json\/new(\/|$)/.test(path) ? "raw.json_new" : /^\/json\/close(\/|$)/.test(path) ? "raw.json_close" : null);

  async function http(req, res) {
    const reply = (code, body) => {
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    let a;
    try {
      a = await admit(req);
      if (!a.ok) return reply(a.status, { ok: false, reason: a.reason });
      const tool = jsonTool(a.path);
      if (tool && !(audit && record(tool, a))) return reply(503, { ok: false, reason: "the browser broker could not write its decision log, so it did nothing" });
      const s = await start(a);
      if (!s.ok) return reply(s.status, { ok: false, reason: s.reason });
      if (!plainlyFramed(req)) return reply(400, { ok: false, reason: "the browser broker refused: the request's length is not plainly said" });
      const headers = { host: s.front.host, ...(s.authorization ? { authorization: s.authorization } : {}) };
      for (const [k, v] of Object.entries(req.headers)) if (!STRIPPED_REQUEST_HEADERS.has(k)) headers[k] = v;
      if (req.headers["content-length"]) headers["content-length"] = req.headers["content-length"];
      // The body goes on framed as it came, on a connection of its own: a GET's chunks written raw on a pooled one would be read as the next request.
      if (req.headers["transfer-encoding"] !== undefined) headers["transfer-encoding"] = "chunked";
      const up = httpRequest({ host: s.front.hostname, port: s.front.port, method: req.method, path: `/cdp-raw${a.path}${a.search}`, headers, agent: false, timeout: RAW_JSON_TIMEOUT_MS }, (back) => {
        const chunks = [];
        back.on("data", (c) => chunks.push(c));
        back.on("error", () => reply(502, { ok: false, reason: `the browser broker could not read the front of profile ${a.profile}` }));
        back.on("end", () => {
          let body = Buffer.concat(chunks);
          const type = back.headers["content-type"] ?? "text/plain";
          if (/json/i.test(type)) {
            try {
              body = Buffer.from(JSON.stringify(rewriteAddresses(JSON.parse(body.toString("utf8")), req.headers.host, a.profile)));
            } catch {
              /* not JSON after all: passed through as it came */
            }
          }
          res.writeHead(back.statusCode ?? 502, { "content-type": type, "content-length": body.length });
          res.end(body);
        });
      });
      up.on("timeout", () => up.destroy(new Error("timed out")));
      up.on("error", (err) => {
        logLine(`raw profile=${a.profile} front unreachable: ${err.message}`);
        if (!res.headersSent) reply(502, { ok: false, reason: `the browser broker could not reach the front of profile ${a.profile}` });
      });
      req.pipe(up);
    } catch (err) {
      logLine(`raw failed: ${err.message}`);
      if (!res.headersSent) reply(500, { ok: false, reason: "the browser broker failed on this call" });
    }
  }

  async function upgrade(req, socket, head) {
    const refuse = (status, reason) => {
      const text = JSON.stringify({ ok: false, reason });
      socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? "Error"}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`);
    };
    socket.on("error", () => {});
    let release = null;
    try {
      const a = await admit(req);
      if (!a.ok) return refuse(a.status, a.reason);
      if (!/^\/devtools\//.test(a.path)) return refuse(404, "a WebSocket opens on /raw/<profile>/devtools/... only");
      if (!(audit && record("raw.websocket", a))) return refuse(503, "the browser broker could not write its decision log, so it did nothing");
      const s = await start(a);
      if (!s.ok) return refuse(s.status, s.reason);
      release = broker.holdSocket(a.profile);
      const front = netConnect(Number(s.front.port), s.front.hostname);
      let answered = false;
      const close = () => {
        release?.();
        front.destroy();
        socket.destroy();
      };
      front.on("error", (err) => {
        logLine(`raw profile=${a.profile} front unreachable: ${err.message}`);
        if (!answered) refuse(502, `the browser broker could not reach the front of profile ${a.profile}`);
        close();
      });
      front.on("close", close);
      socket.on("close", close);
      // A side that half-closes gets a short grace for what is still in flight; a peer that never answers the close must not hold the profile awake for good.
      const linger = () => setTimeout(close, 5000).unref();
      front.on("end", linger);
      socket.on("end", linger);
      front.on("data", () => {
        answered = true;
      });
      front.on("connect", () => {
        let lines = `GET /cdp-raw${a.path}${a.search} HTTP/1.1\r\nhost: ${s.front.host}\r\n`;
        if (s.authorization) lines += `authorization: ${s.authorization}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) if (!STRIPPED_REQUEST_HEADERS.has(req.rawHeaders[i].toLowerCase()) || ["connection", "upgrade"].includes(req.rawHeaders[i].toLowerCase())) lines += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        front.write(`${lines}\r\n`);
        if (head?.length) front.write(head);
        socket.pipe(front);
        front.pipe(socket);
      });
    } catch (err) {
      logLine(`raw upgrade failed: ${err.message}`);
      release?.();
      refuse(500, "the browser broker failed on this call");
    }
  }

  return { http, upgrade };
}

/** The `upgrade` listener for the raw door: `server.on("upgrade", createBrokerUpgrade(broker, log, deps))`. Anything but `/raw/...` is refused, the broker has no other WebSocket. */
export function createBrokerUpgrade(broker, logLine = log, deps = {}) {
  const door = createRawDoor(broker, logLine, deps);
  return (req, socket, head) => {
    if (RAW_ROUTE.test(new URL(req.url, "http://broker.invalid").pathname)) return door.upgrade(req, socket, head);
    socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
  };
}

// A conversation id, a profile name, a hold's key; a tab is Chrome's target id.
const plain = (v) => typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(v);
const tabIds = (v) => (Array.isArray(v) ? v.filter((id) => typeof id === "string" && /^[A-Za-z0-9-]{1,64}$/.test(id)).slice(0, 50) : []);

function readJson(req, reply, handle) {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
    if (raw.length > 4096) req.destroy();
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(400, { error: "body must be JSON" });
    }
    handle(body ?? {});
  });
}

/**
 * The broker's HTTP surface over a `createBroker`: `POST /ensure` starts or lends a profile, `POST /tabs` records the tabs a conversation's calls opened and
 * `POST /turn-ended` closes them, `GET /state` reads what it holds, and `GET /made` lists the
 * profiles made from Settings (`{ profiles: [{ name, port, purpose }] }`), which is how a service with no Docker access (the escalation service's screen
 * handoff, the dispatch server's) learns that a made profile exists and where it answers. A made profile exists only as labels in Docker, and only this service
 * and Settings reach Docker, each through a guard.
 *
 * @param {ReturnType<typeof createBroker>} broker
 * @param {(line: string) => void} [logLine]
 * @returns {import("node:http").RequestListener}
 */
export function createBrokerHandler(broker, logLine = log, { readKey = null, identity = null, audit = null } = {}) {
  const rawDoor = createRawDoor(broker, logLine, { readKey, identity, audit });
  return (req, res) => {
    if (req.url?.startsWith("/raw/")) return void rawDoor.http(req, res);
    const reply = (code, body) => {
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    // The broker starts browsers and names what exists, and anything on the host's loopback could ask. With a key configured every call must carry the service key the head
    // and the services already share (`x-browser-gate-key`); no key on the box answers nobody. A call that also carries a signed identity (a service acting for a person) is
    // held to what that person may use: a profile they may not use is refused as "no such profile".
    if (readKey) {
      const expected = readKey();
      if (!expected) return reply(503, { ok: false, reason: "this service has no key, so it answers nobody" });
      if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return reply(403, { ok: false, reason: "missing or wrong key" });
    }
    if (req.method === "GET" && req.url === "/state") return reply(200, broker.snapshot());
    if (req.method === "GET" && req.url === "/made") {
      broker.made().then(
        (profiles) => reply(200, { profiles }),
        (err) => {
          logLine(`made profiles could not be read: ${err.message}`);
          reply(502, { ok: false, reason: `the made profiles could not be read: ${err.message}` });
        },
      );
      return;
    }
    if (req.method === "POST" && (req.url === "/hold" || req.url === "/release")) {
      return void readJson(req, reply, (b) => {
        if (!plain(b.profile) || !plain(b.key)) return reply(400, { error: "profile and key must be plain names" });
        if (req.url === "/release") {
          broker.release({ profile: b.profile, key: b.key });
          return reply(200, { ok: true });
        }
        if (b.kind !== "approval" && b.kind !== "secret") return reply(400, { error: "kind is approval or secret" });
        return reply(200, { ok: true, ...broker.hold({ profile: b.profile, key: b.key, kind: b.kind, ttlMs: b.ttlMs }) });
      });
    }
    if (req.method === "POST" && req.url === "/turn-ended") {
      return void readJson(req, reply, async (b) => {
        if (!plain(b.conversation)) return reply(400, { error: "conversation must be a plain id" });
        reply(200, { ok: true, ...(await broker.endTurn(b.conversation)) });
      });
    }
    if (req.method !== "POST" || (req.url !== "/ensure" && req.url !== "/tabs")) return reply(404, { error: "POST /ensure, /tabs, /turn-ended, /hold or /release, GET /state or GET /made" });
    readJson(req, reply, async (body) => {
      // A caller may name the profile or name the CDP url it was configured with. The shim
      // uses the second: its own `--browserUrl` is the one fact it cannot be wrong about, so
      // the profile name is never written twice in two places that could disagree.
      if (typeof body.cdpPort !== "number" && !(typeof body.profile === "string" && /^[a-zA-Z0-9_-]+$/.test(body.profile))) {
        return reply(400, { error: "profile must be a plain name, or cdpPort a number" });
      }
      let target;
      try {
        target = await broker.resolveTarget({ profile: body.profile, cdpPort: body.cdpPort });
      } catch (err) {
        return reply(404, { ok: false, reason: err.message });
      }
      if (identity && req.headers["x-vera-identity"] !== undefined) {
        const checked = identity.authorize(req.headers);
        if (!checked.ok) return reply(checked.status === 403 ? 403 : 401, { ok: false, reason: "the identity could not be checked" });
        if (!identity.mayUse(checked.caller, target.name)) return reply(404, { ok: false, reason: `no profile ${target.name}` });
      }
      if (req.url === "/tabs") {
        if (!plain(body.conversation)) return reply(400, { error: "conversation must be a plain id" });
        broker.noteTabs({ profile: target.name, conversation: body.conversation, opened: tabIds(body.opened), used: tabIds(body.used), kept: tabIds(body.kept), typed: tabIds(body.typed) });
        return reply(200, { ok: true });
      }
      try {
        if (plain(body.conversation)) broker.called(body.conversation);
        const result = await broker.ensure(target);
        if (result.ok && plain(body.conversation)) broker.noteTabs({ profile: target.name, conversation: body.conversation, used: tabIds(body.used) });
        return reply(result.ok ? 200 : 503, result);
      } catch (err) {
        logLine(`ensure profile=${target.name} failed: ${err.message}`);
        return reply(500, { ok: false, profile: target.name, reason: err.message });
      }
    });
  };
}

// Guarded so a test can `import { createBroker } from "./profile-broker.mjs"` without also
// binding this box's live port: `browser-broker` service already owns 8322.
if (import.meta.url === `file://${process.argv[1]}`) {
  // The compose service sets `VERA_TENANT_DIR`; a process with no tenant configured is refused, and so is a tenant with no `containerBrowser` block.
  const tenant = loadTenant(tenantDir());
  const lifecycle = browserLifecycleFor(tenant);
  const idleMs = tenant.containerBrowser.idleMinutes * 60 * 1000;
  const broker = createBroker({
    idleMs,
    browserProfiles: { list: lifecycle.browserProfiles.list, up: lifecycle.browserProfiles.up },
    stop: lifecycle.stop,
    isPinned: lifecycle.isPinned,
    ...(lifecycle.browserProfiles.listMade ? { made: lifecycle.browserProfiles.listMade } : {}),
    // A container browser's front wants the profile's bearer for its open pages: the container browsers have such fronts.
    ...(lifecycle.browserProfiles.authorizationForPort
      ? {
          authorizationForPort: lifecycle.browserProfiles.authorizationForPort,
          listPagesFn: async (port) => listPages(port, { headers: authHeaders(await lifecycle.browserProfiles.authorizationForPort(port)) }),
          closePageFn: async (port, id) => closePage(port, id, { headers: authHeaders(await lifecycle.browserProfiles.authorizationForPort(port)), prefix: "/cdp-raw" }),
          openBrowser: async (port) => openBrowserCdp(port, { authorization: await lifecycle.browserProfiles.authorizationForPort(port), prefix: "/cdp-raw" }),
        }
      : {}),
  });

  const { createAuthorizer } = await import("../../secrets/identity-service.mjs");
  const { mayUseProfileNamed, profileRecordsFile, readProfileRecords } = await import("./profile-access.mjs");
  const keyFile = process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenant.id));
  const authorize = createAuthorizer({ tenant, tenantId: tenant.id, aud: "browser-broker" });
  const { createDecisionLog } = await import("../escalation/decision-log.mjs");
  const deps = {
    readKey: () => readBrowserGateKey(keyFile),
    identity: { authorize: (headers) => authorize(headers, "browser.use"), mayUse: (caller, name) => mayUseProfileNamed(tenant, caller, name, readProfileRecords(profileRecordsFile(tenant.id))) },
    audit: createDecisionLog(),
  };
  const server = createServer(createBrokerHandler(broker, log, deps));
  server.on("upgrade", createBrokerUpgrade(broker, log, deps));

  server.listen(PORT, "127.0.0.1", () => log(`listening on 127.0.0.1:${PORT} floor=${FLOOR_GB}GB idle=${idleMs}ms cap=${PAGE_CAP}`));
  const timer = setInterval(() => {
    broker.sweep().catch((e) => log(`sweep failed: ${e.message}`));
  }, SWEEP_MS);
  timer.unref?.();
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      clearInterval(timer);
      server.close(() => process.exit(0));
    });
  }
}
