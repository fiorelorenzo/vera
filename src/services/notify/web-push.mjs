#!/usr/bin/env node
// Web Push (RFC 8030 delivery, RFC 8291 encryption, RFC 8292 VAPID) with no dependencies.
//
// Why hand-rolled rather than the `web-push` package: this is one call from one caller
// (`librechat-say.mjs`), and Node has every primitive it needs (P-256 ECDH, HKDF, AES-128-GCM,
// ES256), so the whole protocol is the 120 lines below and no dependency is added for it.
//
// The only real complexity is RFC 8291's key derivation, where three details are easy to get
// wrong and each one produces an opaque 400 from the push service:
//   - the `auth_secret` salt and the `WebPush: info` context, which pins the two public keys
//     in a fixed order (client first, then ours);
//   - the content-encoding header block, which carries the salt and OUR public key, and must
//     be prepended to the ciphertext rather than sent as metadata;
//   - the plaintext's trailing 0x02 delimiter, which marks the last record.
//
// Keys live in `librechat-vapid.json` in Vera's config home (0600): a P-256 pair whose public half
// the browser needs at subscribe time, and which is never printed by anything here.
import fs from "node:fs";
import path from "node:path";
import { configHome } from "../../tenant/install.mjs";
import crypto from "node:crypto";

const KEY_FILE = process.env.LIBRECHAT_VAPID_FILE
  ?? path.join(configHome(), "librechat-vapid.json");

let cached = null;
export function vapidKeys() {
  if (cached) return cached;
  const raw = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
  cached = {
    publicKey: raw.publicKey,
    subject: raw.subject,
    privateKey: crypto.createPrivateKey({ key: raw.privateKeyJwk, format: "jwk" }),
  };
  return cached;
}

const b64 = (buf) => Buffer.from(buf).toString("base64url");

/** ES256 JWT for the push service's own origin, valid for an hour (12h is the spec's ceiling). */
function vapidHeader(endpoint) {
  const { privateKey, subject } = vapidKeys();
  const { origin } = new URL(endpoint);
  const header = b64(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64(JSON.stringify({
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: subject,
  }));
  /** Node signs ECDSA as DER by default; JWS wants the raw r||s pair. */
  const signature = crypto.sign("sha256", Buffer.from(`${header}.${body}`), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${body}.${b64(signature)}`;
}

/** RFC 8291 §3.4: the two public keys, client's first, in a length-prefixed context. */
function keyInfo(clientPublicKey, ourPublicKey) {
  return Buffer.concat([
    Buffer.from("WebPush: info\0"),
    clientPublicKey,
    ourPublicKey,
  ]);
}

function encrypt(payload, { p256dh, auth }) {
  const clientPublicKey = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");

  const ours = crypto.createECDH("prime256v1");
  ours.generateKeys();
  const ourPublicKey = ours.getPublicKey();
  const shared = ours.computeSecret(clientPublicKey);

  /** First HKDF: the shared secret keyed by the subscription's auth secret. */
  const prk = crypto.hkdfSync("sha256", shared, authSecret, keyInfo(clientPublicKey, ourPublicKey), 32);

  const salt = crypto.randomBytes(16);
  const key = crypto.hkdfSync("sha256", prk, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = crypto.hkdfSync("sha256", prk, salt, Buffer.from("Content-Encoding: nonce\0"), 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", Buffer.from(key), Buffer.from(nonce));
  /** 0x02 ends the last (and only) record. A 0x01 here reads as "more records follow". */
  const plaintext = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0x02])]);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096, 0);
  const header = Buffer.concat([
    salt,
    recordSize,
    Buffer.from([ourPublicKey.length]),
    ourPublicKey,
  ]);
  return Buffer.concat([header, body]);
}

/**
 * Sends one notification. Resolves with the push service's status: **410 and 404 are the
 * useful ones**, since they mean the subscription is dead and the caller must delete it, which
 * is the difference between a channel that degrades and one that silently stops.
 */
/** A push service that does not answer holds nobody up; under the head's own wait on a route that awaits the send. */
const SEND_TIMEOUT_MS = 10_000;

export async function sendPush(subscription, payload, { ttl = 600, urgency = "normal", timeoutMs = SEND_TIMEOUT_MS } = {}) {
  const body = encrypt(typeof payload === "string" ? payload : JSON.stringify(payload), subscription.keys);
  const response = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${vapidHeader(subscription.endpoint)}, k=${vapidKeys().publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ttl),
      Urgency: urgency,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    status: response.status,
    ok: response.ok,
    gone: response.status === 404 || response.status === 410,
    detail: response.ok ? "" : (await response.text()).slice(0, 200),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  /** `web-push.mjs --public-key` is how the deployment's env gets the value the browser needs. */
  if (process.argv[2] === "--public-key") {
    process.stdout.write(`${vapidKeys().publicKey}\n`);
  } else {
    process.stderr.write("usage: web-push.mjs --public-key   (sending is a module call)\n");
    process.exit(2);
  }
}
