// A person's memory in their export (`../../erasure`): their own archive (what it remembers, what it drew from it, its summaries) and, of the shared one,
// what they added to it, which carries their account id (`by:<id>`). Not what was drawn from it (`observation`), which may rest on more than one person.
import { bankFor, groupBank, personalServer } from "../../tenant/memory-bank.mjs";
import { bankClient, listAll, listBanks } from "./cleanup.mjs";

const PAGE = 500;
const TYPES = ["world", "experience", "observation"];

async function memoriesOf(call, types = TYPES) {
  const found = [];
  for (const type of types) found.push(...(await listAll(call, "/memories/list", { query: { type }, key: "items", page: PAGE })));
  return found;
}

const readable = (memories) => `${memories.map((memory) => `- ${String(memory.text ?? "").replace(/\s+/g, " ").trim()}${memory.date ? ` (${memory.date})` : ""}`).join("\n")}\n`;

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
      const bank = bankFor(loaded, person);
      if (!(await listed()).includes(bank)) return;
      const call = bankClient({ hindsightUrl, hindsightKey, bank });
      const res = await fetch(`${hindsightUrl.replace(/\/+$/, "")}/v1/default/banks`, { headers: { authorization: `Bearer ${hindsightKey}` }, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`Hindsight answered ${res.status}`);
      const about = ((await res.json()).banks ?? []).find((each) => each.bank_id === bank);
      await out.json("memory/archive.json", { name: about?.name ?? null, mission: about?.mission ?? null });
      const memories = await memoriesOf(call);
      await out.json("memory/memories.json", memories);
      await out.file("memory/memories.md", readable(memories));
      await out.json("memory/summaries.json", await listAll(call, "/mental-models", { query: { detail: "content" }, key: "items", page: PAGE }));
    },
    async "shared-memory"({ userId }, out) {
      const bank = groupBank(current());
      if (!bank || !(await listed()).includes(bank)) return;
      const mine = (await memoriesOf(bankClient({ hindsightUrl, hindsightKey, bank }), ["world", "experience"])).filter((memory) => memory.tags?.includes(`by:${userId}`));
      if (mine.length === 0) return;
      await out.json("memory/added to the shared memory.json", mine);
      await out.file("memory/added to the shared memory.md", readable(mine));
    },
  };
}
