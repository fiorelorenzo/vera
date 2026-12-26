// The sign-ins in flight: which browser opened one, which code the provider sent back and whether it was traded. It is what makes a state usable once, also
// after a restart. It holds hashes under the state's random number: no token, no code and nobody's name. One process writes it, in memory with a copy on disk.
import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../../secrets/vault.mjs";

const read = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    // A file that does not parse would let a used state in again: the service does not start on it.
    throw new Error(`${file} does not read as the sign-ins in flight: ${error.message}`);
  }
};

/**
 * @param {string} file
 * @param {{ now?: () => number }} [opts]
 */
export function createFlowStore(file, { now = Date.now } = {}) {
  const flows = new Map(Object.entries(read(file)));
  return {
    get(nonce) {
      const flow = flows.get(nonce);
      return flow && flow.expiresAt > now() ? flow : null;
    },
    /** Written whole before it answers: what was used stays used. */
    put(nonce, flow) {
      flows.set(nonce, flow);
      for (const [key, held] of flows) if (held.expiresAt <= now()) flows.delete(key);
      writeFileAtomic(file, `${JSON.stringify(Object.fromEntries(flows))}\n`);
    },
  };
}
