// LOR-529: one bearer per browser instance, derived from one master secret.
//
// `HMAC-SHA256(master, "assistant-browser:<tenant>:<profile>")`, hex. The pattern is OpenDots'
// per-computer credential (`deployment/computers/harden-supervisor.mjs`, MIT): a supervisor
// that hands the SAME token to every instance means any instance, or anything that can read
// its environment, opens all the others. Derived, a voice's bearer opens that voice's browser
// and no other, and the master never leaves the host: it is read from the credential root by
// file name, used here, and not written anywhere, not into a container, not into the head's
// `secrets.env`.
import { createHmac } from "node:crypto";

// Same floor OpenDots enforces. A short master is brute-forceable offline from one derived
// token, so it is refused rather than accepted quietly.
export const MIN_MASTER_LENGTH = 24;

/**
 * @param {string} master
 * @param {{ tenantId: string, profile: string }} who
 * @returns {string} 64 hex characters
 */
export function deriveToken(master, { tenantId, profile }) {
  if (typeof master !== "string" || master.length < MIN_MASTER_LENGTH) {
    throw new Error(`container browser: the master secret must be at least ${MIN_MASTER_LENGTH} characters`);
  }
  return createHmac("sha256", master).update(`assistant-browser:${tenantId}:${profile}`).digest("hex");
}

/** A short, non-reversible handle on a token, safe to put in a label or a log line. */
export function tokenDigest(token) {
  return createHmac("sha256", "assistant-browser:digest").update(token).digest("hex").slice(0, 16);
}
