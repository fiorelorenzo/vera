// Memory Defense on a bank (LOR-763, LOR-786): the one policy every bank of an installation carries, and the call that makes a bank carry it.
// Used by the installer for the two banks it creates (`banks.mjs`) and by the memory gate for every other bank the first time it sees it,
// which is how a later person's bank (`<identity>-<user key>`, made by Hindsight on a first write) has it from that write on.

/** The policy of `apply-memory-defense.sh`: redact a match, keep the rest of the item (blocking would lose the whole memory). */
export const MEMORY_DEFENSE_POLICY = Object.freeze({ updates: { memory_defense: { enabled: true, rules: [{ on: "sensitive_data", action: "redact" }] } } });

const defenseOf = (body) => (body?.config ?? body)?.memory_defense;

/**
 * Makes sure the bank's config has Memory Defense on, writing the policy when it is not, and reads it back rather than trust the 200.
 * A config PATCH on a bank that does not exist yet creates it (`apply-memory-defense.sh`), which is what a first write needs.
 *
 * @param {object} args
 * @param {string} args.bank - the bank's name, for the messages.
 * @param {string} args.bankUrl - `<hindsight>/v1/default/banks/<encoded bank>`.
 * @param {Record<string, string>} args.headers - carries the real Hindsight key.
 * @param {typeof fetch} [args.fetchImpl]
 * @param {boolean} [args.force] - write the policy without reading first (the installer: it also just created the bank).
 * @returns {Promise<void>} throws when the policy did not persist.
 */
export async function ensureMemoryDefense({ bank, bankUrl, headers, fetchImpl = fetch, force = false }) {
  const read = () => fetchImpl(`${bankUrl}/config`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!force) {
    const current = await read();
    if (current.ok && defenseOf(await current.json())?.enabled) return;
  }
  const set = await fetchImpl(`${bankUrl}/config`, { method: "PATCH", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(MEMORY_DEFENSE_POLICY), signal: AbortSignal.timeout(15_000) });
  if (!set.ok) throw new Error(`memory: turning Memory Defense on for "${bank}" answered ${set.status}: ${(await set.text()).slice(0, 200)}`);
  const after = await read();
  const defense = after.ok ? defenseOf(await after.json()) : null;
  if (!defense?.enabled) throw new Error(`memory: Memory Defense did not persist for "${bank}" (${JSON.stringify(defense ?? null)})`);
}

/**
 * Whether Hindsight already has this bank. Asked of the list of banks, never of the bank's own endpoints: those create a bank that does not exist.
 *
 * @param {object} args
 * @param {string} args.banksUrl - `<hindsight>/v1/default/banks`.
 * @param {Record<string, string>} args.headers - carries the real Hindsight key.
 * @param {string} args.bank
 * @param {typeof fetch} [args.fetchImpl]
 */
export async function bankExists({ banksUrl, headers, bank, fetchImpl = fetch }) {
  const res = await fetchImpl(banksUrl, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`memory: listing the banks answered ${res.status}`);
  const body = await res.json();
  return (body?.banks ?? []).some((entry) => entry?.bank_id === bank);
}
