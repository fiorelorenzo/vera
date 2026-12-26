// The keys of notes for people with no sender of their own: one Ed25519 key for each service that posts notes, made by `veractl render` under the config home
// (`<config home>/identity/<tenant id>.<service>.pem`, 0600) and given to that service alone. The head is given the public halves. A token names the person, the
// tenant and the service, lives two minutes and opens one door: a note into that person's own chat.
//
//   v2.<base64url JSON { kid, tid, uid, aud: "notice", svc, iat, exp }>.<base64url Ed25519(private key, "v2." + the claims part)>
//
// The shape, the file names and the variable are those of the signed identities' per-service keys (LOR-1930), so these can join them as two more signers.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { configHome } from "../tenant/install.mjs";
import { directoryInPlaceOf } from "./key-directory.mjs";

/** The services that post notes to the head's inbox. */
export const NOTE_SENDERS = Object.freeze(["watch", "routine-notify"]);
/** The private key this process signs with (in the installation, the one file mounted into the service), and which service it is. */
export const SIGNING_KEY_FILE_ENV = "VERA_IDENTITY_SIGNING_KEY_FILE";
export const NOTICE_SERVICE_ENV = "VERA_NOTICE_SERVICE";
/** What the head reads: `<tenant id>,<service>=<base64 SPKI public key>,...`. Public halves only. */
export const NOTICE_KEYS_ENV = "VERA_NOTICE_KEYS";
export const NOTICE_TTL_SEC = 120;

export const noticeKeyFile = (tenantId, service, home = configHome()) => join(home, "identity", `${tenantId}.${service}.pem`);

/** `text` linked into place, so a racing render never leaves half a key and nothing is ever replaced. */
function writeOnce(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  } finally {
    unlinkSync(tmp);
  }
}

/** Every sender's key, made when absent, and the value of `VERA_NOTICE_KEYS` for the head. */
export function ensureNoticeKeys(tenantId, { home = configHome() } = {}) {
  const keys = NOTE_SENDERS.map((service) => {
    const file = noticeKeyFile(tenantId, service, home);
    const words = directoryInPlaceOf(file);
    if (words) throw new Error(words);
    if (!existsSync(file)) writeOnce(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    chmodSync(file, 0o600);
    return `${service}=${createPublicKey(readFileSync(file)).export({ type: "spki", format: "der" }).toString("base64")}`;
  });
  return [tenantId, ...keys].join(",");
}

/** The token with which the service this process is speaks to the person `userId`, or null when the process is given no key. */
export function noticeToken(userId, tenantId, { env = process.env, now = Date.now() } = {}) {
  const service = env[NOTICE_SERVICE_ENV];
  if (!NOTE_SENDERS.includes(service)) return null;
  let key;
  try {
    key = createPrivateKey(readFileSync(env[SIGNING_KEY_FILE_ENV] || noticeKeyFile(tenantId, service)));
  } catch {
    return null;
  }
  const kid = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
  const iat = Math.floor(now / 1000);
  const body = `v2.${Buffer.from(JSON.stringify({ kid, tid: tenantId, uid: userId, aud: "notice", svc: service, iat, exp: iat + NOTICE_TTL_SEC })).toString("base64url")}`;
  return `${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`;
}
