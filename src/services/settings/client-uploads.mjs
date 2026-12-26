// Who sent the Google client file of each account name, so that nobody writes over, removes or adds an account on a file another person sent. Kept in the service's own
// state (no secret in it: a server name and an address).
import { readFileSync } from "node:fs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { writeFileAtomic } from "../../secrets/vault.mjs";

/** @param {{ file?: string }} [opts] where the record is kept; without one, in memory only */
export function createClientUploads({ file } = {}) {
  const read = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  };
  let records = file ? read() : {};
  const save = () => {
    if (file) writeFileAtomic(file, `${JSON.stringify(records, null, 2)}\n`);
  };
  return {
    /** The address of whoever sent the file of the account `server`, or null. */
    holderOf: (server) => (Object.hasOwn(records, server) ? records[server] : null),
    record(server, email) {
      records = { ...records, [server]: normalizeEmail(email) };
      save();
    },
    /** Drops what was recorded for any of `addresses`: an erased person's. */
    forgetAddresses(addresses) {
      const gone = new Set(addresses.map(normalizeEmail));
      records = Object.fromEntries(Object.entries(records).filter(([, email]) => !gone.has(email)));
      save();
    },
    forget(server) {
      const { [server]: _gone, ...rest } = records;
      records = rest;
      save();
    },
  };
}
