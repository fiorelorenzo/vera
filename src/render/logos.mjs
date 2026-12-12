// LOR-785: where a connector's or a site's logo comes from, and the one place the install goes out to fetch one.
//
// Source order (`docs/design/DECISIONS.md`, 2026-10-30, "Logos of connectors and sites"):
//   a connector:  the product's own logo of a catalog connector (`catalog`, the slot LOR-772's list fills; nothing fills it yet),
//                 else the icon the server declares in its MCP `serverInfo.icons` (`probe` reads it), else its host's favicon, else that of its registrable
//                 domain and that domain's `www.` (public suffix list, `tldts`; `mcp.linear.app` has none of its own, `linear.app` has);
//   a site:       the favicon the profile's open page names (`hint`, read from the browser's own tab list), else the icon the
//                 site's front page declares, else `/favicon.ico`, cached by host.
// Nothing here knows a third-party favicon service: every request goes to the host the logo belongs to, or to a host of the same
// site (the host itself, `www.` of it, a subdomain of it, or its registrable domain: never a public suffix), never to another one, so no outside party learns which sites a person uses.
//
// What a fetch is allowed to do (the same address policy as the page reader and the connector test, `url-guard.mjs`):
//   - https only, to an address that is public AFTER the name is resolved: the socket connects to exactly the address that was
//     judged (`pinnedLookup`), so a name that changes its answer between the check and the connect reaches nothing, and a name with
//     one private answer among public ones is refused; every redirect hop is judged again, by hand, and must stay on the same site;
//   - no cookie, no credential, no referrer; `Accept-Encoding: identity`, so a compressed body is never inflated here;
//   - at most `maxBytes` of body (a longer declared or actual body is refused, not truncated), `timeoutMs` per request and
//     `totalMs` for the whole lookup of one logo;
//   - only an image comes out: the declared content type must be an image type the head knows and the first bytes must be one of
//     them (the type served is what the bytes are, never what the sender said), a raster is bounded in pixels, and an SVG must be a
//     plain drawing (`svgProblem`, the judge of the Settings upload). The head only ever shows it through an `<img>`.
// A lookup that finds nothing, or is refused, answers `null`; the page draws the letter mark and never a broken image.
import https from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { parseTarget, pinnedLookup } from "../services/websearch/url-guard.mjs";
import { imageSize } from "../services/settings/image-size.mjs";
import { getDomain, getPublicSuffix } from "tldts";
import { svgProblem } from "./brand/svg-safety.mjs";

export const MAX_LOGO_BYTES = 96 * 1024;
export const MAX_PAGE_BYTES = 256 * 1024;
export const REQUEST_TIMEOUT_MS = 5000;
export const TOTAL_TIMEOUT_MS = 12_000;
/** A logo is shown at 36 pixels at most; a picture much bigger than that is not a logo and costs the browser memory to decode. */
export const MAX_LOGO_SIDE = 1024;
const MAX_REDIRECTS = 3;
const MAX_CANDIDATES = 3;
const MAX_ENTRIES = 300;

const HIT_MS = { site: 24 * 60 * 60 * 1000, connector: 60 * 60 * 1000 };
const MISS_MS = { site: 60 * 60 * 1000, connector: 5 * 60 * 1000 };

/** The types a logo is served as, which is the whole of what `sniffImage` can answer. */
export const LOGO_TYPES = Object.freeze(["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/svg+xml"]);
/** What a server may call a favicon, besides the types above. */
const DECLARED_TYPES = new Set([...LOGO_TYPES, "image/vnd.microsoft.icon"]);

const SVG_START = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i;

/** The type the first bytes say this is, or null when it is not an image a logo may be. Never trusts a name or a header. */
export function sniffImage(bytes) {
  const b = Buffer.from(bytes);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) return "image/gif";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && b.readUInt16LE(4) > 0) return "image/x-icon";
  if (SVG_START.test(b.toString("utf8", 0, Math.min(b.length, 2048)))) return "image/svg+xml";
  return null;
}

/**
 * `{ type, bytes }` when `bytes` are a logo the head will show, else null: an image by its own first bytes, within `maxBytes`, of a
 * bounded size in pixels, and an SVG that is a plain drawing.
 */
