// The head's agent list, whole: it answers a page at a time, and the sync account and an administrator see every agent, the
// ones people made for themselves (`agent_own_`) included, so one page may hold none of the voices.

/**
 * What every script that reads or writes agents for the installation sends: where the head has one builder, the old one answers
 * these requests alone, on the sync account (`apps/librechat/api/server/services/tenantBuilder.js`).
 */
export const SYNC_HEADERS = Object.freeze({ "x-vera-sync": "1" });

/**
 * @param {{ base: string, headers: Record<string, string>, query?: string, fetchImpl?: typeof fetch }} args `query` narrows the list (`&category=...`)
 * @returns {Promise<object[]>}
 */
export async function headAgents({ base, headers, query = "", fetchImpl = fetch }) {
  const all = [];
  let cursor = "";
  let number = 0;
  do {
    const res = await fetchImpl(`${base}/api/agents?limit=100${query}${cursor}`, { headers });
    number += 1;
    // A page read as empty would cut the list short, and the sync would make a second agent for a voice it did not find.
    if (!res.ok) throw new Error(`the head's agent list: page ${number} (/api/agents?limit=100${query}${cursor}) answered ${res.status}`);
    const page = await res.json();
    all.push(...(page.data ?? page.agents ?? []));
    cursor = page.has_more && page.after ? `&cursor=${encodeURIComponent(page.after)}` : "";
  } while (cursor);
  return all;
}
