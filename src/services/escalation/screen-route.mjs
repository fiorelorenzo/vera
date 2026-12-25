// The screen of a handoff, shown inside the head.
//
// While a handoff (`handoff.mjs`) is open, the profile's container front serves its VNC screen as a WebSocket at `/websockify` on the
// profile's loopback port (`deploy/browser-container/screen.mjs`), and the record keeps that port (`screen`). The head's signed-in session opens that screen here, never anything else: this module is
// the escalation service's `/head/screen` surface, called by the head's own routes with the shared key and the person's signed
// identity, on the loopback address only. The page then speaks to the head (`/api/tenant/screen/<profile>/ws`), which dials this.
//
//   POST /head/screen/status   {profile} -> whether the caller's handoff on it is open, who holds it, its deadline
//   POST /head/screen/done     {profile} -> "I am done" on the caller's handoff, whoever asked for it
//   GET  /head/screen/<profile>  (WebSocket upgrade) the RFB stream, passed through to the profile's `/websockify`
//
// What it refuses, and why:
//   - a request with no key, or a browser (an Origin or Sec-Fetch-Site header): the head's server is the only caller;
//   - a caller who cannot be told apart, or lacks `browser.use`, or whose handoff this is not (the profile has
//     to be one they own and the record theirs): such a handoff is "not open", never "forbidden";
//   - a socket after the handoff stopped being open: every socket is cut within SWEEP_MS of the record closing, whatever
//     closed it, and told why with a WebSocket close frame (4001) when the handoff is what ended;
//   - an address: nothing here is ever returned that names the port, and the model has no route to this surface.
// The VNC server takes no password: it listens on the container's own loopback, and the front asks the profile's bearer of whoever opens
// the screen (`screenHeaders`).
import { askedOf } from "./handoff-state.mjs";
import { connect } from "node:net";
import { ownsRecord } from "../../tenant/scope.mjs";
import { mayUseProfileNamed, profileRecordsFile, readProfileRecords } from "../browser-broker/profile-access.mjs";

const PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SCREEN_PATH = /^\/head\/screen\/([a-z0-9][a-z0-9-]{0,31})$/;
const SWEEP_MS = 2000;
/** After the screen's socket goes away, how long the record is given to say the handoff ended before the drop is reported as a fault. */
const SETTLE_MS = 1500;
/** One person on one screen, plus the overlap of a reconnect. */
const MAX_SOCKETS = 3;
/** How long a handoff may have no socket before the window it resized is put back. */
const IDLE_MS = 8000;
const FORWARDED = ["connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol"];
export const CLOSE_ENDED = 4001;

/** A server-to-client WebSocket close frame (unmasked), so the head can tell "the handoff ended" from a dropped connection. */
function closeFrame(code, reason) {
  const text = Buffer.from(reason);
  return Buffer.concat([Buffer.from([0x88, 2 + text.length, code >> 8, code & 0xff]), text]);
}

/**
 * @param {object} deps
 * @param {() => object} deps.tenant - the served tenant (identity and ownership rules)
 * @param {(headers: object) => { status: number, code: string, reason: string } | null} deps.keyRefusal - the shared head key's check
 * @param {(headers: object, capability: string) => { ok: true, caller: object } | { ok: false, status: number }} deps.authorize - aud `escalation`
 * @param {(profile: string) => object|null} deps.openHandoffOn - the open handoff record on a profile, with its `screen` port
 * @param {(id: string) => boolean} deps.isHandoffOpen
 * @param {(args: { profile: string, requester: string, caller: object }) => Promise<{ closed: boolean, reason?: string }>} deps.endHandoff
 * @param {(record: object) => Promise<"resolved"|"already-answered">} deps.answerGate - answers the handoff's own gate "I am done"
 * @param {(port: number, host: string) => import("node:net").Socket} [deps.dial]
 * @param {(tenant: object) => object} [deps.profileRecords] - the records of the profiles Settings made (`profile-access.mjs`), read per request
 * @param {(profile: string) => Promise<Record<string, string> | null> | Record<string, string> | null} [deps.screenHeaders] - what a profile's own screen asks of its client besides the upgrade: the container browser's bearer.
 */
