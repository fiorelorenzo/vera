// What a change may not bring in. While a person is being erased, no change may name an address of theirs anew, an imported file included: whoever it
// added would be erased with them. And what an undo may not bring back: the configuration's history is kept as it is, so an older version of it still holds their
// entries; undoing a change made before their erasure must not put them back. For each erased account this keeps the fingerprints of the addresses
// the file named them by, and the last change there was when they were erased: a change made after that is judged on its own, since by then the
// address may be somebody new's. Nothing here names a person.
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { writeFileAtomic } from "../../secrets/vault.mjs";
import { addressSlots } from "../../tenant/address-slots.mjs";

/**
 * @param {{ file: string, key: () => string | null }} options `key` is the installation's identity key
 */
export function createErasedEntries({ file, key }) {
  const fingerprint = (address) => {
    const secret = key();
    if (!secret) throw new Error("no identity key to remember an erased account's entries with");
    return createHmac("sha256", secret).update(`erased-entry\0${String(address).trim().toLowerCase()}`).digest("hex").slice(0, 32);
  };
  const read = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  };
  const addressesOf = (text) => new Set(addressSlots(parse(text) ?? {}).map((slot) => slot.email));
  /** The fingerprints of the addresses held while an erasure runs, by account. */
  const heldFile = join(dirname(file), "held-addresses.json");
  const readHeld = () => {
    try {
      return JSON.parse(readFileSync(heldFile, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  };
  const writeHeld = (held) => {
    mkdirSync(dirname(heldFile), { recursive: true, mode: 0o700 });
    writeFileAtomic(heldFile, `${JSON.stringify(held)}\n`);
  };

  return {
    /** Holds these addresses for this account, in place of what was held for it: none lets them go. */
    hold({ opaque, addresses }) {
      const { [opaque]: before, ...held } = readHeld();
      if (addresses.length === 0 && before === undefined) return;
      writeHeld(addresses.length > 0 ? { ...held, [opaque]: addresses.map(fingerprint) } : held);
    },
    release(opaque) {
      this.hold({ opaque, addresses: [] });
    },
    /** Whether `after` (the tenant file's text) names a held address that `before` does not. */
    namesHeld({ before, after }) {
      const held = new Set(Object.values(readHeld()).flat());
      if (held.size === 0) return false;
      const now = addressesOf(before);
      return [...addressesOf(after)].some((address) => !now.has(address) && held.has(fingerprint(address)));
    },
    /** `commit` is the newest change there is once the person's entries are gone. The first erasure of an account keeps its change. */
    add({ opaque, addresses }, commit) {
      const records = read();
      const known = records.find((record) => record.opaque === opaque);
      const prints = [...new Set([...(known?.addresses ?? []), ...addresses.map(fingerprint)])];
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileAtomic(file, `${JSON.stringify([...records.filter((record) => record.opaque !== opaque), { opaque, addresses: prints, commit: known?.commit ?? commit }])}\n`);
    },
    /**
     * Whether putting `after` (the tenant file's text) in place of `before`, to undo `commit`, would name an erased account that `before` does not.
     * `history` is the changes, newest first.
     */
    brings({ before, after, commit, history }) {
      const records = read();
      if (records.length === 0) return false;
      const at = (id) => history.findIndex((entry) => entry.id === id);
      const undone = at(commit);
      // The undone change is as old as that erasure or older. One not found in the history is taken to be.
      const earlier = records.filter((record) => {
        const erased = at(record.commit);
        return erased === -1 || undone === -1 || undone >= erased;
      });
      if (earlier.length === 0) return false;
      const gone = new Set(earlier.flatMap((record) => record.addresses));
      const now = addressesOf(before);
      return [...addressesOf(after)].some((address) => !now.has(address) && gone.has(fingerprint(address)));
    },
  };
}
