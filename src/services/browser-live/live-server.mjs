#!/usr/bin/env node
// The loopback service the head's browser panel reads (`features.browserPanel`, unit
// `browser-live` service). It serves what `live-reader.mjs` reads from each Chrome profile's debugging
// port as a Server-Sent Events stream, and the newest picture of a tab as a JPEG, and nothing else.
//
// Who may ask: the head's own routes (`apps/librechat`, `api/server/routes/tenantBrowser.js`) on behalf of the
// signed-in person, with the key the head already shares with the escalation service (`browser-gate-key.mjs`,
// `<state>/browser-gate.key`, 0600, sent as `x-browser-gate-key`), read on every request. The checks the escalation
// service runs before any route are run here too: the request must name this service by its loopback address and a
// browser must not have sent it (no `Origin`, no `Sec-Fetch-Site`), so a page the model drives cannot make the box fetch
// its own tabs. The key is the check that holds; those two are the cheap layer in front of it. The chat voice never
// holds the key, and nothing here can act on a tab: the one write the panel offers, taking control, goes to the dispatch
// server's head surface, not to this service.
//
// It reads a profile only while a client is connected, and a client that did not ask for pictures (`pictures=0`, the
// panel closed) gets the tabs and history alone. `/live/activity` is lighter still: per profile whether it runs, who holds it
// and when its tabs last changed, with no title, address, history or picture, and it never makes the service take one. It also answers the logo of a site a person's profile has open (`/live/logo/<profile>/<site>`)
// and the tenant's palette for the letter mark of one that has none (`/live/palette`).

import { createServer } from "node:http";
import { BROWSER_GATE_KEY_HEADER, browserGateKeyFile, browserGateKeyMatches, defaultStateDir, readBrowserGateKey } from "../../secrets/browser-gate-key.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { createLiveReader } from "./live-reader.mjs";
import { profileLabel } from "./live-history.mjs";
import { BROWSER_LIVE_PORT, DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS } from "../../tenant/browser-live.mjs";

const HOST = "127.0.0.1";
export const DEFAULT_PORT = BROWSER_LIVE_PORT;
const PROFILE = /^[a-z0-9-]{1,40}$/;
const TAB = /^[A-Za-z0-9]{8,64}$/;
const SITE_HOST = /^[a-z0-9.-]{4,253}$/;

/**
 * @param {object} deps
 * @param {ReturnType<typeof createLiveReader>} deps.reader
 * @param {() => string|null} deps.readKey - the shared key, read per request
 * @param {number} deps.port - the port the Host header must name; 0 names the port the server is given when it listens (`listen(0)`), which is read from the server per request
 * @param {object|(() => object)} deps.tenant - the tenant, or a function that returns it afresh
 * @param {(headers: object, capability?: string) => { ok: boolean, status?: number, reason?: string, caller?: object }} deps.authorize - checks the signed identity (aud `browser-live`, `browser.use`) every request carries on top of the key
 * @param {readonly string[]|(() => readonly string[])} [deps.mounts] - the profile names the panel shows (a mount's name, or a Settings-made profile's own); a function is asked on every request, the list changes while the service runs
 * @param {(tenant: object, caller: object) => (name: string) => boolean} [deps.scopeOf] - which of those a caller may reach; the default is the mount's `canReachServer`
 * @param {number} [deps.heartbeatMs]
 * @param {{ site: (host: string, options?: { hint?: string }) => Promise<{ type: string, bytes: Buffer } | null> }} [deps.logos] - where a site's logo is fetched (`../../render/logos.mjs`); without it no tab has one
 */
