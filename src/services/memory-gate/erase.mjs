// Erasing a person's own memory archive (`../../erasure`): the bank in Hindsight, then everything the gate keeps about that bank beside it (the cleanup's
// state, themes, conflict records, the map and its marks, the pause, and that they were told their own key was refused). Only the person's bank, by account id: the group archive stays, and what they added
// to it carries only their account id (`by:<id>`), which names nobody once the account is gone.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { failed, outcome } from "../../erasure/route.mjs";
import { bankFor, personalServer } from "../../tenant/memory-bank.mjs";
import { listBanks, readState, writeState } from "./cleanup.mjs";
import { forgetTold, toldCount } from "./key-notice.mjs";

const BANK_DIRS = ["themes", "conflicts", "map", "marks"];

/** The files of `dir` that are one bank's: `<bank>` itself and `<bank>.<anything>`. */
function removeBankFiles(dir, bank) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
  const theirs = names.filter((name) => name === bank || name.startsWith(`${bank}.`));
  for (const name of theirs) rmSync(join(dir, name), { recursive: true, force: true });
  return theirs.length;
}

/** How many files of `dir` are one bank's. */
function bankFiles(dir, bank) {
  try {
    return readdirSync(dir).filter((name) => name === bank || name.startsWith(`${bank}.`)).length;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

/**
 * What is still kept of their archive: Hindsight's bank, its files beside the cleanup, its state and its pause.
 * @returns {Promise<{ memory: number }>}
 */
export async function memoryRemaining({ tenant, hindsightUrl, hindsightKey, cleanupDir, pauses }, { userId }) {
  const current = tenant();
  if (!current) throw new Error("the configuration does not load");
  if (!personalServer(current)) return { memory: 0 };
  const bank = bankFor(current, { userId });
  let count = (await listBanks({ hindsightUrl, hindsightKey })).includes(bank) ? 1 : 0;
  for (const name of BANK_DIRS) count += bankFiles(join(cleanupDir, name), bank);
  if (readState(cleanupDir).banks[bank]) count += 1;
  if (pauses.isPaused(bank)) count += 1;
  count += toldCount(cleanupDir, userId);
  return { memory: count };
}

/**
 * @param {{ tenant: () => object, hindsightUrl: string, hindsightKey: string, cleanupDir: string, pauses: { isPaused: Function, set: Function }, cleanup?: { status: Function } | null }} deps
 */
export function createMemoryEraser({ tenant, hindsightUrl, hindsightKey, cleanupDir, pauses, cleanup = null }) {
  return async function eraseMemory({ userId }) {
    const current = tenant();
    if (!current) return { memory: failed("no_config") };
    if (!personalServer(current)) return { memory: outcome(0) };
    // Never the owner's bare bank: the route refuses the owner, and a bank named for a person always carries their id.
    const bank = bankFor(current, { userId });
    // A run in progress would write its state and themes back after they were removed.
    if (cleanup?.status(bank).running) return { memory: failed("cleanup_running") };
    let count = 0;
    if ((await listBanks({ hindsightUrl, hindsightKey })).includes(bank)) {
      const url = `${hindsightUrl.replace(/\/+$/, "")}/v1/default/banks/${encodeURIComponent(bank)}`;
      const removed = await fetch(url, { method: "DELETE", headers: { authorization: `Bearer ${hindsightKey}` }, signal: AbortSignal.timeout(120_000) });
      if (!removed.ok && removed.status !== 404) return { memory: failed(`Hindsight answered ${removed.status}`) };
      count += 1;
    }
    for (const name of BANK_DIRS) count += removeBankFiles(join(cleanupDir, name), bank);
    const state = readState(cleanupDir);
    if (state.banks[bank]) {
      delete state.banks[bank];
      writeState(cleanupDir, state);
      count += 1;
    }
    if (pauses.isPaused(bank)) {
      pauses.set(bank, false);
      count += 1;
    }
    count += forgetTold(cleanupDir, userId);
    return { memory: outcome(count) };
  };
}
