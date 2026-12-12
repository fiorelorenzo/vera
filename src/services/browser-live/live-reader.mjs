// LOR-601, LOR-602, LOR-603: the live reader behind the head's browser panel.
//
// The shim (`mcp-shim.mjs`) knows a profile's pages only when the model calls it. The panel wants them as they are now,
// so this reads each profile's own debugging port directly: the list of tabs (`/json/list`), each tab's navigation
// history (`Page.getNavigationHistory` over one CDP connection per profile) and, for the tab that is in front, a picture.
// It runs only while at least one panel is connected (`subscribe`), and what it keeps is dropped when the last one leaves.
//
// What it does NOT do, by construction, and what the tests pin:
//   - It never asks the broker for a profile (`profile-broker.mjs` `ensure`): a profile whose port does not answer is
//     reported `running: false`, "spento", and stays stopped. Looking at a browser must not switch it on.
//   - It never opens, closes, focuses, navigates or raises a tab. The only commands it sends are `Target.attachToTarget`
//     (flattened, so one connection serves every tab), `Runtime.evaluate` of read-only expressions,
//     `Page.getNavigationHistory` and `Page.captureScreenshot`.
//   - It never captures a tab that is not in front. `Page.captureScreenshot` of a background tab is never answered
//     (LOR-599, `mcp-shim.mjs`) and the shim's fix was to bring the page to the front; a reader that did that would take
//     the window from a person driving the profile, so a background tab simply keeps the last picture it had while it was
//     in front (dropped when its address changes). The front tab is ONE per profile (LOR-656): a tab opened over CDP gets a window of
//     its own and every window's tab reads `visibilityState` "visible" (measured 2026-10-19, headful Chrome, three windows), so
//     visibility alone marks all of them. `document.hasFocus()` is true only in the window that has focus and follows
//     `/json/activate` (`/json/list` and `Target.getTargets` order do not follow it across windows). The front tab is the visible
//     one that has focus; when no window has focus (the person is in another app) it is the first visible tab of `/json/list`.
//   - It withholds a picture exactly when the shim withholds a frame (`frameRun` in `mcp-shim.mjs`), with the shim's own
//     functions from `frames.mjs` and `challenge-detect.mjs`: a person holds the profile (the escalation service's
//     `/browser-gate/control`, failing CLOSED, asked before the shot and again after it), the page cannot be read, a
//     password field of the page holds a value, or the page is a bot challenge. The one guard it cannot read is the
//     shim's in-memory "a request_secret is open" (that state lives in the shim's process in the head's container);
//     what it covers is the page itself, a field holding a value, which is what a typed password leaves behind.
//
// Near live (LOR-679, which supersedes the 2026-10-19 "no screencast" choice): while a panel asks for pictures, the front tab of
// a profile is captured in a loop of its own (`frameMs`, about a second or better, a shot never starts before the last one
// ended) rather than once per poll, and a tab that was not in front gets its picture when it first is (the loop shoots the
// new front tab at once). A tab that is shown in a window of its own (visible, not in front, which is where a tab opened over
// CDP goes) is shot too, one at a time every `backgroundMs`, never one that does not answer: a shot of a hidden tab is never
// answered and would only wait. No capture of any kind runs without a panel that asks for pictures: the loop ends with the
// last such subscriber. Every picture, front or not, passes the same checks below before it is kept.
//
// Pictures stay in memory (never on disk), as JPEG, at most `maxPictures` and `pictureTtlMs`, newest of each tab last to go.
//
// The activity feed (LOR-983) is a second kind of subscriber (`activity: true`): the head keeps one open for as long as it
// is open, panel or no panel, so it can tell that a browser is in use. It is the light read and nothing else: whether each
// profile runs, who holds it and when its tabs last changed (an address or the front tab moved), with no title, no address,
// no history and no picture. A profile is read for it with the visibility of each tab alone (no `Page.getNavigationHistory`),
// and no capture ever starts for it: `wantsPictures` counts only subscribers that asked for pictures.

import { createHash } from "node:crypto";
import { frameProbeFn, probeText, probeHoldsPassword, imageKind } from "../../../guard/frames.mjs";
import { detectChallenge } from "../../../guard/challenge-detect.mjs";
import { HIDDEN_TITLE, isBlankUrl, hostOnly, mapHistory, publicUrl, tabTitle } from "./live-history.mjs";
import { createPictureDenial, privacyProbeFn, probeIsSensitive } from "./live-policy.mjs";

