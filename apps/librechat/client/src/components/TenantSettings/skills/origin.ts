/**
 * Where a skill comes from and who reads it, as the head's own skills page can tell from what the list answers. The
 * Settings area gets both from the skills service; a person's page has only the rows it lists, so it reads the loader's marks
 * (`source: 'deployment'`, `sourceMetadata.root` the directory's last segment, `ownerOnly` for the owner's learned skills).
 */
export type SkillOrigin = 'product' | 'team' | 'learned' | 'personal';
/** The product tree a built-in skill ships in: which readers it has is the tree's doing. */
export type ProductGroup = 'shared' | 'head' | 'worker';

export type Readers = { voices: boolean; agents: boolean };

export type SkillClass = { origin: SkillOrigin; group: ProductGroup | null };

const GROUPS: readonly string[] = ['shared', 'head', 'worker'];

type Listed = { source?: string; sourceMetadata?: Record<string, unknown> | unknown };

/** The origin of one row of the head's own skills list. */
export function classifySkill(skill: Listed): SkillClass {
  const meta = (skill.sourceMetadata ?? {}) as Record<string, unknown>;
  // A skill of the person's own library: the registry carries it with the person's key, and it is theirs to edit.
  if (typeof meta.person === 'string') {
    return { origin: 'personal', group: null };
  }
  if (skill.source !== 'deployment' && meta.deployment !== true) {
    return { origin: 'personal', group: null };
  }
  const root = typeof meta.root === 'string' ? meta.root : '';
  // The product's administrators' tree is `ownerOnly` as well, and is the head's to read.
  if (root === 'admin') {
    return { origin: 'product', group: 'head' };
  }
  if (meta.ownerOnly === true) {
    return { origin: 'learned', group: null };
  }
  if (root === 'team') {
    return { origin: 'team', group: null };
  }
  return {
    origin: 'product',
    group: GROUPS.includes(root) ? (root as ProductGroup) : null,
  };
}

/** Who reads a skill of this origin. Only the product's `shared` and `worker` skills reach the coding agents. */
export function readersOf({ origin, group }: SkillClass): Readers {
  if (origin === 'product') {
    return { voices: group !== 'worker', agents: group === 'shared' || group === 'worker' };
  }
  return { voices: true, agents: false };
}
