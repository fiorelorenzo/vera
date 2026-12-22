/**
 * TENANT-ONLY (LOR-1698). A skill the person picks goes before their message on that turn, but the answer keeps it as a `skill`
 * call, from which the history rebuilt it after the answer. The second turn then opened differently from the first and read none of
 * it from the prompt cache. Here the rebuilt history puts it back where it was: before the message it was picked for.
 */

/** The id `buildSkillPrimeContentParts` gives the card of a picked skill. */
const PICKED_CALL_PREFIX = 'call_manual_skill_';

interface Part {
  type?: string;
  tool_call?: { id?: string; args?: unknown };
}

export interface PayloadEntry {
  role?: string;
  content?: unknown;
}

function pickedName(part: Part | null | undefined): string | undefined {
  const call = part?.type === 'tool_call' ? part.tool_call : undefined;
  if (call?.id?.startsWith(PICKED_CALL_PREFIX) !== true || typeof call.args !== 'string') {
    return undefined;
  }
  return (JSON.parse(call.args) as { skillName?: string }).skillName;
}

/**
 * @param payload - The turn's history, before it is formatted for the model.
 * @param skills - The bodies of the skills the history names, by name. A skill that is gone stays where the answer keeps it.
 * @returns The history and its token counts, re-indexed for the entries put in.
 */
export function placePickedSkills<T extends PayloadEntry>({
  payload,
  indexTokenCountMap,
  skills,
  countTokens,
}: {
  payload: readonly T[];
  indexTokenCountMap: Record<number, number | undefined>;
  skills: ReadonlyMap<string, string> | undefined;
  countTokens: (entry: PayloadEntry) => number;
}): { payload: Array<T | PayloadEntry>; indexTokenCountMap: Record<number, number | undefined> } {
  const before = new Map<number, string[]>();
  const answers = new Map<number, T>();
  payload.forEach((entry, index) => {
    const asked = index - 1;
    if (entry.role !== 'assistant' || payload[asked]?.role !== 'user') {
      return;
    }
    if (!Array.isArray(entry.content)) {
      return;
    }
    const bodies: string[] = [];
    const rest = (entry.content as Part[]).filter((part) => {
      const name = pickedName(part);
      const body = name == null ? undefined : skills?.get(name);
      if (body) {
        bodies.push(body);
      }
      return !body;
    });
    /** An answer that is nothing but the card stays whole: an empty one is not a turn. */
    if (bodies.length > 0 && rest.length > 0) {
      before.set(asked, bodies);
      answers.set(index, { ...entry, content: rest });
    }
  });
  if (before.size === 0) {
    return { payload: [...payload], indexTokenCountMap };
  }

  const placed: Array<T | PayloadEntry> = [];
  const counts: Record<number, number | undefined> = {};
  payload.forEach((entry, index) => {
    for (const body of before.get(index) ?? []) {
      const skill = { role: 'user', content: body };
      counts[placed.length] = countTokens(skill);
      placed.push(skill);
    }
    counts[placed.length] = indexTokenCountMap[index];
    placed.push(answers.get(index) ?? entry);
  });
  return { payload: placed, indexTokenCountMap: counts };
}