export function createScreenRoute({ tenant, keyRefusal, authorize, openHandoffOn, isHandoffOpen, endHandoff, answerGate, fit = null, idleMs = IDLE_MS, dial = connect, profileRecords = (t) => readProfileRecords(profileRecordsFile(t.id)), screenHeaders = () => null, sweepMs = SWEEP_MS, settleMs = SETTLE_MS, log = () => {} }) {
  const live = new Map(); // handoff id -> sockets to cut when it closes
  const refuse = (status, code, reason) => ({ status, body: { ok: false, code, reason } });

  const heldBy = (record) => (record.requestedBy === "person" ? "person" : String(record.requestedBy).startsWith("worker:") ? "worker" : String(record.requestedBy).startsWith("machine:") ? "machine" : record.requestedBy === "vera" ? "vera" : null);

  /** The caller's open handoff on `profile`, or null: none, or somebody else's (indistinguishable on purpose). */
  function handoffOf(profile, caller) {
    const record = PROFILE.test(String(profile)) ? openHandoffOn(profile) : null;
    if (!record) return null;
    const t = tenant();
    if (!ownsRecord(t, caller, record.userId)) return null;
    if (!mayUseProfileNamed(t, caller, profile, profileRecords(t))) return null;
    return record;
  }

  async function status(payload, caller) {
    const profile = payload?.profile;
    if (typeof profile !== "string" || !PROFILE.test(profile)) return refuse(400, "invalid", "malformed profile");
    const record = handoffOf(profile, caller);
    return { status: 200, body: { ok: true, open: Boolean(record), heldBy: record ? heldBy(record) : null, deadline: record?.deadline ?? null, ...(record ? askedOf(record) : {}) } };
  }

  /** Full screen: the profile's desktop and Chrome window take the size of the head's layer (`screen-fit.mjs`). */
  async function fitScreen(payload, caller) {
    const profile = payload?.profile;
    if (typeof profile !== "string" || !PROFILE.test(profile)) return refuse(400, "invalid", "malformed profile");
    const record = handoffOf(profile, caller);
    if (!record) return refuse(404, "no-handoff", "no handoff of yours is open on this profile");
    if (!fit) return refuse(501, "unsupported", "this host cannot resize the window");
    const outcome = await fit.fit(profile, record.id, { width: payload?.width, height: payload?.height });
    return outcome.ok ? { status: 200, body: { ok: true, width: outcome.width, height: outcome.height } } : refuse(outcome.code === "invalid" ? 400 : 502, outcome.code, outcome.reason);
  }

  /** Leaving full screen: both go back. Nothing to put back is still a success. */
  async function unfitScreen(payload, caller) {
    const profile = payload?.profile;
    if (typeof profile !== "string" || !PROFILE.test(profile)) return refuse(400, "invalid", "malformed profile");
    const record = handoffOf(profile, caller);
    if (!record) return refuse(404, "no-handoff", "no handoff of yours is open on this profile");
    if (fit) await fit.restore(profile);
    return { status: 200, body: { ok: true } };
  }

  async function done(payload, caller) {
    const profile = payload?.profile;
    if (typeof profile !== "string" || !PROFILE.test(profile)) return refuse(400, "invalid", "malformed profile");
    const record = handoffOf(profile, caller);
    if (!record) return refuse(404, "no-handoff", "no handoff of yours is open on this profile");
    // The person's own take-control closes at once. Anybody else's (Vera's, a worker's) is answered as its gate
    // says, "I'm done", which is what resumes whoever waits; the screen closes with it within a few seconds.
    if (record.requestedBy === "person") {
      const closed = await endHandoff({ profile, requester: "person", caller });
      if (closed.closed && fit) await fit.restore(profile);
      return closed.closed ? { status: 200, body: { ok: true, closed: true } } : refuse(409, "not-closed", closed.reason ?? "the handoff could not be closed");
    }
    // No question yet (its setup never finished): the person ends it all the same.
    if (!record.gateId) {
      const closed = await endHandoff({ profile, requester: "owner", caller });
      return closed.closed ? { status: 200, body: { ok: true, closed: true } } : refuse(409, "not-closed", closed.reason ?? "the handoff could not be closed");
    }
    await answerGate(record);
    return { status: 200, body: { ok: true, closed: true } };
  }

  /** One head-side connection and its dial to the screen, kept per handoff so they can be cut together. */
  function track(id, pair) {
    let set = live.get(id);
    if (!set) live.set(id, (set = new Set()));
    set.add(pair);
    pair.client.once("close", () => set.delete(pair));
  }

  /** The WebSocket upgrade. `socket` is the browser-side (head-side) connection; every refusal is plain HTTP before the upgrade. */
  function upgrade(req, socket, head) {
    socket.on("error", () => socket.destroy());
    const reject = (code, text) => socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`);
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return reject(403, "Forbidden");
    const refusal = keyRefusal(req.headers);
    if (refusal) return reject(refusal.status, "Forbidden");
    let checked;
    try {
      checked = authorize(req.headers, "browser.use");
    } catch (e) {
      log(`screen: identity could not be checked: ${e.message}`);
      return reject(503, "Service Unavailable");
    }
    if (!checked.ok) return reject(checked.status === 401 ? 401 : 403, "Forbidden");
    const match = SCREEN_PATH.exec(String(req.url).split("?")[0]);
    const record = match ? handoffOf(match[1], checked.caller) : null;
    if (!record) return reject(404, "Not Found");
    if ((live.get(record.id)?.size ?? 0) >= MAX_SOCKETS) return reject(429, "Too Many Requests");

    const upstream = dial(record.screen.port, "127.0.0.1");
    // Small messages that each wait for an answer (RFB's handshake): no Nagle on either side of the bridge (`deploy/browser-container/screen.mjs`).
    socket.setNoDelay?.(true);
    upstream.setNoDelay?.(true);
    track(record.id, { client: socket, upstream });
    upstream.on("error", () => upstream.destroy());
    // An http server's sockets allow half-open connections: the client going away is an `end` first, and nothing closes by itself.
    socket.on("end", () => upstream.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.once("connect", async () => {
      // The container's front asks the profile's own bearer of its screen.
      let extra = null;
      try {
        extra = await screenHeaders(match[1]);
      } catch (e) {
        log(`screen: the profile's screen headers could not be made: ${e.message}`);
      }
      if (upstream.destroyed) return;
      const lines = [`GET /websockify HTTP/1.1`, `host: 127.0.0.1:${record.screen.port}`];
      for (const name of FORWARDED) if (req.headers[name] !== undefined) lines.push(`${name}: ${req.headers[name]}`);
      for (const [name, value] of Object.entries(extra ?? {})) lines.push(`${name}: ${value}`);
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream, { end: false });
      upstream.pipe(socket, { end: false });
    });
    upstream.once("close", () => {
      if (socket.destroyed) return;
      // The screen stops before the record is marked closed: give the record a moment to say the handoff ended, so
      // the head is told "ended" (4001) and does not retry, instead of a dropped connection it would retry.
      const started = Date.now();
      const settle = () => {
        if (socket.destroyed) return;
        if (!isHandoffOpen(record.id)) {
          socket.end(closeFrame(CLOSE_ENDED, "ended"));
          return;
        }
        if (Date.now() - started >= settleMs) {
          socket.destroy();
          return;
        }
        setTimeout(settle, 100).unref();
      };
      settle();
    });
  }

  // A handoff that ended must not keep a screen open through a connection made while it was; nor keep the window at the
  // size of a layer nobody looks at: a record whose handoff is over, or whose sockets have been gone for `idleMs`
  // (a reconnect is given the time, and fits again when it is live), is put back.
  const idleSince = new Map(); // handoff id -> when its last socket went
  const sweeper = setInterval(() => {
    for (const [id, pairs] of live) {
      if (isHandoffOpen(id)) continue;
      for (const { client, upstream } of pairs) {
        upstream.destroy();
        if (!client.destroyed) client.end(closeFrame(CLOSE_ENDED, "ended"));
      }
      live.delete(id);
    }
    if (fit) {
      const now = Date.now();
      const fitted = fit.active();
      for (const id of [...idleSince.keys()]) if (!fitted.some((f) => f.handoffId === id)) idleSince.delete(id);
      for (const { profile, handoffId } of fitted) {
        if (!isHandoffOpen(handoffId)) {
          idleSince.delete(handoffId);
          fit.restore(profile);
        } else if ((live.get(handoffId)?.size ?? 0) === 0) {
          const since = idleSince.get(handoffId) ?? now;
          idleSince.set(handoffId, since);
          if (now - since >= idleMs) {
            idleSince.delete(handoffId);
            fit.restore(profile);
          }
        } else {
          idleSince.delete(handoffId);
        }
      }
    }
  }, sweepMs);
  sweeper.unref();

  return { status, done, fit: fitScreen, unfit: unfitScreen, upgrade, close: () => clearInterval(sweeper), sockets: (id) => live.get(id)?.size ?? 0 };
}