/** The reasons a picture is withheld, as the panel's contract names them. */
export const WITHHELD = Object.freeze({ password: "password", challenge: "challenge", handoff: "handoff", unreadable: "unreadable", private: "private", sensitive: "sensitive" });

/** What a tab says of being in front: whether it is shown, and whether its window has focus. Read-only. */
const FRONT_READ = "({ visibility: document.visibilityState, focused: document.hasFocus() })";

/** The one tab of a profile that is in front: the visible tab that has focus, else the first visible tab in the list's order. */
function pickFront(pages) {
  const visible = pages.filter((page) => page.visible);
  return (visible.find((page) => page.focused) ?? visible[0])?.id ?? null;
}

const isPage = (t) => t && t.type === "page" && typeof t.id === "string" && /^[A-Za-z0-9]{8,64}$/.test(t.id) && !/^devtools:/i.test(String(t.url ?? ""));

/**
 * @param {object} deps
 * @param {Array<{ name: string, label: { it: string, en: string }, port: number, pictures?: boolean }>} deps.profiles - `pictures: false` shows the profile's tabs and history and never takes a picture of it
 * @param {{ hosts: readonly string[], words: readonly string[] }} [deps.neverPicture] - the tenant's closed list (`src/tenant/browser-live.mjs`)
 * @param {(profile: { name: string, port: number }) => Promise<string|null>} [deps.handoffProfileOf] - the profile's name for a handoff, or null
 * @param {() => Promise<Array<{ name: string, label: { it: string, en: string }, port: number, pictures?: boolean, handoffName?: string|null }>|null>} [deps.refresh] - the profiles the panel
 *   lists NOW (the tenant's mounts plus the profiles made in Settings), asked at most every `refreshMs` and before the first read; null keeps the last list. `profiles` is where it starts.
 * @param {(url: string) => Promise<any>} deps.fetchJson - a GET of a debugging port's JSON endpoint; rejects when the port does not answer
 * @param {(port: number) => Promise<string|null>} [deps.authFor] - the `Authorization` header value a container browser's front wants for its port (the one `fetchJson` sends), or null; with it a profile whose `/json/version` names no websocket is read through the front's raw door
 * @param {(wsUrl: string, options?: { headers?: Record<string, string> }) => Promise<{ send: Function, close: Function, closed: boolean }>} deps.openCdp
 * @param {(port: number) => Promise<{ clear: boolean, handoff: boolean }>} deps.handoffClear - the shim's `frameHandoffClear`, fail closed
 */
