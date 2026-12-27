// What protects a holder's key at rest (`holder-keys.mjs`). A key wrapper takes the data key of a holder (a person or the installation, named `<tenant>/<holder>`)
// and gives back a blob that only it can turn into the key again.
//
// The interface, the same for a file at home and for a cloud key service when Vera is hosted:
//   name          what to call it in a message
//   synchronous   true when the methods answer at once; false when they answer with a promise, and the keys are then unlocked before they are used
//   plainCopies   true when a release from before these keys must still read what is sealed, so a copy of each key is kept in the installation's ring
//   current(holder)                        the id of the wrapping key new wraps of this holder use, or null when there is none yet
//   wrap(holder, key)                      { wrappedBy, wrapped }: the wrapping key used and the blob
//   unwrap(holder, { wrappedBy, wrapped })  the key; throws for another holder's blob, a changed one, a wrapping key that is gone, or a service that does not answer
//   rotate(holders)                        a new wrapping key for these holders; blobs of the earlier ones still unwrap
//   retire(holder, keep)                   removes the wrapping keys not in the Set `keep` (never the current one) and answers their ids
//   destroy(holder)                        { revoked }: true when a copy of a blob kept elsewhere (a backup) no longer unwraps
// Every maker passes `key-wrapper.test.mjs`.
//
// The file maker, below, is the installation's: `<ring>/wrapping/<id>.key` (32 random bytes, 0600), `<ring>/wrapping/current` naming the one new wraps use. It is one for
// the installation, inside the ring, so a backup carries it with the wrapped keys and a restore on a new machine reads them; that also means destroying a holder's key
// does not reach a backup made before (`destroy` answers `revoked: false`).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { KEY_BYTES, KEY_ID, keyId, open, readKeyFile, seal, vaultRingDir, withLock, writeFileAtomic } from "./envelope.mjs";

const aadOf = (holder) => `vera-holder-key/${holder}`;

/** @param {{ env?: NodeJS.ProcessEnv }} [options] */
export function createFileWrapper({ env = process.env } = {}) {
  const dir = join(vaultRingDir(env), "wrapping");
  const pointer = join(dir, "current");
  const fileOf = (id) => join(dir, `${id}.key`);
  const current = () => {
    if (!existsSync(pointer)) return null;
    const id = readFileSync(pointer, "utf8").trim();
    if (!KEY_ID.test(id)) throw new Error(`vault: ${pointer} does not name a wrapping key`);
    return id;
  };
  const keyOf = (id) => {
    if (!KEY_ID.test(id) || !existsSync(fileOf(id))) throw new Error(`vault: the wrapping key ${id} is not at ${dir}, so the keys cannot be read (restore vault-keys/ from your backup)`);
    return readKeyFile(fileOf(id));
  };
  /** A new wrapping key, written whole and then named as the current one. */
  const make = () => {
    const key = randomBytes(KEY_BYTES);
    writeFileAtomic(fileOf(keyId(key)), `${key.toString("base64")}\n`);
    writeFileAtomic(pointer, `${keyId(key)}\n`);
    return key;
  };
  const locked = (fn) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return withLock(pointer, fn);
  };

  return {
    name: "the wrapping key file",
    synchronous: true,
    plainCopies: true,
    current,
    wrap(holder, key) {
      const wrapping = current() === null ? locked(() => (current() === null ? make() : keyOf(current()))) : keyOf(current());
      return { wrappedBy: keyId(wrapping), wrapped: seal(key.toString("base64"), { key: wrapping, aad: aadOf(holder) }) };
    },
    unwrap(holder, { wrappedBy, wrapped }) {
      return Buffer.from(open(wrapped, { key: keyOf(wrappedBy), aad: aadOf(holder) }), "base64");
    },
    rotate() {
      locked(make);
    },
    retire(_holder, keep) {
      if (!existsSync(dir)) return [];
      return locked(() => {
        const active = current();
        const removed = readdirSync(dir).map((name) => name.replace(/\.key$/, "")).filter((id) => KEY_ID.test(id) && id !== active && !keep.has(id));
        for (const id of removed) rmSync(fileOf(id), { force: true });
        return removed;
      });
    },
    destroy: () => ({ revoked: false }),
  };
}
