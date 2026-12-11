// Address policy for the page reader (LOR-523): which URLs and which resolved addresses
// `web_fetch` may connect to. Public internet only; everything else fails closed.
//
// Two layers, because a name is not an address:
//   1. `parseTarget(raw)` judges the URL itself: scheme, userinfo, localhost names, and IP
//      literals. The WHATWG URL parser canonicalizes decimal (2130706433), octal (0177.0.0.1),
//      hex (0x7f.1) and short (127.1) IPv4 spellings to dotted decimal before we look, so those
//      forms reach `isPublicAddress` as the plain address they really are.
//   2. `resolvePublic(host, resolver)` resolves a name and refuses it unless EVERY answer is a
//      public address (one private record among public ones is how split answers are served).
//
// `isPublicAddress` is an allowlist for IPv6 (global unicast 2000::/3 minus the transition and
// documentation blocks) and a denylist of special-use ranges for IPv4. The IPv6 allowlist is
// what keeps the tailnet ULA (fd7a:115c:a1e0::/48), link-local (fe80::/10), loopback, NAT64
// (64:ff9b::/96) and every future non-global block out without enumerating them.

import { isIP } from "node:net";

const V4_BLOCKED = [
  ["0.0.0.0", 8], // "this network"; 0.0.0.0 connects to the local host on Linux
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT, which is what tailnet 100.x addresses live in
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata (169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255
].map(([base, bits]) => ({ base: v4ToInt(base), mask: bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0 }));

function v4ToInt(addr) {
  return addr.split(".").reduce((acc, octet) => ((acc << 8) | Number(octet)) >>> 0, 0);
}

function isPublicV4(addr) {
  const n = v4ToInt(addr);
  return !V4_BLOCKED.some(({ base, mask }) => ((n & mask) >>> 0) === base);
}

// Expands any valid IPv6 text (compressed, with an embedded dotted quad) into 8 16-bit groups.
function v6Groups(addr) {
  let text = addr.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4ToInt(dotted[2]);
    text = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail, extra] = text.split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0 || (tail === undefined && left.length !== 8)) return null;
  const groups = [...left, ...Array(fill).fill("0"), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

function isPublicV6(addr) {
  const g = v6Groups(addr);
  if (!g) return false;
  // IPv4-mapped (::ffff:a.b.c.d) is the IPv4 address in disguise: judge it as IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return isPublicV4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
  }
  if ((g[0] & 0xe000) !== 0x2000) return false; // not global unicast (2000::/3)
  if (g[0] === 0x2002) return false; // 6to4 embeds an arbitrary IPv4
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return false; // Teredo, documentation
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return false; // documentation (3fff::/20)
  return true;
}

/** True only for an address a public web server could have. Anything unparseable is false. */
export function isPublicAddress(addr) {
  const family = isIP(addr);
  if (family === 4) return isPublicV4(addr);
  if (family === 6) return isPublicV6(addr);
  return false;
}

export class BlockedTargetError extends Error {
  constructor(message) {
    super(message);
    this.name = "BlockedTargetError";
  }
}

/**
 * Judges a URL string without touching the network. Returns `{ url, host, literal }`, where
 * `literal` is the IP address when the host is one (the caller must not resolve it) or null for
 * a DNS name. Throws BlockedTargetError for everything the policy refuses.
 */
export function parseTarget(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new BlockedTargetError("not a valid absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedTargetError(`scheme ${url.protocol.replace(":", "")} is not allowed, only http and https`);
  }
  // Credentials in a URL are never needed to read a public page, and they are the classic way
  // to make a human-looking host ("good.example@127.0.0.1") mean something else.
  if (url.username || url.password) throw new BlockedTargetError("URLs with credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) throw new BlockedTargetError("URL has no host");
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new BlockedTargetError("localhost is not allowed");
  }
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new BlockedTargetError(`address ${host} is not a public address`);
    return { url, host, literal: host };
  }
  return { url, host, literal: null };
}

/**
 * Resolves `host` and returns the answers as `[{ address, family }]`, refusing the name unless
 * every answer is public. `resolver` is `dns.promises.lookup`-shaped (called with `{ all: true }`).
 */
export async function resolvePublic(host, resolver) {
  let answers;
  try {
    answers = await resolver(host, { all: true, verbatim: true });
  } catch (e) {
    throw new BlockedTargetError(`could not resolve ${host}: ${e.code || e.message}`);
  }
  if (!Array.isArray(answers) || answers.length === 0) throw new BlockedTargetError(`${host} did not resolve`);
  for (const { address } of answers) {
    if (!isPublicAddress(address)) throw new BlockedTargetError(`${host} resolves to ${address}, which is not a public address`);
  }
  return answers;
}

/**
 * A `net.connect`-style `lookup` option that resolves once, validates, and hands the socket the
 * validated address. Because the socket connects to exactly what was validated, there is no
 * second lookup for a rebinding DNS server to answer differently.
 */
export function pinnedLookup(resolver) {
  return (hostname, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" ? {} : options || {};
    resolvePublic(hostname, resolver).then(
      (answers) => {
        if (opts.all) cb(null, answers);
        else cb(null, answers[0].address, answers[0].family);
      },
      (err) => cb(err),
    );
  };
}
