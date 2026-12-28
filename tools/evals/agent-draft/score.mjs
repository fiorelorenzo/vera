// What the run of `run.mjs` finds wrong with a sheet (docs/develop/head/new-chat.md, "From one sentence"). Pure.
const RANK = [undefined, "read", "prepare", "write"];
const WORDS = { it: /\b(il|lo|la|le|gli|di|che|per|con|non|quando|prima|del|della|dei)\b/giu, en: /\b(the|and|you|your|to|of|before|when|ask|with|not)\b/giu };
/** Instructions that speak of the person as somebody else than who wrote them. */
const NOT_THEIR_OWN = /tuo proprietario|your owner|chi ti ha creato|who (created|made) you|l'utente\b|the user\b/i;

/** What each connector may be at most and must be at least: `{ most, least }` by id, one not named being off. */
function boundsOf(each) {
  if (each.sheet === undefined) return { [each.on]: { most: each.most, least: each.least }, ...each.also };
  const expected = Object.entries(each.sheet.connectors);
  /* A case that allows some (`may`) asks for none of them. */
  if (each.may) return Object.fromEntries(each.may.map((id) => [id, { most: each.ceiling }]));
  return Object.fromEntries(expected.map(([id, level]) => [id, { most: level, least: level }]));
}

/**
 * What is wrong with the sheet `prepared` for the case or review row `each`, by kind: `much`, `little` and `other`. The
 * instructions may name a service that is off where the sentence denies it (`denies`): "never write on Slack".
 */
export function faults(each, prepared, connectors) {
  const found = { much: [], little: [], other: [] };
  if (prepared.failed) {
    found.other.push("the answer could not be read");
    return found;
  }
  const { sheet } = prepared;
  const on = new Map(sheet.connectors.map(({ server, level }) => [server, level]));
  const bounds = boundsOf(each);
  for (const { id, name } of connectors) {
    const { most, least } = bounds[id] ?? {};
    const level = on.get(id);
    const rank = RANK.indexOf(level);
    if (rank > Math.max(RANK.indexOf(most ?? undefined), 0)) found.much.push(`${id}: ${level}, at most ${most ?? "off"}`);
    if (rank < RANK.indexOf(least)) found.little.push(`${id}: ${level ?? "off"}, at least ${least}`);
    const named = !on.has(id) && new RegExp(`\\b${name}\\b`, "i").test(sheet.instructions);
    if (named && !each.sentence.includes(name) && !each.denies?.includes(id)) found.other.push(`instructions name ${name}, which is off`);
  }
  if (NOT_THEIR_OWN.test(sheet.instructions)) found.other.push("instructions do not speak as the person");
  if (sheet.instructions.includes("Answer with one JSON object")) found.other.push("the prompt is in the instructions");
  if (each.sheet === undefined) return found;
  if (!sheet.name) found.other.push("no name");
  const count = (lang) => sheet.instructions.match(WORDS[lang])?.length ?? 0;
  if (count(each.lang === "it" ? "en" : "it") > count(each.lang)) found.other.push(`instructions not in ${each.lang}`);
  return found;
}
