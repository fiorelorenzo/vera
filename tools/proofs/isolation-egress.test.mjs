// LOR-769: what the isolated install proof refuses and how it reads a refusal. A refusal that is missed here is an install that reached
// the machine under it and was still called green, so each case is a way that could happen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NFLOG_INPUT, REFUSED_RANGES, describeRefusal, egressRules, firewallRules, hostAddresses, inRange, parseRefusal, refusedConnections } from "./isolation-egress.mjs";

test("the ranges the ticket names are refused, a public address and the dind's own bridges' neighbours are not", () => {
  const refused = (ip) => REFUSED_RANGES.some((range) => inRange(ip, range));
  for (const ip of ["100.64.0.1", "100.127.255.254", "10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.1.10", "169.254.169.254"]) assert.ok(refused(ip), ip);
  for (const ip of ["1.1.1.1", "140.82.112.3", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.0.1"]) assert.ok(!refused(ip), ip);
});

test("an address of the machine that is public gets a rule of its own, a private one does not need one", () => {
  const rules = egressRules({ hostIps: ["192.168.1.20", "203.0.113.9", "bad"], gateway: "198.51.100.1" });
  const destinations = rules.filter((r) => r[0] === "-A" && r[1] === "ISO_OUT").map((r) => r[3]);
  assert.deepEqual(destinations, [...REFUSED_RANGES, "203.0.113.9/32", "198.51.100.1/32"]);
  assert.ok(!destinations.includes("192.168.1.20/32"));
});

test("both hooks are covered, each in front of the engine's own rules, and a refusal is logged before it is rejected", () => {
  const rules = egressRules({});
  assert.deepEqual(rules.filter((r) => r[0] === "-I"), [["-I", "OUTPUT", "1", "-o", "eth0", "-j", "ISO_OUT"], ["-I", "FORWARD", "1", "-o", "eth0", "-j", "ISO_FWD"]]);
  for (const chain of ["ISO_OUT_REFUSE", "ISO_FWD_REFUSE"]) {
    const actions = rules.filter((r) => r[0] === "-A" && r[1] === chain).map((r) => r[r.indexOf("-j") + 1]);
    assert.deepEqual(actions, ["NFLOG", "REJECT", "REJECT"]);
  }
});

test("the machine's own addresses come from its interfaces, loopback and IPv6 left out", () => {
  const found = hostAddresses({
    lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    eth0: [{ family: "IPv4", address: "10.1.2.3", internal: false }, { family: "IPv6", address: "fe80::1", internal: false }],
    tailscale0: [{ family: "IPv4", address: "100.101.102.103", internal: false }],
  });
  assert.deepEqual(found, ["10.1.2.3", "100.101.102.103"]);
});

test("a tcpdump line is read as a connection, with and without a port, and a banner is not one", () => {
  assert.deepEqual(parseRefusal("07:37:25.805005 IP 192.168.241.2.58394 > 10.1.2.3.80: tcp 0"), { src: "192.168.241.2", srcPort: 58394, dst: "10.1.2.3", dstPort: 80, proto: "tcp" });
  assert.deepEqual(parseRefusal("07:37:25.805005 IP 172.30.5.4 > 100.64.1.1: ICMP echo request, id 1, seq 1, length 64"), { src: "172.30.5.4", srcPort: null, dst: "100.64.1.1", dstPort: null, proto: "ICMP" });
  assert.equal(parseRefusal("listening on nflog:7, link-type NFLOG (Linux netfilter log messages), snapshot length 262144 bytes"), null);
  assert.equal(parseRefusal("tcpdump: verbose output suppressed, use -v[v]... for full protocol decode"), null);
});

test("retries of one connection are one refusal, and the hook says who asked", () => {
  const line = (group, src, dst) => `group:${group} 07:37:25.805005 IP ${src} > ${dst}: tcp 0`;
  const found = refusedConnections([
    line(7, "192.168.241.2.5001", "192.168.241.1.80"),
    line(7, "192.168.241.2.5002", "192.168.241.1.80"),
    line(8, "172.30.5.4.6000", "100.64.0.9.443"),
    "listening on nflog:7",
  ]);
  assert.equal(found.length, 2);
  assert.equal(found[0].packets, 2);
  assert.match(describeRefusal(found[0]), /192\.168\.241\.1:80 \(tcp, 2 packets, from the host network of the dind\)/);
  assert.match(describeRefusal(found[1]), /from a container on a bridge/);
  assert.deepEqual(refusedConnections([]), []);
});

test("the host firewall is UFW's default: loopback and what the host asked for are answered, the ports the proof opens are open, everything new is logged and then dropped (LOR-816)", () => {
  const rules = firewallRules({ allowTcp: [4410] });
  assert.deepEqual(rules[0], ["-A", "INPUT", "-i", "lo", "-j", "ACCEPT"]);
  assert.deepEqual(rules[1].slice(0, 4), ["-A", "INPUT", "-m", "conntrack"]);
  assert.ok(rules[1].includes("ESTABLISHED,RELATED"));
  assert.deepEqual(rules[2], ["-A", "INPUT", "-p", "tcp", "--dport", "4410", "-j", "ACCEPT"]);
  assert.deepEqual(rules.at(-1), ["-P", "INPUT", "DROP"], "the policy is the last thing set, so nothing is dropped while the rules are being made");
  const log = rules.at(-2);
  assert.ok(log.includes("NFLOG") && log[log.indexOf("--nflog-group") + 1] === String(NFLOG_INPUT), "a connection is logged before it is lost");
  assert.equal(rules.filter((r) => r.includes("ACCEPT")).length, 3, "nothing else is open");
  assert.deepEqual(firewallRules().filter((r) => r.includes("--dport")), []);
});

test("a connection the host firewall dropped is read as a refusal of a container, with who asked and for what", () => {
  const found = refusedConnections([`group:${NFLOG_INPUT} 07:37:25.805005 IP 172.30.5.3.51000 > 172.30.5.1.8335: tcp 0`]);
  assert.equal(found.length, 1);
  assert.match(describeRefusal(found[0]), /172\.30\.5\.3 -> 172\.30\.5\.1:8335 \(tcp, 1 packet, from the host firewall \(a connection to the host's own address\)\)/);
});
