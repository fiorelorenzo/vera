// A cloud key service in memory, as a key wrapper (`key-wrapper.mjs`): answers later, keeps one wrapping key with its versions for each tenant, and deletes a tenant's
// for good, so a copy of a wrapped key kept elsewhere opens nothing. `away = true` is a service that does not answer. It passes `key-wrapper.test.mjs`, as the cloud's
// own maker will have to.
import { randomBytes } from "node:crypto";
import { keyId, open, seal } from "./envelope.mjs";

export function createKeyService() {
  /** `tenant -> { current, versions: Map<id, key> }`: what never leaves the service. */
  const tenants = new Map();
  const make = (tenantId) => {
    const key = randomBytes(32);
    const held = tenants.get(tenantId) ?? { versions: new Map() };
    held.versions.set(keyId(key), key);
    held.current = keyId(key);
    tenants.set(tenantId, held);
    return held;
  };
  const answer = () => {
    if (service.away) throw new Error("the key service did not answer");
  };
  const keyOf = (tenantId, id) => {
    const key = tenants.get(tenantId)?.versions.get(id);
    if (!key) throw new Error(`the key service holds no version ${id} for ${tenantId}`);
    return key;
  };

  const service = {
    name: "the key service",
    synchronous: false,
    plainCopies: false,
    away: false,
    async current(tenantId) {
      answer();
      return tenants.get(tenantId)?.current ?? null;
    },
    async wrap(tenantId, key) {
      answer();
      const id = (tenants.get(tenantId) ?? make(tenantId)).current;
      return { wrappedBy: id, wrapped: seal(key.toString("base64"), { key: keyOf(tenantId, id), aad: tenantId }) };
    },
    async unwrap(tenantId, { wrappedBy, wrapped }) {
      answer();
      return Buffer.from(open(wrapped, { key: keyOf(tenantId, wrappedBy), aad: tenantId }), "base64");
    },
    async rotate(tenantIds) {
      answer();
      for (const id of tenantIds) make(id);
    },
    async retire(tenantId, keep) {
      answer();
      const held = tenants.get(tenantId);
      const removed = [...(held?.versions.keys() ?? [])].filter((id) => id !== held.current && !keep.has(id));
      for (const id of removed) held.versions.delete(id);
      return removed;
    },
    async destroy(tenantId) {
      answer();
      tenants.delete(tenantId);
      return { revoked: true };
    },
  };
  return service;
}