export function createLiveReader({
  profiles: initialProfiles,
  refresh = null,
  refreshMs = 10_000,
  handoffProfileOf = async () => null,
  fetchJson,
  authFor = async () => null,
  openCdp,
  handoffClear,
  neverPicture = { hosts: [], words: [] },
  now = Date.now,
  pollMs = 1500,
  captureMs = 3000,
  captureTimeoutMs = 6000,
  frameMs = 800,
  backgroundMs = 4000,
  backgroundTimeoutMs = 1500,
  shotQuality = 60,
  handoffRetryMs = 10_000,
  pictureTtlMs = 15 * 60 * 1000,
  maxPictures = 40,
  maxPictureBytes = 2 * 1024 * 1024,
  log = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  // The list the panel shows. It changes while the service runs (a profile made in Settings), so it is replaced in place by
  // `setProfiles` and every loop below reads it fresh.
  const profiles = [...initialProfiles];
  const runtime = new Map();
  const freshRuntime = () => ({
    running: false,
    conn: null,
    sessions: new Map(), // tab id -> CDP session id
    pages: [], // what the last read found: { id, title, url, front, history }
    withheld: new Map(), // tab id -> reason, of the last capture that decided it
    handoff: false,
    clearance: { clear: false, handoff: false },
    handoffRetryAt: 0,
    lastCaptureAt: 0,
    lastShotTab: null, // the tab the last front capture was of: a new front tab is shot at once
    lastBackgroundAt: 0,
    blocked: new Map(), // tab id -> the address it was at when a shot of it was not answered: not tried again until that moves
    // What the activity feed says (LOR-983). `sig` is what the last read saw of the profile's tabs (front tab, ids and addresses; never sent):
    // `undefined` before any read, `null` after a read that found the profile off. A change of it, or a profile that came on, moves `changedAt`.
    sig: undefined,
    changedAt: null,
    withHistory: false,
    connectNote: null, // why the last connection attempt failed, so that a reason repeats once, not every poll
    loop: null,
    handoffProfile: null,
    inflight: null,
  });
  const rtOf = (name) => {
    let rt = runtime.get(name);
    if (!rt) {
      rt = freshRuntime();
      runtime.set(name, rt);
    }
    return rt;
  };
  let refreshedAt = -Infinity;
  // Whether a tab is a page that is never photographed or described beyond its site: not a web page, or on the closed list.
  const denied = createPictureDenial(neverPicture);
  const pictures = new Map(); // `${profile}/${tab}` -> { buf, at, url, rev, digest }
  // Which image a picture is: it moves only when the bytes do, so a page that did not change keeps its image (its `at` still
  // says when it was last seen to be current) and the panel does not fetch it again. Never reused across a drop.
  let revisions = 0;
  const subscribers = new Set();
  let timer = null;
  let ticking = null;
  let latest = null;

  // A subscriber sees every profile (no `profiles` given) or only the named ones. A profile is read
  // (its debugging port is opened) only while a subscriber that may see it is connected, and photographed only while one
  // of those asked for pictures.
  const sees = (sub, name) => sub.sees(name);
  const wantedBy = (name) => [...subscribers].some((s) => sees(s, name));
  // The history of a profile's tabs is read only for a subscriber that draws it: the activity feed does not.
  const fullWantedBy = (name) => [...subscribers].some((s) => !s.activity && sees(s, name));
  const wantsPictures = (name) => [...subscribers].some((s) => s.pictures && sees(s, name));
  const keyOf = (profile, tab) => `${profile}/${tab}`;

  function dropPictures(profile, tab) {
    for (const key of [...pictures.keys()]) if (key.startsWith(`${profile}/`) && (tab === undefined || key === keyOf(profile, tab))) pictures.delete(key);
  }

  /** Expired and over-cap pictures go; the picture of a tab that is in front goes last. */
  function sweepPictures() {
    const t = now();
    for (const [key, pic] of pictures) if (t - pic.at > pictureTtlMs) pictures.delete(key);
    if (pictures.size <= maxPictures) return;
    const front = new Set();
    for (const [name, rt] of runtime) for (const page of rt.pages) if (page.front) front.add(keyOf(name, page.id));
    const order = [...pictures.entries()].sort((a, b) => Number(front.has(a[0])) - Number(front.has(b[0])) || a[1].at - b[1].at);
    for (const [key] of order) {
      if (pictures.size <= maxPictures) break;
      pictures.delete(key);
    }
  }

  /** The browser-level debugging connection of a profile. A devbox Chrome names its websocket in `/json/version`. A container
   * browser's front scrubs it there and keeps the real one behind its raw door (`/cdp-raw`, LOR-777), which wants the same bearer
   * for the page and for the socket; that bearer is `authFor(port)`, and it goes only to the loopback port the profile is on. */
  async function connect(p, rt) {
    if (rt.conn && !rt.conn.closed) return rt.conn;
    rt.conn = null;
    rt.sessions.clear();
    try {
      const base = `http://127.0.0.1:${p.port}`;
      const version = await fetchJson(`${base}/json/version`);
      if (typeof version?.webSocketDebuggerUrl === "string") {
        rt.conn = await openCdp(version.webSocketDebuggerUrl);
      } else {
        const authorization = await authFor(p.port).catch(() => null);
        if (!authorization) throw new Error("its /json/version names no websocket and no bearer is known for its raw door");
        const raw = await fetchJson(`${base}/cdp-raw/json/version`);
        const wsUrl = typeof raw?.webSocketDebuggerUrl === "string" ? new URL(raw.webSocketDebuggerUrl) : null;
        if (!wsUrl || wsUrl.protocol !== "ws:" || wsUrl.hostname !== "127.0.0.1" || Number(wsUrl.port) !== p.port) throw new Error("its raw door names no websocket on its own port");
        rt.conn = await openCdp(wsUrl.href, { headers: { authorization } });
      }
      rt.connectNote = null;
      return rt.conn;
    } catch (err) {
      // Said once per reason, not every poll: a browser the reader cannot reach would fill the log at the poll rate.
      if (rt.connectNote !== err.message) log(`${p.name}: no debugging connection (${err.message})`);
      rt.connectNote = err.message;
      return null;
    }
  }

  function stopLoop(rt) {
    if (rt.loop) clearTimer(rt.loop);
    rt.loop = null;
  }

  function markStopped(p, rt) {
    rt.running = false;
    rt.pages = [];
    rt.withheld.clear();
    rt.handoff = false;
    rt.clearance = { clear: false, handoff: false };
    rt.sessions.clear();
    stopLoop(rt);
    rt.blocked.clear();
    rt.lastShotTab = null;
    rt.sig = undefined;
    rt.changedAt = null;
    rt.withHistory = false;
    try {
      rt.conn?.close();
    } catch {
      // Already closed.
    }
    rt.conn = null;
    dropPictures(p.name);
  }

  /** The tab's session, its visibility and (`withHistory`) its history; never a command that changes the tab. */
  async function readTab(conn, rt, page, withHistory) {
    let sessionId = rt.sessions.get(page.id);
    if (!sessionId) {
      const attached = await conn.send("Target.attachToTarget", { targetId: page.id, flatten: true }, { timeoutMs: 2000 });
      sessionId = attached.sessionId;
      if (typeof sessionId !== "string") throw new Error("no session");
      rt.sessions.set(page.id, sessionId);
    }
    const [visible, history] = await Promise.allSettled([
      conn.send("Runtime.evaluate", { expression: FRONT_READ, returnByValue: true }, { sessionId, timeoutMs: 2000 }),
      withHistory ? conn.send("Page.getNavigationHistory", {}, { sessionId, timeoutMs: 2000 }) : Promise.resolve(null),
    ]);
    if (visible.status === "rejected" && history.status !== "fulfilled") rt.sessions.delete(page.id);
    const read = visible.status === "fulfilled" ? visible.value?.result?.value : null;
    return {
      visible: read?.visibility === "visible",
      focused: read?.focused === true,
      history: withHistory && history.status === "fulfilled" ? mapHistory(history.value, undefined, denied) : null,
    };
  }

  /** Asked every tick for a running profile; after a refusal at most every `handoffRetryMs`, so a handoff that lasts does
   * not write a decision-log row every poll (the service logs each refusal). A refusal stands until the next answer. */
  async function readClearance(p, rt) {
    if (rt.handoff && now() < rt.handoffRetryAt) return;
    let answer;
    try {
      answer = await handoffClear(p.port);
    } catch {
      answer = { clear: false, handoff: false };
    }
    rt.clearance = { clear: answer?.clear === true, handoff: answer?.handoff === true };
    rt.handoffBy = rt.clearance.handoff && answer?.heldBy === "person" ? "person" : "other";
    rt.handoff = rt.clearance.handoff;
    if (rt.handoff) {
      rt.handoffRetryAt = now() + handoffRetryMs;
      dropPictures(p.name);
    }
  }

  async function readProfile(p) {
    const rt = rtOf(p.name);
    let list = null;
    try {
      list = await fetchJson(`http://127.0.0.1:${p.port}/json/list`);
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) {
      markStopped(p, rt);
      rt.sig = null;
      return;
    }
    rt.running = true;
    const withHistory = fullWantedBy(p.name);
    const targets = list.filter(isPage);
    const conn = await connect(p, rt);
    const alive = new Set(targets.map((t) => t.id));
    for (const id of [...rt.sessions.keys()]) if (!alive.has(id)) rt.sessions.delete(id);
    for (const id of [...rt.withheld.keys()]) if (!alive.has(id)) rt.withheld.delete(id);
    for (const key of [...pictures.keys()]) if (key.startsWith(`${p.name}/`) && !alive.has(key.slice(p.name.length + 1))) pictures.delete(key);
    rt.handoffProfile = await handoffProfileOf(p).catch(() => null);
    const [, pages] = await Promise.all([
      readClearance(p, rt),
      Promise.all(
        targets.map(async (t) => {
          let seen = { visible: false, focused: false, history: null };
          if (conn) seen = await readTab(conn, rt, t, withHistory).catch(() => seen);
          const blank = isBlankUrl(t.url);
          // `faviconUrl` is what Chrome's tab list says of the page's own icon (when it knows it): it is only a hint for the logo of its site.
          return { id: t.id, title: t.title, url: t.url, favicon: typeof t.faviconUrl === "string" ? t.faviconUrl : null, blank, denied: !blank && denied(t), ...seen };
        }),
      ),
    ]);
    const frontId = pickFront(pages);
    for (const page of pages) page.front = page.id === frontId;
    rt.pages = pages;
    rt.withHistory = withHistory;
    // Whether anything moved since the last read: a tab opened, closed or navigated, another one in front, or the profile just came on.
    const sig = `${frontId ?? ""}|${pages.map((page) => `${page.id}=${page.url}`).join(",")}`;
    if (rt.sig === null || (rt.sig !== undefined && rt.sig !== sig)) rt.changedAt = now();
    rt.sig = sig;
    // A picture of a tab that is no longer in front shows what it showed, never what it shows now: once its address has
    // moved on, it goes. (The front tab's own picture stays until the next capture replaces it; its age says how old.)
    for (const page of pages) {
      const pic = pictures.get(keyOf(p.name, page.id));
      // A tab that has gone to a page on the closed list loses the picture it had, and the picture route stops serving it.
      if (pic && (page.denied || (!page.front && pic.url !== page.url))) pictures.delete(keyOf(p.name, page.id));
    }
  }

  /** One capture of a tab, with the shim's checks in the shim's order: the person check, the shot (with the page reads in
   * flight beside it, so a frame costs one round trip, not three), the person check again. Any failure to read withholds; a
   * shot that is not answered leaves things as they were and answers `false`. `timeoutMs` is how long a shot may wait. */
  async function capture(p, rt, page, timeoutMs = captureTimeoutMs) {
    rt.lastCaptureAt = now();
    const key = keyOf(p.name, page.id);
    const withhold = (why) => {
      rt.withheld.set(page.id, why);
      pictures.delete(key);
      return true;
    };
    const refusal = () => (rt.clearance.handoff ? WITHHELD.handoff : WITHHELD.unreadable);
    // An empty tab has nothing to show and nothing to hide: it is a blank tab, not a private one, and is never shot.
    if (page.blank) {
      rt.withheld.delete(page.id);
      pictures.delete(key);
      return true;
    }
    // Decided from the address and title before anything is asked of the page: a page on the closed list is never shot.
    if (page.denied) return withhold(WITHHELD.private);
    if (!rt.clearance.clear) return withhold(refusal());
    const conn = rt.conn;
    const sessionId = rt.sessions.get(page.id);
    if (!conn || conn.closed || !sessionId) return false;
    const read = (expression) => conn.send("Runtime.evaluate", { expression, returnByValue: true }, { sessionId, timeoutMs: 3000 });
    const [shotRes, answerRes, privacyRes] = await Promise.allSettled([
      conn.send("Page.captureScreenshot", { format: "jpeg", quality: shotQuality, optimizeForSpeed: true }, { sessionId, timeoutMs }),
      read(`(${frameProbeFn})()`),
      read(`(${privacyProbeFn})()`),
    ]);
    const failed = [shotRes, answerRes, privacyRes].find((r) => r.status === "rejected");
    if (failed) {
      log(`${p.name}: no picture (${failed.reason?.message ?? failed.reason})`);
      return false;
    }
    const shot = shotRes.value;
    const answer = answerRes.value?.result?.value;
    const privacy = privacyRes.value?.result?.value;
    if (subscribers.size === 0) return true; // the last panel left during the shot: nothing is kept
    const probe = probeText(answer);
    if (probe === null) return withhold(WITHHELD.unreadable);
    if (probeHoldsPassword(answer)) return withhold(WITHHELD.password);
    if (detectChallenge(probe).challenged) return withhold(WITHHELD.challenge);
    // What the shim's read does not look for: a one-time code, a card field, a card processor's frame. And where the tab is NOW:
    // it may have gone to a page on the closed list between the list that chose it and the shot.
    if (probeIsSensitive(privacy)) return withhold(WITHHELD.sensitive);
    if (denied({ url: privacy.href, title: privacy.title })) return withhold(WITHHELD.private);
    await readClearance(p, rt);
    if (!rt.clearance.clear) return withhold(refusal());
    const buf = typeof shot?.data === "string" ? Buffer.from(shot.data, "base64") : null;
    if (!buf || buf.length === 0 || buf.length > maxPictureBytes || imageKind(buf) !== "jpg" || subscribers.size === 0) return true;
    rt.withheld.delete(page.id);
    const digest = createHash("sha1").update(buf).digest("hex");
    const prior = pictures.get(key);
    const same = prior !== undefined && prior.digest === digest;
    pictures.set(key, { buf: same ? prior.buf : buf, at: now(), url: page.url, rev: same ? prior.rev : ++revisions, digest });
    sweepPictures();
    return true;
  }

  /** Runs `capture` as the profile's one capture in flight, then lets the panel know. */
  function shoot(p, rt, page, { background = false } = {}) {
    if (!background) rt.lastShotTab = page.id;
    else rt.lastBackgroundAt = now();
    rt.inflight = capture(p, rt, page, background ? backgroundTimeoutMs : captureTimeoutMs)
      .then((answered) => {
        // A shot of a tab in a window of its own that is not answered is not tried again until the tab moves on.
        if (background && !answered) rt.blocked.set(page.id, page.url);
      })
      .catch((err) => log(`${p.name}: capture failed (${err.message})`))
      .finally(() => {
        rt.inflight = null;
        if (subscribers.size > 0) emit();
      });
    return rt.inflight;
  }

  /** The tab to shoot in the background: shown in a window of its own, not in front, with the oldest picture (or none). */
  function backgroundTarget(p, rt) {
    for (const [id, url] of [...rt.blocked]) {
      const page = rt.pages.find((x) => x.id === id);
      if (!page || page.url !== url || !page.visible) rt.blocked.delete(id);
    }
    const candidates = rt.pages.filter((page) => page.visible && !page.front && !page.blank && !page.denied && !rt.blocked.has(page.id));
    const age = (page) => pictures.get(keyOf(p.name, page.id))?.at ?? 0;
    return candidates.sort((a, b) => age(a) - age(b))[0] ?? null;
  }

  /** The capture loop of one profile (LOR-679): the front tab about every `frameMs`, a window-of-its-own tab every
   * `backgroundMs`. It ends by itself when no panel that asks for pictures sees the profile, and the poll starts it. */
  function startLoop(p, rt) {
    if (!frameMs || rt.loop) return;
    const step = async () => {
      rt.loop = null;
      if (!wantsPictures(p.name) || p.pictures === false || !rt.running) return;
      const began = now();
      if (!rt.inflight) {
        const front = rt.pages.find((page) => page.front);
        const background = now() - rt.lastBackgroundAt >= backgroundMs ? backgroundTarget(p, rt) : null;
        if (background) await shoot(p, rt, background, { background: true });
        else if (front) await shoot(p, rt, front);
      }
      if (!wantsPictures(p.name) || !rt.running || rt.loop) return;
      rt.loop = setTimer(step, Math.max(0, frameMs - (now() - began)));
      rt.loop?.unref?.();
    };
    rt.loop = setTimer(step, 0);
    rt.loop?.unref?.();
  }

  function startCaptures() {
    for (const p of profiles) {
      const rt = rtOf(p.name);
      if (!wantsPictures(p.name)) continue;
      if (p.pictures === false || !rt.running) continue;
      startLoop(p, rt);
      if (rt.inflight) continue;
      const front = rt.pages.find((page) => page.front);
      if (!front) continue;
      // The poll also shoots: on its own interval, and at once for a tab that has just come to the front.
      if (now() - rt.lastCaptureAt < captureMs && rt.lastShotTab === front.id) continue;
      shoot(p, rt, front);
    }
  }

  /** What the panel is sent. Addresses are origin and path only. */
  function snapshot(sees = null) {
    return {
      at: now(),
      profiles: profiles.filter((p) => sees === null || sees(p.name)).map((p) => {
        const rt = rtOf(p.name);
        return {
          name: p.name,
          label: p.label,
          running: rt.running,
          handoff: rt.running && rt.handoff,
          // Who holds it: "person" = this panel's own tap (it may end it); "other" = the assistant or a worker (it may not).
          handoffBy: rt.running && rt.handoff ? rt.handoffBy ?? "other" : null,
          // Kept while a person holds it: the panel ends a handoff it started by this name (and does not offer a second one).
          // A profile that is off carries it too (the registry's own name for it): taking control of it starts it.
          handoffProfile: (rt.running ? rt.handoffProfile : null) ?? p.handoffName ?? null,
          // `false`: the tenant switched this profile's pictures off, and the panel says so instead of "no picture yet".
          pictures: p.pictures !== false,
          tabs: rt.running
            ? rt.pages.map((page) => {
                const pic = rt.handoff || page.denied || page.blank ? null : pictures.get(keyOf(p.name, page.id));
                const withheld = page.denied ? WITHHELD.private : rt.handoff && page.front ? WITHHELD.handoff : (rt.withheld.get(page.id) ?? null);
                // A tab that is withheld or denied is its site and a fixed title: no title, no path, no history.
                if (withheld !== null) {
                  return { id: page.id, title: HIDDEN_TITLE, url: hostOnly(page.url), front: page.front, picture: null, withheld, history: null };
                }
                // An empty tab has nothing to say: a fixed empty title and no history, whatever the browser reports for it.
                if (page.blank) return { id: page.id, title: "", url: "", front: page.front, picture: null, withheld: null, history: null };
                return {
                  id: page.id,
                  title: tabTitle(page.title, page.url),
                  url: publicUrl(page.url),
                  front: page.front,
                  picture: pic ? { at: pic.at, rev: pic.rev } : null,
                  withheld,
                  history: page.history,
                };
              })
            : [],
        };
      }),
    };
  }

  /**
   * What the activity feed is sent (LOR-983): per profile whether it runs, who holds it and when its tabs last changed (`changedAt`, the
   * service's clock, `null` before anything moved since it was first read). No title, address, history or picture is here.
   */
  function activitySnapshot(sees = null) {
    return {
      at: now(),
      profiles: profiles.filter((p) => sees === null || sees(p.name)).map((p) => {
        const rt = rtOf(p.name);
        return {
          name: p.name,
          label: p.label,
          running: rt.running,
          handoff: rt.running && rt.handoff,
          handoffBy: rt.running && rt.handoff ? rt.handoffBy ?? "other" : null,
          changedAt: rt.running ? rt.changedAt : null,
        };
      }),
    };
  }

  function emit() {
    latest = snapshot();
    for (const sub of subscribers) {
      const view = sub.activity ? activitySnapshot(sub.sees) : sub.everything ? latest : snapshot(sub.sees);
      const { at, ...rest } = view;
      const body = JSON.stringify(rest);
      if (sub.last === body) continue;
      sub.last = body;
      try {
        sub.onState(view);
      } catch (err) {
        log(`a subscriber failed (${err.message})`);
      }
    }
  }

  /** Takes the profiles the panel lists now from `refresh`; a profile that left stops being read. */
  function setProfiles(next) {
    const names = new Set(next.map((p) => p.name));
    for (const p of [...profiles]) {
      if (names.has(p.name)) continue;
      markStopped(p, rtOf(p.name));
      runtime.delete(p.name);
      dropPictures(p.name);
    }
    profiles.splice(0, profiles.length, ...next);
  }

  async function refreshProfiles() {
    if (refresh === null || now() - refreshedAt < refreshMs) return;
    refreshedAt = now();
    try {
      const next = await refresh();
      if (Array.isArray(next)) setProfiles(next);
    } catch (err) {
      log(`profile list unavailable (${err.message})`);
    }
  }

  async function tick() {
    if (ticking) return ticking;
    ticking = (async () => {
      try {
        await refreshProfiles();
        // A second pass only when a panel joined while the first read was under way: it must not be sent tabs without their history.
        for (let pass = 0; pass < 2; pass += 1) {
          await Promise.all(
            profiles.map((p) => {
              if (wantedBy(p.name)) return readProfile(p).catch((err) => log(`${p.name}: read failed (${err.message})`));
              // Nobody connected may see it: its port is not touched, and what an earlier read kept is dropped.
              if (rtOf(p.name).running || rtOf(p.name).conn) markStopped(p, rtOf(p.name));
              return null;
            }),
          );
          const missing = profiles.some((p) => rtOf(p.name).running && fullWantedBy(p.name) && !rtOf(p.name).withHistory);
          if (!missing || subscribers.size === 0) break;
        }
        // Every panel left while this read was in flight: it opened connections that nothing needs now.
        if (subscribers.size === 0) return idleDown();
        sweepPictures();
        startCaptures();
        emit();
      } finally {
        ticking = null;
      }
    })();
    return ticking;
  }

  function schedule(ms) {
    timer = setTimer(async () => {
      timer = null;
      await tick().catch((err) => log(`tick failed (${err.message})`));
      if (subscribers.size > 0 && timer === null) schedule(pollMs);
    }, ms);
    timer?.unref?.();
  }

  function idleDown() {
    if (timer) clearTimer(timer);
    timer = null;
    latest = null;
    pictures.clear();
    for (const p of profiles) {
      const rt = rtOf(p.name);
      markStopped(p, rt);
      rt.lastCaptureAt = 0;
    }
  }

  return {
    /** A panel client. `pictures` asks for the front tabs' pictures while it is connected. Returns how to leave. */
    subscribe({ pictures: asks = false, profiles: only = null, activity = false } = {}, onState) {
      // `only`: nothing (every profile), the names, or a function asked each time (the list changes while a panel is open).
      const named = Array.isArray(only) || only instanceof Set ? new Set(only) : null;
      // The activity feed never asks for pictures: it is the light read.
      const sub = { onState, pictures: Boolean(asks) && !activity, activity: Boolean(activity), last: null, everything: only === null, sees: only === null ? () => true : typeof only === "function" ? only : (name) => named.has(name) };
      // What is on hand is replayed only when every profile this subscriber may see was already being read for another (and, for a panel, read with its history).
      const warm = latest !== null && profiles.filter((p) => sub.sees(p.name)).every((p) => (sub.activity ? wantedBy(p.name) : fullWantedBy(p.name)));
      subscribers.add(sub);
      if (warm) {
        const view = sub.activity ? activitySnapshot(sub.sees) : sub.everything ? latest : snapshot(sub.sees);
        sub.last = JSON.stringify((({ at, ...rest }) => rest)(view));
        try {
          onState(view);
        } catch {
          // The caller's own failure.
        }
      }
      if (timer === null && !ticking) schedule(0);
      // A panel joining a profile that was read for the activity feed alone needs the history now, not at the next poll.
      else if (!warm && !sub.activity && timer !== null && !ticking) {
        clearTimer(timer);
        timer = null;
        schedule(0);
      }
      return () => {
        subscribers.delete(sub);
        if (subscribers.size === 0) idleDown();
      };
    },
    /**
     * The sites a profile has open or has just been to that a logo may be looked up for (LOR-785), by host, each with the icon address the open page itself
     * named when it did. Never a blank tab, a page on the closed list or a step of a tab's history that is hidden: the panel shows those by name only, and
     * nothing is fetched for a site it will not describe. Empty for a profile that is off.
     * @returns {Map<string, string|null>}
     */
    logoSites(profile) {
      const sites = new Map();
      const rt = runtime.get(profile);
      if (!rt?.running) return sites;
      const add = (address, hint) => {
        let host = "";
        try {
          const u = new URL(address);
          host = u.protocol === "https:" || u.protocol === "http:" ? u.hostname.toLowerCase() : "";
        } catch {
          host = "";
        }
        if (host !== "" && (!sites.has(host) || (sites.get(host) === null && hint))) sites.set(host, hint ?? null);
      };
      for (const page of rt.pages) {
        if (page.blank || page.denied) continue;
        add(page.url, page.favicon);
        for (const step of page.history?.entries ?? []) if (step.title !== HIDDEN_TITLE && step.url !== "") add(step.url, null);
      }
      return sites;
    },
    /** The newest picture of a tab, or `null`. */
    picture(profile, tab) {
      const pic = pictures.get(keyOf(profile, tab));
      return pic ? { buf: pic.buf, at: pic.at } : null;
    },
    snapshot,
    setProfiles,
    /** One poll now, for a test; `idle()` waits for any capture it started. */
    tick,
    async idle() {
      await Promise.all([...runtime.values()].map((rt) => rt.inflight));
    },
    get subscribers() {
      return subscribers.size;
    },
    stop() {
      subscribers.clear();
      idleDown();
    },
  };
}
