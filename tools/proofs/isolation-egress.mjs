// LOR-769: the egress policy of the isolated install proof (`isolation-proof.mjs`) and the reading of what it refused.
//
// The proof runs the whole install inside a `docker:dind` container. That container has a network namespace of its own, and every
// container the install starts inside it either shares it (the compose project's services run on the "host" network of the dind) or
// is routed through it (the bridges). So one set of rules in the dind's own namespace sees every connection the install makes, and
// nothing outside the dind has to be configured: the box under it never learns the rules exist.
//
// The policy is "the public internet and nothing else": a packet that leaves the dind's own interface towards a private, shared,
// link-local or loopback range, or towards an address of the machine the dind runs on, is logged (NFLOG, read with tcpdump) and refused.
// Destinations inside the dind (its own bridges, 172.17.0.0/16 and the install's 172.30.x.x ones) never leave that interface, so the
// 172.16.0.0/12 rule only ever matches what is "outside the dind".

/** What the dind's uplink must never reach, whatever the addresses of the machine under it are. */
export const REFUSED_RANGES = [
  "100.64.0.0/10", // carrier-grade NAT: where a tailnet lives
  "10.0.0.0/8",
  "172.16.0.0/12", // outside the dind: its own bridges are never routed through the uplink
  "192.168.0.0/16",
  "169.254.0.0/16", // link-local, cloud metadata
  "127.0.0.0/8",
  "224.0.0.0/4",
];

/** The NFLOG group of what the dind's own processes sent, and of what its containers on a bridge sent (forwarded). */
export const NFLOG_OUTPUT = 7;
export const NFLOG_FORWARD = 8;
/** And of what a container sent to the dind's own addresses, the connection a host firewall's default drops (LOR-816). */
export const NFLOG_INPUT = 9;

const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const toInt = (ip) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);

/** Whether `ip` falls in `cidr` (both IPv4). */
export function inRange(ip, cidr) {
  const [base, bits = "32"] = cidr.split("/");
  if (!ipv4.test(ip) || !ipv4.test(base)) return false;
  const size = 2 ** (32 - Number(bits));
  return Math.floor(toInt(ip) / size) === Math.floor(toInt(base) / size);
}

/** The IPv4 addresses `interfaces` (`os.networkInterfaces()`) gives the machine, loopback excluded. */
export function hostAddresses(interfaces) {
  const found = new Set();
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) found.add(entry.address);
  }
  return [...found].sort();
}

/**
 * The `iptables` argument lists that install the policy, in order. `hostIps` are the machine's own addresses and `gateway` is the dind's
 * default route: a private address is refused by its range already, so only an address outside every range (a public IP the machine has)
 * needs a rule of its own.
 *
 * @param {{ hostIps?: string[], gateway?: string, uplink?: string }} [args]
 * @returns {string[][]}
 */
export function egressRules({ hostIps = [], gateway, uplink = "eth0" } = {}) {
  const own = [...new Set([...hostIps, ...(gateway ? [gateway] : [])])].filter((ip) => ipv4.test(ip) && !REFUSED_RANGES.some((range) => inRange(ip, range)));
  const targets = [...REFUSED_RANGES, ...own.map((ip) => `${ip}/32`)];
  const rules = [];
  // One chain per hook, so the log says whether the dind's own sockets (the services on its host network, the engine: OUTPUT) or a container on a bridge (FORWARD) asked.
  for (const [chain, group, hook] of [["ISO_OUT", NFLOG_OUTPUT, "OUTPUT"], ["ISO_FWD", NFLOG_FORWARD, "FORWARD"]]) {
    rules.push(["-N", chain]);
    rules.push(["-N", `${chain}_REFUSE`]);
    rules.push(["-A", `${chain}_REFUSE`, "-j", "NFLOG", "--nflog-group", String(group), "--nflog-prefix", "ISO-REFUSED"]);
    rules.push(["-A", `${chain}_REFUSE`, "-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"]);
    rules.push(["-A", `${chain}_REFUSE`, "-j", "REJECT"]);
    for (const target of targets) rules.push(["-A", chain, "-d", target, "-j", `${chain}_REFUSE`]);
    rules.push(["-I", hook, "1", "-o", uplink, "-j", chain]);
  }
  return rules;
}

