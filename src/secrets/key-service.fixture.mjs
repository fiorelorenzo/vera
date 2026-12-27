// A cloud key service in memory, as a key wrapper (`key-wrapper.mjs`): answers later, keeps one wrapping key with its versions for each holder, and deletes a holder's
// for good, so a copy of a wrapped key kept elsewhere opens nothing. `away = true` is a service that does not answer. It passes `key-wrapper.test.mjs`, as the cloud's
// own maker will have to.
import { randomBytes } from "node:crypto";
import { keyId, open, seal } from "./envelope.mjs";

export function createKeyService() {
  /** `holder -> { current, versions: Map<id, key> }`: what never leaves the service. */
  const holders = new Map();
  const make = (holder) => {
    const key = randomBytes(32);
    const held = holders.get(holder) ?? { versions: new Map() };
    held.versions.set(keyId(key), key);
    held.current = keyId(key);
    holders.set(holder, held);
    return held;
  };
  const answer = () => {
    if (service.away) throw new Error("the key service did not answer");
  };
  const keyOf = (holder, id) => {
    const key = holders.get(holder)?.versions.get(id);
    if (!key) throw new Error(`the key service holds no version ${id} for ${holder}`);
    return key;
  };

  const service = {
    name: "the key service",
    synchronous: false,
    plainCopies: false,
    away: false,
    async current(holder) {
      answer();
      return holders.get(holder)?.current ?? null;
    },
    async wrap(holder, key) {
      answer();
      const id = (holders.get(holder) ?? make(holder)).current;
      return { wrappedBy: id, wrapped: seal(key.toString("base64"), { key: keyOf(holder, id), aad: holder }) };
    },
    async unwrap(holder, { wrappedBy, wrapped }) {
      answer();
      return Buffer.from(open(wrapped, { key: keyOf(holder, wrappedBy), aad: holder }), "base64");
    },
    async rotate(names) {
      answer();
      for (const name of names) make(name);
    },
    async retire(holder, keep) {
      answer();
      const held = holders.get(holder);
      const removed = [...(held?.versions.keys() ?? [])].filter((id) => id !== held.current && !keep.has(id));
      for (const id of removed) held.versions.delete(id);
      return removed;
    },
    async destroy(holder) {
      answer();
      holders.delete(holder);
      return { revoked: true };
    },
  };
  return service;
}
