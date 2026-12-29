// A person's memory in their export (`../../erasure`): their own archive (what it remembers, what it drew from it, its summaries) and, of the shared one,
// what they added to it, which carries their account id (`by:<id>`). Not what was drawn from it (`observation`), which may rest on more than one person.
import { bankFor, groupBank, personalServer } from "../../tenant/memory-bank.mjs";
import { callerOf } from "../../tenant/scope.mjs";
import { bankClient, listAll, listBanks } from "./cleanup.mjs";

const PAGE = 500;
const TYPES = ["world", "experience", "observation"];

const readable = (memory) => `- ${String(memory.text ?? "").replace(/\s+/g, " ").trim()}${memory.date ? ` (${memory.date})` : ""}\n`;

/**
 * The memories of a bank as `<name>.json` and `<name>.md`, written page by page: nothing is held of them beyond one page, something moves all the time,
 * and after a lost answer it goes on from the last page the head has. Pages are asked by offset, newest first: a memory remembered meanwhile can be given
 * twice, and one removed meanwhile (a cleanup, a consolidation) can make another be missed.
 */
async function writeMemories(call, out, name, { types = TYPES, mine = () => true } = {}) {
  let { type = 0, offset = 0, written = 0 } = out.from ?? {};
  for (; type < types.length; type += 1, offset = 0) {
    for (;;) {
      const answer = await call("GET", "/memories/list", { query: { type: types[type], limit: PAGE, offset } });
      const items = answer?.items ?? [];
      const found = items.filter(mine);
      if (found.length > 0) {
        if (written === 0) {
          await out.file(`${name}.json`, "[");
          await out.file(`${name}.md`, "");
        }
        await out.append(`${name}.json`, found.map((memory, i) => `${written + i > 0 ? "," : ""}\n${JSON.stringify(memory)}`).join(""));
        await out.append(`${name}.md`, found.map(readable).join(""));
        written += found.length;
      }
      offset += items.length;
      if (items.length < PAGE) break;
      await out.checkpoint({ type, offset, written });
    }
    await out.checkpoint({ type: type + 1, offset: 0, written });
  }
  if (written > 0) await out.append(`${name}.json`, "\n]\n");
  return written;
}

/** @param {{ tenant: () => object | null, hindsightUrl: string, hindsightKey: string }} deps */
export function memoryExporters({ tenant, hindsightUrl, hindsightKey }) {
  const current = () => {
    const loaded = tenant();
    if (!loaded) throw new Error("the configuration does not load");
    return loaded;
  };
  const listed = () => listBanks({ hindsightUrl, hindsightKey });
  return {
    async memory(person, out) {
      const loaded = current();
      if (!personalServer(loaded)) return;
      // The owner's archive is the bare bank, so whose it is is asked here: an export's identity carries the account and the address alone.
      const bank = bankFor(loaded, callerOf(loaded, person));
      if (!(await listed()).includes(bank)) return;
      const call = bankClient({ hindsightUrl, hindsightKey, bank });
      if (!out.from) {
        const res = await fetch(`${hindsightUrl.replace(/\/+$/, "")}/v1/default/banks`, { headers: { authorization: `Bearer ${hindsightKey}` }, signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(`Hindsight answered ${res.status}`);
        const about = ((await res.json()).banks ?? []).find((each) => each.bank_id === bank);
        await out.json("memory/archive.json", { name: about?.name ?? null, mission: about?.mission ?? null });
      }
      await writeMemories(call, out, "memory/memories");
      await out.json("memory/summaries.json", await listAll(call, "/mental-models", { query: { detail: "content" }, key: "items", page: PAGE }));
    },
    async "shared-memory"({ userId }, out) {
      const bank = groupBank(current());
      if (!bank || !(await listed()).includes(bank)) return;
      await writeMemories(bankClient({ hindsightUrl, hindsightKey, bank }), out, "memory/added to the shared memory", { types: ["world", "experience"], mine: (memory) => memory.tags?.includes(`by:${userId}`) });
    },
  };
}

/** The group's archive whole, for an installation's export. @param {{ tenant: () => object | null, hindsightUrl: string, hindsightKey: string }} deps */
export function teamMemoryExporters({ tenant, hindsightUrl, hindsightKey }) {
  return {
    async "group-memory"(_person, out) {
      const loaded = tenant();
      if (!loaded) throw new Error("the configuration does not load");
      const bank = groupBank(loaded);
      if (!bank || !(await listBanks({ hindsightUrl, hindsightKey })).includes(bank)) return;
      await writeMemories(bankClient({ hindsightUrl, hindsightKey, bank }), out, "memory/shared memory");
    },
  };
}
