// The banks a fresh install creates in its own Hindsight (LOR-763): the owner's personal archive and the installation's group archive, each with
// Memory Defense turned on in redaction mode (what `apply-memory-defense.sh` does for a devbox's bank, which also explains why: a credential that lands in
// the one store every agent reads is worse than one printed once).
//
// Talks to Hindsight directly with its real key, never through the gate: the gate refuses a PATCH of a bank's config on purpose, and this is the one
// place that writes it. Idempotent: a bank that exists keeps its memories, and the policy is written again.
import { ensureMemoryDefense } from "./defense.mjs";
import { bankFor, groupBank, personalServer } from "../../tenant/memory-bank.mjs";

/**
 * The banks the installation has the moment it exists: the owner's personal one (the primary personal server's `identity`) and the group's.
 * A later person's bank (`<identity>-<user key>`) is Hindsight's to make on their first write; the memory gate puts the policy on it then (`defense.mjs`).
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @returns {string[]}
 */
export function installBanks(tenant) {
  if (!personalServer(tenant)) return [];
  return [bankFor(tenant, { isOwner: true }), groupBank(tenant)].filter((bank) => typeof bank === "string" && bank !== "");
}

/**
 * @param {object} args
 * @param {string} args.url - Hindsight's address (`hindsightUrlFor`).
 * @param {string} args.key - the real Hindsight key.
 * @param {string[]} args.banks
 * @param {typeof fetch} [args.fetchImpl]
 * @param {(ms: number) => Promise<void>} [args.sleep]
 * @param {number} [args.timeoutMs] - how long Hindsight may take to answer `/health` (the first start migrates its database and warms the embedders).
 * @returns {Promise<string[]>} the banks now there, with the policy read back.
 */
export async function ensureBanks({ url, key, banks, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), timeoutMs = 600_000 }) {
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(5000) })).ok) break;
    } catch { /* not answering yet */ }
    if (Date.now() > deadline) throw new Error(`memory: Hindsight at ${url} did not answer /health within ${Math.round(timeoutMs / 1000)}s`);
    await sleep(3000);
  }
  const ready = [];
  for (const bank of banks) {
    const path = `${url}/v1/default/banks/${encodeURIComponent(bank)}`;
    const made = await fetchImpl(path, { method: "PUT", headers, body: "{}" });
    if (!made.ok) throw new Error(`memory: creating the bank "${bank}" answered ${made.status}: ${(await made.text()).slice(0, 200)}`);
    // Reads it back rather than trust the 200: a policy that parsed and did not persist looks the same from here.
    await ensureMemoryDefense({ bank, bankUrl: path, headers, fetchImpl, force: true });
    ready.push(bank);
  }
  return ready;
}
