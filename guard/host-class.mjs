// Which hosts a file tool may be pointed at: only a public name or a public address, judged on the host the address PARSES to (`new URL` has already turned
// `http://2130706433/`, `http://0x7f.1/` and `http://[::ffff:7f00:1]/` into the loopback they are). A name that would resolve to a private address is the proxy's to refuse (the
// browser container's egress filter looks the name up itself); this is what can be said without a lookup.
//
// Self-contained: this directory is copied alone into the head's image.

const PRIVATE_V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// Names no public DNS answers for: a compose service, a container, a printer, the machine itself.
const INTERNAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain", ".docker", ".svc", ".intranet", ".corp", ".private"];

const v4Number = (parts) => ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;

function privateV4(parts) {
  if (parts.some((n) => n > 255)) return true;
  const address = v4Number(parts);
  return PRIVATE_V4.some(([base, bits]) => {
    const net = v4Number(base.split(".").map(Number));
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((address & mask) >>> 0) === ((net & mask) >>> 0);
  });
}

/** The eight 16-bit groups of an IPv6 literal (without brackets), or null when it is not one. */
function groupsOf(literal) {
  let text = literal.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const dotted = V4.exec(text.slice(text.lastIndexOf(":") + 1));
  if (dotted) {
    const parts = dotted.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return null;
    text = `${text.slice(0, text.lastIndexOf(":") + 1)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves.length === 2 ? (halves[1] === "" ? [] : halves[1].split(":")) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const all = [...head, ...(halves.length === 2 ? Array(fill).fill("0") : []), ...tail];
  const groups = all.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null;
}

function privateV6(groups) {
  const [a, b, c, d, e, f, g, h] = groups;
  const embedded = [g >> 8, g & 255, h >> 8, h & 255];
  if (groups.every((x) => x === 0) || (groups.slice(0, 7).every((x) => x === 0) && h === 1)) return true; // :: and ::1
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) return privateV4(embedded); // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible)
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return privateV4(embedded); // 64:ff9b::/96 (NAT64)
  if (a === 0x2002) return privateV4([b >> 8, b & 255, c >> 8, c & 255]); // 6to4
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0) return true; // fe80::/10 link-local, fec0::/10 site-local
  if ((a & 0xff00) === 0xff00) return true; // multicast
  return a === 0x2001 && b === 0x0db8; // documentation
}

/**
 * Why `hostname` (as `new URL(...).hostname` gives it) is not a host a file may be fetched from, or null when it is a public name or address.
 * @param {string} hostname
 * @returns {string | null}
 */
export function refusedHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "") return "the address has no host";
  const v4 = V4.exec(host);
  if (v4) return privateV4(v4.slice(1).map(Number)) ? "a private, loopback, link-local or reserved address" : null;
  if (host.includes(":")) {
    const groups = groupsOf(host);
    return groups === null || privateV6(groups) ? "a private, loopback, link-local or reserved address" : null;
  }
  if (!host.includes(".")) return "a name with no dot (a service of this machine or network)";
  if (host === "localhost" || INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return "a name of this machine or its network";
  return null;
}

const SECOND_LEVEL = new Set(["co", "com", "org", "net", "gov", "edu", "ac"]);

/**
 * The site a host or a cookie domain belongs to (its registrable domain): the last two labels, three under a `co.uk`-shaped
 * suffix; null for an address or a name with no dot. A shape rule, not the public suffix list: this directory has no dependencies.
 * @param {string} host
 * @returns {string | null}
 */
export function siteOfHost(host) {
  const h = String(host).trim().toLowerCase().replace(/^\./, "").replace(/\.$/, "").replace(/^www\./, "");
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
  const labels = h.split(".");
  const take = labels.length >= 3 && labels.at(-1).length === 2 && SECOND_LEVEL.has(labels.at(-2)) ? 3 : 2;
  return labels.slice(-take).join(".");
}
