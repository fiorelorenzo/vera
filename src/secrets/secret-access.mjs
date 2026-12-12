// LOR-1150: the counts behind the Access views, from the rows of the broker's access record (`access` in `src/services/secrets-broker/leases.mjs`): per key, who held it and how often, and per person,
// which keys they held. Pure. The rows hold no value, so neither does this.

/**
 * @param {{ secret: string, holder: { person: string }, uses?: number, lastUsedAt?: string | null, issuedAt?: string, at?: string, refused?: boolean }[]} rows
 * @returns {{ secrets: { secret: string, leases: number, uses: number, refused: number, last: string, people: string[] }[], people: { person: string, leases: number, uses: number, refused: number, last: string, secrets: string[] }[] }}
 */
export function summarize(rows) {
  const bySecret = new Map();
  const byPerson = new Map();
  const bump = (map, key, other, row) => {
    const item = map.get(key) ?? { leases: 0, uses: 0, refused: 0, others: new Set(), last: null };
    if (row.refused) item.refused += 1;
    else {
      item.leases += 1;
      item.uses += row.uses ?? 0;
    }
    item.others.add(other);
    const at = row.lastUsedAt ?? row.issuedAt ?? row.at;
    if (item.last === null || Date.parse(at) > Date.parse(item.last)) item.last = at;
    map.set(key, item);
  };
  for (const row of rows) {
    bump(bySecret, row.secret, row.holder.person, row);
    bump(byPerson, row.holder.person, row.secret, row);
  }
  const shape = (map, name, others) => [...map].map(([key, { others: set, ...rest }]) => ({ [name]: key, ...rest, [others]: [...set].sort() })).sort((a, b) => Date.parse(b.last) - Date.parse(a.last));
  return { secrets: shape(bySecret, "secret", "people"), people: shape(byPerson, "person", "secrets") };
}