/**
 * The host firewall of a server, as UFW's default makes it (LOR-816): the INPUT policy is DROP, with loopback and established connections accepted, so a container's connection to an
 * address of the host (a bridge's gateway included) is dropped and logged, while what the host asked for is answered. A service of the installation that listens on an address and
 * is reached by a container fails here exactly as it does on such a server. `allowTcp` are the ports the proof opens on purpose: the model double stands for an API outside the machine,
 * which a container would reach through the host's uplink and not through its INPUT chain. The policy is the last rule, after the log, so a connection is logged before it is lost.
 * @param {{ allowTcp?: number[] }} [args]
 * @returns {string[][]}
 */
export function firewallRules({ allowTcp = [] } = {}) {
  return [
    ["-A", "INPUT", "-i", "lo", "-j", "ACCEPT"],
    ["-A", "INPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"],
    ...allowTcp.map((port) => ["-A", "INPUT", "-p", "tcp", "--dport", String(port), "-j", "ACCEPT"]),
    ["-A", "INPUT", "-m", "conntrack", "--ctstate", "NEW", "-j", "NFLOG", "--nflog-group", String(NFLOG_INPUT), "--nflog-prefix", "ISO-INPUT-DROPPED"],
    ["-P", "INPUT", "DROP"],
  ];
}

/** The `tcpdump` command line that reads one NFLOG group: numeric, line-buffered, no name resolution. */
export const tcpdumpArgs = (group) => ["-i", `nflog:${group}`, "-nn", "-l", "-q"];

/**
 * One connection a refusal log line describes, or `null` for a line that is not one (tcpdump's banner, a truncation notice).
 * `-q` output looks like `07:37:25.805005 IP 192.168.241.2.58394 > 10.1.2.3.80: tcp 0`; a bare address (an ICMP echo) has no port.
 *
 * @param {string} line
 * @returns {{ src: string, srcPort: number | null, dst: string, dstPort: number | null, proto: string } | null}
 */
export function parseRefusal(line) {
  const m = /\bIP (\S+) > (\S+?):\s*(\S+)/.exec(line);
  if (!m) return null;
  const split = (side) => {
    const parts = side.split(".");
    if (parts.length === 5) return { ip: parts.slice(0, 4).join("."), port: Number(parts[4]) };
    if (parts.length === 4) return { ip: side, port: null };
    return null;
  };
  const src = split(m[1]);
  const dst = split(m[2]);
  if (!src || !dst || !ipv4.test(src.ip) || !ipv4.test(dst.ip)) return null;
  return { src: src.ip, srcPort: src.port, dst: dst.ip, dstPort: dst.port, proto: m[3].replace(/[,:]$/, "") };
}

/**
 * The refusals in a log: one entry per destination and port (a connection that is retried is one), with how many packets it was and
 * which hook saw it. `lines` carry the group they were read from as `group:<n> <tcpdump line>`.
 */
export function refusedConnections(lines) {
  const seen = new Map();
  for (const raw of lines) {
    const group = /^group:(\d+) /.exec(raw)?.[1];
    const parsed = parseRefusal(raw.replace(/^group:\d+ /, ""));
    if (!parsed) continue;
    const via = group === String(NFLOG_FORWARD) ? "a container on a bridge" : group === String(NFLOG_INPUT) ? "the host firewall (a connection to the host's own address)" : "the host network of the dind";
    const key = `${via}|${parsed.src}|${parsed.dst}|${parsed.dstPort ?? parsed.proto}`;
    const entry = seen.get(key) ?? { ...parsed, via, packets: 0 };
    entry.packets += 1;
    seen.set(key, entry);
  }
  return [...seen.values()];
}

/** `ip:port` of a refusal, for a sentence. */
export const describeRefusal = (r) => `${r.src} -> ${r.dst}${r.dstPort === null ? "" : `:${r.dstPort}`} (${r.proto}, ${r.packets} packet${r.packets === 1 ? "" : "s"}, from ${r.via})`;