export function checkImage(bytes, { maxBytes = MAX_LOGO_BYTES } = {}) {
  const b = Buffer.from(bytes);
  if (b.length === 0 || b.length > maxBytes) return null;
  const type = sniffImage(b);
  if (type === null) return null;
  if (type === "image/svg+xml") return svgProblem(b.toString("utf8")) === null ? { type, bytes: b } : null;
  let size = null;
  if (type === "image/gif") size = { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  else if (type !== "image/x-icon") size = imageSize(b, type === "image/jpeg" ? "jpeg" : type === "image/png" ? "png" : "webp");
  if (type !== "image/x-icon" && (size === null || !(size.width > 0 && size.height > 0) || size.width > MAX_LOGO_SIDE || size.height > MAX_LOGO_SIDE)) return null;
  return { type, bytes: b };
}

const stripWww = (host) => host.replace(/^www\./, "");

/** The registrable domain of a host by the public suffix list (`tldts` ships it, ICANN and private sections): `linear.app` for `mcp.linear.app`, `foo.co.uk` for `a.foo.co.uk`. Null for a public suffix itself, an address or a single label. */
export function registrableDomain(host) {
  const name = String(host).toLowerCase().replace(/\.+$/, "");
  return getDomain(name, { allowPrivateDomains: true }) ?? null;
}

/** Whether `name` is a public suffix (`com`, `co.uk`, `github.io`): never a site, whoever it is a parent of. */
const isPublicSuffix = (name) => getPublicSuffix(name, { allowPrivateDomains: true }) === name;

/** Whether two hosts are one site for the purpose of a logo: the same host, `www.` of it, or a subdomain of the other, where the parent is never a public suffix. */
export function sameSite(a, b) {
  const x = stripWww(String(a).toLowerCase().replace(/\.+$/, ""));
  const y = stripWww(String(b).toLowerCase().replace(/\.+$/, ""));
  if (x === "" || y === "") return false;
  if (x === y) return true;
  const [child, parent] = x.length > y.length ? [x, y] : [y, x];
  return child.endsWith(`.${parent}`) && !isPublicSuffix(parent);
}

const SITE_HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** A host name a site's logo may be looked up for: a lower-case DNS name with at least two labels, never an address. */
export function validSiteHost(host) {
  return typeof host === "string" && SITE_HOST.test(host) && isIP(host) === 0 && !/^[0-9.]+$/.test(host);
}

const DATA_URI = /^data:([a-z]+\/[a-z0-9.+-]+)?((?:;[a-z0-9-]+=[^;,]*)*)(;base64)?,([\s\S]*)$/i;

/** The bytes of a `data:` address (a server's or a page's inline icon), or null. Bounded: a longer one is not read. */
export function decodeDataUri(uri, maxBytes = MAX_LOGO_BYTES) {
  if (typeof uri !== "string" || uri.length > Math.ceil(maxBytes * 1.4) + 200) return null;
  const m = DATA_URI.exec(uri.trim());
  if (!m) return null;
  try {
    return m[3] ? Buffer.from(m[4], "base64") : Buffer.from(decodeURIComponent(m[4]), "utf8");
  } catch {
    return null;
  }
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const ATTRIBUTE = /([a-zA-Z][a-zA-Z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/**
 * The icons a page's `<link>` tags declare, best first: an SVG or an "any" size, then the largest raster up to 512 pixels, `apple-touch-icon`
 * before a plain one of the same size. Each is `{ href }`, resolved against `base`; `mask-icon` (a one-colour Safari pin) is not a logo.
 */
export function pageIcons(html, base) {
  const found = [];
  for (const tag of String(html).matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = {};
    for (const m of tag[1].matchAll(ATTRIBUTE)) attrs[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? "").replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => ENTITIES[n]);
    const rel = String(attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon") && !rel.includes("apple-touch-icon-precomposed")) continue;
    if (typeof attrs.href !== "string" || attrs.href.trim() === "") continue;
    let href;
    try {
      href = attrs.href.trim().startsWith("data:") ? attrs.href.trim() : new URL(attrs.href.trim(), base).href;
    } catch {
      continue;
    }
    const sizes = String(attrs.sizes ?? "").toLowerCase();
    const width = Math.max(0, ...[...sizes.matchAll(/(\d+)x\d+/g)].map((s) => Number(s[1])));
    const vector = /svg/i.test(attrs.type ?? "") || /\.svg(?:[?#]|$)/i.test(href) || sizes.includes("any");
    const score = vector ? 1000 : width > 512 ? 0 : width || 32;
    found.push({ href, score: score * 2 + (rel.includes("apple-touch-icon") ? 1 : 0) });
  }
  return found.sort((a, b) => b.score - a.score).map(({ href }) => ({ href }));
}

/**
 * The icons an MCP server declared in `serverInfo.icons` (`{ src, mimeType?, sizes?, theme? }`), best first and at most a few: the ones for
 * a light page before those for a dark one, a drawing before a raster, the larger raster before the smaller. A malformed entry is skipped.
 */
export function pickIcons(icons) {
  if (!Array.isArray(icons)) return [];
  const list = [];
  for (const icon of icons.slice(0, 16)) {
    if (icon === null || typeof icon !== "object" || typeof icon.src !== "string" || icon.src === "") continue;
    const sizes = Array.isArray(icon.sizes) ? icon.sizes.join(" ") : String(icon.sizes ?? "");
    const width = Math.max(0, ...[...sizes.toLowerCase().matchAll(/(\d+)x\d+/g)].map((s) => Number(s[1])));
    const vector = /svg/i.test(String(icon.mimeType ?? "")) || /\.svg(?:[?#]|$)/i.test(icon.src) || sizes.toLowerCase().includes("any");
    const score = (vector ? 1000 : width > 512 ? 0 : width || 32) * 2 + (icon.theme === "dark" ? 0 : 1);
    list.push({ src: icon.src.trim(), score });
  }
  return list.sort((a, b) => b.score - a.score).slice(0, MAX_CANDIDATES);
}

/**
 * One GET by hand: the target judged by the address policy, the socket pinned to the address that was judged, the body read up to
 * `maxBytes`. Resolves `{ location }` for a redirect, `{ type, bytes }` for a 200 whose declared type `typeOk` accepts, null for anything else
 * (a refusal, an error, a timeout, a status, a body that is too long). It never rejects.
 */
function once(target, { transport, resolver, signal, maxBytes, accept, typeOk }) {
  return new Promise((resolve) => {
    let req;
    try {
      req = transport(
        target.url,
        { method: "GET", agent: false, signal, lookup: pinnedLookup(resolver), headers: { accept, "accept-encoding": "identity", "user-agent": "assistant-logo/1.0" } },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            return resolve({ location: String(res.headers.location) });
          }
          const type = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
          const encoding = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
          const declared = Number(res.headers["content-length"]);
          if (status !== 200 || !typeOk(type) || (encoding !== "identity" && encoding !== "") || (Number.isFinite(declared) && declared > maxBytes)) {
            res.destroy();
            return resolve(null);
          }
          const chunks = [];
          let size = 0;
          let over = false;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
              over = true;
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => resolve(over ? null : { type, bytes: Buffer.concat(chunks) }));
          res.on("close", () => resolve(over || !res.complete ? null : { type, bytes: Buffer.concat(chunks) }));
          res.on("error", () => resolve(null));
          return undefined;
        },
      );
    } catch {
      return resolve(null);
    }
    req.on("error", () => resolve(null));
    req.end();
    return undefined;
  });
}

/** `https.request`'s stand-in and the resolver are the two things a test replaces. */
export function createLogos({ resolveHost = (host, options) => dnsLookup(host, options), transport = https.request, catalog = async () => null, now = Date.now, timeoutMs = REQUEST_TIMEOUT_MS, totalMs = TOTAL_TIMEOUT_MS, maxEntries = MAX_ENTRIES } = {}) {
  /** A GET that follows at most `MAX_REDIRECTS` redirects, each judged again and kept on `allow`'s hosts. */
  async function get(url, { allow, signal, maxBytes, accept, typeOk }) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let target;
      try {
        target = parseTarget(current);
      } catch {
        return null;
      }
      if (target.url.protocol !== "https:" || !allow(target.host)) return null;
      const sig = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const answer = await once(target, { transport, resolver: resolveHost, signal: sig, maxBytes, accept, typeOk });
      if (answer === null || answer.location === undefined) return answer === null ? null : { ...answer, url: target.url };
      try {
        current = new URL(answer.location, target.url).href;
      } catch {
        return null;
      }
    }
    return null;
  }

  async function fetchImage(url, { allow, signal }) {
    const got = await get(url, { allow, signal, maxBytes: MAX_LOGO_BYTES, accept: "image/*", typeOk: (type) => DECLARED_TYPES.has(type) });
    return got === null || got.bytes === undefined ? null : checkImage(got.bytes);
  }

  /** An icon address that is a `data:` one (decoded here, no request) or an https one on one of `allow`'s hosts (fetched). */
  async function iconAt(href, ctx) {
    if (href.startsWith("data:")) {
      const bytes = decodeDataUri(href);
      return bytes === null ? null : checkImage(bytes);
    }
    return fetchImage(href, ctx);
  }

  // ---- the cache: by key, a hit for a day (a connector's an hour), a miss for an hour (five minutes), at most `maxEntries` ----

  const entries = new Map();
  const running = new Map();
  function remembered(kind, key, produce) {
    const hit = entries.get(key);
    if (hit !== undefined && now() - hit.at < (hit.value === null ? MISS_MS[kind] : HIT_MS[kind])) {
      entries.delete(key);
      entries.set(key, hit);
      return Promise.resolve(hit.value);
    }
    if (running.has(key)) return running.get(key);
    const work = produce(AbortSignal.timeout(totalMs))
      .catch(() => null)
      .then((value) => {
        entries.delete(key);
        entries.set(key, { at: now(), value });
        while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
        return value;
      })
      .finally(() => running.delete(key));
    running.set(key, work);
    return work;
  }

  /**
   * The logo of a site, by its host: `hint` is the address of the icon the profile's own open page names (read from the browser's tab list), used only when
   * it is on the same site; then the icons the front page declares; then `/favicon.ico`. `{ type, bytes }` or null.
   */
  function site(host, { hint } = {}) {
    const name = typeof host === "string" ? host.toLowerCase() : "";
    if (!validSiteHost(name)) return Promise.resolve(null);
    return remembered("site", `site:${name}`, async (signal) => {
      const ctx = { allow: (h) => sameSite(h, name), signal };
      const tried = new Set();
      const attempt = async (href) => {
        if (tried.has(href) || tried.size >= 2 * MAX_CANDIDATES + 2) return null;
        tried.add(href);
        return iconAt(href, ctx);
      };
      if (typeof hint === "string" && hint !== "") {
        const found = await attempt(hint);
        if (found !== null) return found;
      }
      const page = await get(`https://${name}/`, { ...ctx, maxBytes: MAX_PAGE_BYTES, accept: "text/html", typeOk: (type) => type === "text/html" || type === "application/xhtml+xml" });
      if (page?.bytes !== undefined) {
        for (const icon of pageIcons(page.bytes.toString("utf8"), page.url).slice(0, MAX_CANDIDATES)) {
          const found = await attempt(icon.href);
          if (found !== null) return found;
        }
      }
      return attempt(`https://${name}/favicon.ico`);
    });
  }

  /**
   * The logo of a connector at `url` (its MCP address): `catalog(input)` first (the product's own, none yet), then the icon the server declares
   * (`probe()` resolves the `serverInfo.icons` it answered its handshake with, or nothing), then the favicon of the address's own host.
   * `key` names the connector for the cache; an address that changes is a different key.
   */
  function connector({ key, url, probe = async () => null, ...input }) {
    let host;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") return Promise.resolve(null);
      host = parsed.hostname.toLowerCase();
    } catch {
      return Promise.resolve(null);
    }
    return remembered("connector", `connector:${key ?? url}`, async (signal) => {
      const own = await catalog({ key, url, ...input });
      if (own) return own;
      const declared = await probe().catch(() => null);
      for (const icon of pickIcons(declared?.icons)) {
        const found = await iconAt(icon.src, { allow: (h) => sameSite(h, host), signal });
        if (found !== null) return found;
      }
      // The host, then the registrable domain it belongs to and its `www.` (`mcp.linear.app` has no icon, `linear.app` does).
      const root = registrableDomain(host);
      for (const candidate of new Set([host, root, root === null ? null : `www.${root}`])) {
        if (candidate === null) continue;
        const found = await site(candidate);
        if (found !== null) return found;
      }
      return null;
    });
  }

  return { site, connector, fetchImage: (url, host, signal = AbortSignal.timeout(totalMs)) => fetchImage(url, { allow: (h) => sameSite(h, host), signal }) };
}