export function createLiveServer({ reader, readKey, port, heartbeatMs = 15_000, tenant, authorize, mounts = [], scopeOf = null, logos = { site: async () => null } }) {
  const server = createServer((req, res) => {
    const bound = port || server.address().port;
    const reply = (status, body) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    const hostOk = req.headers.host === `${HOST}:${bound}` || req.headers.host === `localhost:${bound}`;
    if (!hostOk || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      return reply(403, { ok: false, reason: "this service is for the head, not for a page" });
    }
    if (req.method !== "GET") return reply(405, { ok: false, reason: "GET only" });
    const url = new URL(req.url ?? "/", `http://${HOST}:${bound}`);
    if (url.pathname === "/health") return reply(200, { ok: true, subscribers: reader.subscribers });
    const expected = readKey();
    if (!expected) return reply(503, { ok: false, reason: "this service has no head key, so it answers nobody" });
    if (!browserGateKeyMatches(req.headers[BROWSER_GATE_KEY_HEADER], expected)) return reply(403, { ok: false, reason: "missing or wrong key" });

    // The head names the person too, and only what that person may reach is read or sent.
    const checked = authorize(req.headers, "browser.use");
    if (!checked.ok) return reply(checked.status, { ok: false, reason: checked.reason });
    const t = typeof tenant === "function" ? tenant() : tenant;
    const reach = scopeOf ? scopeOf(t, checked.caller) : (mount) => canReachServer(t, checked.caller, mount);
    // A function, not a list: a profile made in Settings while this panel is open appears in it without a reconnect.
    const only = (name) => (typeof mounts === "function" ? mounts() : mounts).includes(name) && reach(name);

    // The panel's stream (`state`, with pictures when asked) and the activity feed (`activity`): the same connection and the same
    // checks, a different reader mode. The feed is the one the head keeps open whenever it is open; it carries no picture, address or title.
    const live = url.pathname === "/live/stream" ? "state" : url.pathname === "/live/activity" ? "activity" : null;
    if (live !== null) {
      const asks = url.searchParams.get("pictures");
      if (live === "state" && asks !== null && asks !== "0" && asks !== "1") return reply(400, { ok: false, reason: "pictures is 0 or 1" });
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(": connected\n\n");
      const leave = reader.subscribe({ pictures: live === "state" && asks === "1", activity: live === "activity", profiles: only }, (state) => {
        if (!res.writableEnded) res.write(`event: ${live}\ndata: ${JSON.stringify(state)}\n\n`);
      });
      const beat = setInterval(() => {
        if (!res.writableEnded) res.write(": keepalive\n\n");
      }, heartbeatMs);
      beat.unref?.();
      const done = () => {
        clearInterval(beat);
        leave();
      };
      req.on("close", done);
      res.on("error", done);
      return;
    }

    const picture = /^\/live\/picture\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (picture) {
      if (!PROFILE.test(picture[1]) || !TAB.test(picture[2])) return reply(400, { ok: false, reason: "malformed profile or tab" });
      // A profile the caller cannot reach answers as one that has no picture.
      if (!reach(picture[1])) return reply(404, { ok: false, reason: "no picture of that tab" });
      const found = reader.picture(picture[1], picture[2]);
      if (!found) return reply(404, { ok: false, reason: "no picture of that tab" });
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store", "content-length": found.buf.length, "x-picture-at": String(found.at) });
      res.end(found.buf);
      return;
    }
    // The tenant's colours, for the letter mark of a site that has no logo (a hue by name, `brand.palette`): the page has no other way to know them.
    if (url.pathname === "/live/palette") return reply(200, { palette: t.brand?.palette ?? {} });

    // A site's logo: of a site this person's profile has open or has just been to, and of none other, so this is not a way to have the
    // installation fetch an address of the caller's choosing. The answer is the same, nothing, for a profile that is not theirs and for a site with no logo.
    const logo = /^\/live\/logo\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (logo) {
      if (!PROFILE.test(logo[1]) || !SITE_HOST.test(logo[2])) return reply(400, { ok: false, reason: "malformed profile or site" });
      const sites = reach(logo[1]) ? (reader.logoSites?.(logo[1]) ?? new Map()) : new Map();
      if (!sites.has(logo[2])) return reply(404, { ok: false, reason: "no logo for that site" });
      return logos.site(logo[2], { hint: sites.get(logo[2]) ?? undefined }).then(
        (found) => {
          if (found === null) return reply(404, { ok: false, reason: "no logo for that site" });
          res.writeHead(200, {
            "content-type": found.type,
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
            "content-disposition": 'inline; filename="logo"',
            "cache-control": "private, max-age=300",
            "content-length": found.bytes.length,
          });
          return res.end(found.bytes);
        },
        () => reply(404, { ok: false, reason: "no logo for that site" }),
      );
    }
    return reply(404, { ok: false, reason: "GET /live/stream, /live/activity, /live/picture/<profile>/<tab>, /live/logo/<profile>/<site> or /live/palette" });
  });
  return server;
}

