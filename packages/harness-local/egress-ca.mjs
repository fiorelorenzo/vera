// LOR-1170: the certificate authority of one run's egress proxy, and the certificates it makes.
//
// To add a header to a request the proxy terminates the TLS of the hosts a lease names, so the run must trust a certificate the proxy makes for them. That trust is narrow on purpose:
//
//   - the authority is made by the proxy for ONE run, when the proxy starts, and its private key never leaves the proxy's memory: the run is handed the certificate (`GET /ca.pem` of the proxy) and nothing else;
//   - the certificate carries a NAME CONSTRAINT (RFC 5280, 4.2.1.10) permitting exactly the hosts the run's injected keys name, marked critical, so a client that trusts it refuses any certificate this
//     authority signs for another name: a leaked certificate, or a run that trusts it for the whole of its own process, can forge no other site;
//   - it is a CA with path length 0, valid for a day (a run lives hours at most), and a leaf is valid for a day too.
//
// Node has no way to make an X.509 certificate, so this writes the few DER structures it needs. Nothing else in the product does, and it is proved against the TLS stack that will use it: the tests connect
// to a server that presents one of these leaves with a client that trusts only the authority (a name outside the constraint is refused by OpenSSL, not by this file).
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isIP } from "node:net";
import { createSecureContext } from "node:tls";

// ---- DER ---------------------------------------------------------------------------------------------------------------------------

const length = (n) => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
const oid = (dotted) => {
  const arcs = dotted.split(".").map(Number);
  const out = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const group = [arc & 0x7f];
    for (let rest = arc >> 7; rest > 0; rest >>= 7) group.unshift((rest & 0x7f) | 0x80);
    out.push(...group);
  }
  return tlv(0x06, Buffer.from(out));
};
const integer = (bytes) => {
  let b = Buffer.from(bytes);
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const boolTrue = tlv(0x01, Buffer.from([0xff]));
const utf8 = (text) => tlv(0x0c, Buffer.from(text, "utf8"));
const ia5 = (tag, text) => tlv(tag, Buffer.from(text, "ascii"));
const octets = (buf) => tlv(0x04, buf);
const bitString = (buf, unused = 0) => tlv(0x03, Buffer.from([unused]), buf);
const utcTime = (ms) => {
  const d = new Date(ms);
  const two = (n) => String(n).padStart(2, "0");
  return tlv(0x17, Buffer.from(`${two(d.getUTCFullYear() % 100)}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`, "ascii"));
};

const OID = {
  ecdsaSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  nameConstraints: "2.5.29.30",
  subjectAltName: "2.5.29.17",
  extKeyUsage: "2.5.29.37",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

const name = (commonName) => seq(set(seq(oid(OID.commonName), utf8(commonName))));
const extension = (id, value, critical) => seq(oid(id), ...(critical ? [boolTrue] : []), octets(value));
const algorithm = seq(oid(OID.ecdsaSha256));

function certificate({ serial, issuer, subject, publicKey, notBefore, notAfter, extensions, signer }) {
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name(issuer),
    seq(utcTime(notBefore), utcTime(notAfter)),
    name(subject),
    publicKey.export({ type: "spki", format: "der" }),
    tlv(0xa3, seq(...extensions)),
  );
  const signature = sign("sha256", tbs, { key: signer, dsaEncoding: "der" });
  return seq(tbs, algorithm, bitString(signature));
}

const pem = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").trimEnd()}\n-----END CERTIFICATE-----\n`;
const keyPair = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const serialNumber = () => {
  const bytes = randomBytes(16);
  bytes[0] &= 0x7f;
  bytes[0] |= 0x01;
  return bytes;
};
const DAY = 24 * 60 * 60 * 1000;

/** A DNS name as a certificate carries it: the lower-case letters, digits, dots and hyphens of a host name, nothing else. */
const DNS_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * An authority permitted for `hosts` that signs a certificate for any name it is asked (`issue`): the constraint is in ITS CERTIFICATE, which is what a client enforces, not in this object. Only
 * `createRunCa` is used by the proxy, which asks for the hosts it permits; this is separate so that a test can have the authority sign a name it does not permit and see the TLS stack refuse it.
 * @param {string[]} hosts host names, lower case, no port
 * @param {{ now?: () => number, commonName?: string }} [options]
 */
export function createAuthority(hosts, { now = Date.now, commonName = `Vera run egress CA ${randomBytes(4).toString("hex")}` } = {}) {
  const permitted = [...new Set(hosts.map((h) => String(h).toLowerCase()))];
  for (const host of permitted) if (!DNS_NAME.test(host) || isIP(host) !== 0) throw new Error(`egress CA: "${host}" is not a host name a certificate can be made for`);
  const ca = keyPair();
  const at = now();
  const caDer = certificate({
    serial: serialNumber(),
    issuer: commonName,
    subject: commonName,
    publicKey: ca.publicKey,
    notBefore: at - 60 * 60 * 1000,
    notAfter: at + DAY,
    signer: ca.privateKey,
    extensions: [
      extension(OID.basicConstraints, seq(boolTrue, integer(Buffer.from([0]))), true),
      extension(OID.keyUsage, bitString(Buffer.from([0x06]), 1), true),
      // permittedSubtrees [0]: one GeneralSubtree per host, its base the dNSName [2]. A dNSName constraint covers the name and the names under it.
      extension(OID.nameConstraints, seq(tlv(0xa0, ...permitted.map((host) => seq(ia5(0x82, host))))), true),
    ],
  });
  return {
    certPem: pem(caDer),
    hosts: permitted,
    issue(host) {
      const wanted = String(host).toLowerCase();
      const pair = keyPair();
      const t = now();
      const der = certificate({
        serial: serialNumber(),
        issuer: commonName,
        subject: wanted,
        publicKey: pair.publicKey,
        notBefore: t - 60 * 60 * 1000,
        notAfter: t + DAY,
        signer: ca.privateKey,
        extensions: [
          extension(OID.basicConstraints, seq(), true),
          extension(OID.keyUsage, bitString(Buffer.from([0x80]), 7), true),
          extension(OID.extKeyUsage, seq(oid(OID.serverAuth)), false),
          extension(OID.subjectAltName, seq(ia5(0x82, wanted)), false),
        ],
      });
      return { key: pair.privateKey.export({ type: "pkcs8", format: "pem" }), cert: pem(der) };
    },
  };
}

/**
 * The run's authority, permitted for `hosts` only, and what a terminated connection answers with: `certPem` is what the run is handed, `context(host)` a secure context for one of the hosts (made
 * once), and a name that is not one of them is refused here as well as by every client that trusts the certificate.
 * @param {string[]} hosts host names, lower case, no port; may be empty (then there is nothing to terminate and nothing to hand out)
 * @param {{ now?: () => number, commonName?: string }} [options]
 * @returns {{ certPem: string, hosts: string[], context: (host: string) => import("node:tls").SecureContext }}
 */
export function createRunCa(hosts, options) {
  const authority = createAuthority(hosts, options);
  const contexts = new Map();
  return {
    certPem: authority.certPem,
    hosts: authority.hosts,
    context(host) {
      const wanted = String(host).toLowerCase();
      if (!authority.hosts.includes(wanted)) throw new Error(`egress CA: ${wanted} is not a host of this run's injected keys`);
      let context = contexts.get(wanted);
      if (!context) {
        const made = authority.issue(wanted);
        context = createSecureContext({ key: made.key, cert: made.cert });
        contexts.set(wanted, context);
      }
      return context;
    },
  };
}
