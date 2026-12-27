// The keys of an installation's signed identities (`identity.mjs`), made by `veractl render` under the config home (`<config home>/identity/`), 0600 in a
// directory 0700, beside the credentials and not in the state directory: the worker permission policy treats the config home as a credential store.
//
//   <tenant>.<signer>.pem          one Ed25519 private key for each signer (`SIGNERS`); each is mounted into its one signer and nothing else
//   <tenant>.keyring/keyring.json  the public keys, and until when the old shared secret is still accepted; what every service checks with
//   <tenant>.key                   the shared secret of before: it signed identities until this release. It still derives the opaque id of an erased
//                                  account and the prefix of a plan account, so it stays, and only the services that need one of those are given it
//
// A different key from the browser gate's on purpose: that one proves "this comes from the head", these prove "the head says this person is signed in".
import { chmodSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { configHome } from "../tenant/install.mjs";
import { SIGNERS, keyIdOf } from "./identity.mjs";
import { directoryInPlaceOf } from "./key-directory.mjs";
import { writeFileAtomic } from "./envelope.mjs";

export const IDENTITY_KEY_ENV = "VERA_IDENTITY_KEY";
/** Overrides the shared secret a host service reads (a test, a second install on one box). */
export const IDENTITY_KEY_FILE_ENV = "VERA_IDENTITY_KEY_FILE";
/** Overrides the keyring a host service reads. */
export const KEYRING_FILE_ENV = "VERA_IDENTITY_KEYRING_FILE";
/** Overrides the private key a signer reads (in the installation, the one file mounted into it). */
export const SIGNING_KEY_FILE_ENV = "VERA_IDENTITY_SIGNING_KEY_FILE";
/** The longest the shared secret is accepted after the update that introduced these keys, when no newer release is rendered first. */
export const SHARED_ACCEPT_SEC = 30 * 24 * 3600;
const MIN_KEY_LENGTH = 32;

/** `<config home>/identity/<tenant id>.key`. */
export const identityKeyFile = (tenantId, home = configHome()) => join(home, "identity", `${tenantId}.key`);
export const signingKeyFile = (tenantId, signer, home = configHome()) => join(home, "identity", `${tenantId}.${signer}.pem`);
export const keyringFile = (tenantId, home = configHome()) => join(home, "identity", `${tenantId}.keyring`, "keyring.json");

const readText = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const refuseDirectory = (file) => {
  const words = directoryInPlaceOf(file);
  if (words) throw new Error(words);
};

/** The shared secret, or null when the file is absent or shorter than 32 characters. */
export function readIdentityKey(file) {
  const key = readText(file)?.trim();
  return key && key.length >= MIN_KEY_LENGTH ? key : null;
}

/**
 * `text` put at `file` unless something is there, written whole to a private temp name and linked into place, so a racing render either wins the link or reads the
 * winner's complete file, never an empty one.
 */
function writeOnce(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone.
    }
  }
}

/** The shared secret of `tenantId`, created when absent (and the mode asserted). Never rotates and never overwrites a non-empty file. */
export function ensureIdentityKey(tenantId, { file = identityKeyFile(tenantId) } = {}) {
  refuseDirectory(file);
  if (!readIdentityKey(file)) writeOnce(file, `${randomBytes(32).toString("hex")}\n`);
  const key = readIdentityKey(file);
  // A file is there and is not a key (hand-made, truncated): refuse to destroy it.
  if (!key) throw new Error(`${file} exists but holds no identity key (at least ${MIN_KEY_LENGTH} characters); fix or remove it by hand`);
  chmodSync(file, 0o600);
  return key;
}

/** Read per request, parsed once for each content: a key is read again only when its file changed. */
function parsedOnce(parse) {
  const held = new Map();
  return (file) => {
    const text = readText(file);
    if (text === null) return null;
    let entry = held.get(file);
    if (entry?.text !== text) {
      let value = null;
      try {
        value = parse(text);
      } catch {
        value = null;
      }
      entry = { text, value };
      held.set(file, entry);
    }
    return entry.value;
  };
}

/** `{ kid, key }` of a private key file, or null when it is absent or is not one. */
export const readSigningKey = parsedOnce((text) => {
  const key = createPrivateKey(text);
  return key.asymmetricKeyType === "ed25519" ? { kid: keyIdOf(createPublicKey(key)), key } : null;
});

/** `{ keys: Map<kid, { signer, publicKey }>, shared: { release, until } | null }` of a keyring file, or null. */
export const readKeyring = parsedOnce((text) => {
  const ring = JSON.parse(text);
  const keys = new Map(ring.keys.map(({ kid, signer, publicKey }) => [kid, { signer, publicKey: createPublicKey({ key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" }) }]));
  return { keys, shared: ring.shared ?? null };
});

/**
 * Every signer's key pair of `tenantId`, made when absent and never replaced, and the keyring of their public halves.
 *
 * `upgraded`: this render is the first of these keys over an installation that signed with the shared secret, which is then accepted until another release is
 * rendered (`release`, any string that names the running one; null where nothing does) or for `SHARED_ACCEPT_SEC`, whichever comes first. Accepting it ends;
 * the entry never goes: while it is there the head also sends the value of before, which the services of before need whenever a rollback reaches them, and a
 * newer release that was rendered and then failed its own update still leaves them one rollback away.
 *
 * @param {string} tenantId
 * @param {{ upgraded?: boolean, release?: string | null, now?: number, home?: string }} [opts]
 */
export function ensureIdentityKeys(tenantId, { upgraded = false, release = null, now = Date.now(), home = configHome() } = {}) {
  const keys = Object.keys(SIGNERS).map((signer) => {
    const file = signingKeyFile(tenantId, signer, home);
    refuseDirectory(file);
    if (!readSigningKey(file)) writeOnce(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
    const held = readSigningKey(file);
    if (!held) throw new Error(`${file} exists but holds no Ed25519 private key; fix or remove it by hand`);
    chmodSync(file, 0o600);
    return { kid: held.kid, signer, publicKey: createPublicKey(held.key).export({ type: "spki", format: "der" }).toString("base64") };
  });
  const file = keyringFile(tenantId, home);
  const previous = readText(file);
  let shared = null;
  if (upgraded) shared = { release, until: Math.floor(now / 1000) + SHARED_ACCEPT_SEC };
  else {
    const held = readKeyring(file)?.shared;
    const newer = release !== null && typeof held?.release === "string" && held.release !== release;
    if (held) shared = newer ? { release: held.release, until: 0 } : held;
  }
  const text = `${JSON.stringify({ keys, ...(shared ? { shared } : {}) }, null, 2)}\n`;
  if (text !== previous) writeFileAtomic(file, text);
}