/** `{ name, label, port }` for every browser mount of the tenant, from the mount's own `--browserUrl` (the port every
 * other piece of the guard reads it from) and its title. */
export function profilesOf(tenant, isBrowserMount) {
  const out = [];
  for (const server of tenant.servers) {
    if (!isBrowserMount(server.name) || server.transport?.kind !== "stdio") continue;
    const args = server.transport.args.map(String);
    const at = args.indexOf("--browserUrl");
    const port = at === -1 ? NaN : Number(new URL(args[at + 1] ?? "http://invalid").port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    out.push({
      name: server.name,
      port,
      // The tenant's per-profile switch (`browserPanel.pictures`): `off` shows the profile's tabs and history and no picture.
      pictures: tenant.browserPanel?.pictures?.[server.name] !== "off",
      label: {
        it: profileLabel(server.title?.it, server.name.replace(/^browser-?/, "") || "main"),
        en: profileLabel(server.title?.en, server.name.replace(/^browser-?/, "") || "main"),
      },
    });
  }
  return out;
}

/** The shim's `frameHandoffClear` for a port: allowed and verified, or not. Fail CLOSED. `handoff` is the service saying
 * a person holds the profile, which the panel shows as such. */
export function gateHandoffClear(gateUrl, timeoutMs = 3000) {
  return async (cdpPort) => {
    try {
      const r = await fetch(`${gateUrl}/control`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "browser_frame", cdpPort, lastSnapshotAt: null, mutating: false, initiator: "unknown", runId: null }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const answer = await r.json();
      return { clear: r.ok && answer?.allowed === true && answer?.verified !== false, handoff: answer?.allowed === false && answer?.code === "HUMAN_HAS_CONTROL", heldBy: answer?.heldBy === "person" ? "person" : "other" };
    } catch {
      return { clear: false, handoff: false };
    }
  };
}

/**
 * The reader's `fetchJson`, sending the bearer a container browser's front wants for its pages. `authFor(port)` answers an `Authorization` header value or null (a devbox's
 * Chrome is behind a door that admits this service by what it is). `x-vera-watch` tells the front that this reader only looks (`deploy/browser-container/front.mjs`): it does not keep an idle browser headed.
 */
export function jsonReader({ authFor = async () => null, fetchImpl = fetch } = {}) {
  return async (url, timeoutMs = 1500) => {
    const authorization = await authFor(Number(new URL(url).port)).catch(() => null);
    const r = await fetchImpl(url, { ...(authorization ? { headers: { authorization, "x-vera-watch": "1" } } : {}), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    return r.json();
  };
}
const getJson = jsonReader();

if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadTenant } = await import("../../tenant/tenant.mjs");
  const { browserProfilesFor } = await import("../../browsers/for-tenant.mjs");
  const { isBrowserMount } = await import("../../../guard/gated-tools.mjs");
  const { openCdp } = await import("./cdp-session.mjs");
  const { tenantDir } = await import("../../tenant/tenant-dir.mjs");
  const tenant = loadTenant(tenantDir());
  // `BROWSER_LIVE_PORT` is the address its clients use (the Host header must name it); behind the activator the service listens on `BROWSER_LIVE_LISTEN_PORT` instead (`src/install/lazy-services.mjs`).
  const port = Number(process.env.BROWSER_LIVE_PORT) || DEFAULT_PORT;
  const listenPort = Number(process.env.BROWSER_LIVE_LISTEN_PORT) || port;
  const keyFile = process.env.BROWSER_GATE_KEY_FILE ?? browserGateKeyFile(defaultStateDir(tenant.id));
  const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  const { allProfiles, mayUseProfile, profileRecordsFile, readProfileRecords } = await import("../browser-broker/profile-access.mjs");
  const mountProfiles = profilesOf(tenant, isBrowserMount);
  const recordsFile = profileRecordsFile(tenant.id);

  // The name a handoff is requested under (`request_handoff`'s `profile`) is the registry's own; each profile below carries it (`handoffName`).
  const browserProfiles = browserProfilesFor(tenant);

  // Every profile the person may use: the tenant's mounts, the profiles Settings made that the box's registry lists, and with
  // `browserPanel.machineProfiles` every other profile of the registry.
  const machine = tenant.browserPanel?.machineProfiles === true;
  let listed = allProfiles({ mounts: mountProfiles, registry: [], records: {}, machine });
  async function currentProfiles() {
    let registry = [];
    try {
      const answer = await browserProfiles.list();
      if (answer?.enabled !== false && Array.isArray(answer?.profiles)) registry = answer.profiles;
    } catch (err) {
      log(`profile registry unavailable (${err.message})`);
    }
    listed = allProfiles({ mounts: mountProfiles, registry, records: readProfileRecords(recordsFile), machine });
    return listed.map(({ owner, mount, machine, ...p }) => p);
  }
  const profiles = await currentProfiles();

  // The same bearer for a container browser's pages and for the socket behind its raw door (`live-reader.mjs`, `connect`).
  const authFor = async (port) => (await browserProfiles.authorizationForPort?.(port)) ?? null;
  const reader = createLiveReader({
    profiles,
    refresh: currentProfiles,
    fetchJson: jsonReader({ authFor }),
    authFor,
    openCdp,
    handoffClear: gateHandoffClear(process.env.BROWSER_GATE_URL || "http://127.0.0.1:8321/browser-gate"),
    neverPicture: {
      hosts: tenant.browserPanel?.neverPicture ?? DEFAULT_NEVER_PICTURE_HOSTS,
      words: tenant.browserPanel?.neverPictureWords ?? DEFAULT_NEVER_PICTURE_WORDS,
    },
    pictureTtlMs: Number(process.env.BROWSER_FRAME_TTL_MS ?? 15 * 60 * 1000),
    maxPictures: Number(process.env.BROWSER_FRAME_MAX ?? 40),
    maxPictureBytes: Number(process.env.BROWSER_FRAME_MAX_BYTES ?? 2 * 1024 * 1024),
    // Near live: the front tab about every BROWSER_LIVE_FRAME_MS while a panel is open (0 = one picture per poll),
    // a tab in a window of its own every BROWSER_LIVE_BACKGROUND_MS.
    frameMs: Number(process.env.BROWSER_LIVE_FRAME_MS ?? 800),
    backgroundMs: Number(process.env.BROWSER_LIVE_BACKGROUND_MS ?? 4000),
    log,
  });
  const { createAuthorizer } = await import("../../secrets/identity-service.mjs");
  const authorize = createAuthorizer({ tenant, tenantId: tenant.id, aud: "browser-live" });
  const { createLogos } = await import("../../render/logos.mjs");
  const server = createLiveServer({ reader, logos: createLogos(), readKey: () => readBrowserGateKey(keyFile), port, tenant, authorize, mounts: () => listed.map((p) => p.name), scopeOf: (t, caller) => (name) => { const p = listed.find((x) => x.name === name); return p !== undefined && mayUseProfile(t, caller, p); } });
  server.listen(listenPort, HOST, () => log(`listening on ${HOST}:${listenPort} (clients use ${port}) profiles=${listed.map((p) => `${p.name}:${p.port}`).join(",")}`));
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      reader.stop();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    });
  }
}
