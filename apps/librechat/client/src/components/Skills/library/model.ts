import { classifySkill, readersOf } from '~/components/TenantSettings/skills/origin';

/**
 * What the Skills page knows about a person's library and how it reads it. The shapes are the head's own
 * (`routes/tenantLibrary.js`, which passes the skills service's answers through, `docs/develop/skills.md`); where a skill came from and who
 * gets it is worked out here from them and from the page's own list, never sent by the head.
 */

/** Where the always-on rules open: the first entry of the Skills list, in the page's main pane. */
export const RULES_PATH = '/skills/rules';

/** Who gets a skill: the voices, the coding agents, and every machine (`null`) or only these. */
export type Audience = { voices: string[]; agents: boolean; machines: string[] | null };

/** One skill of the person's library, as the service lists it. */
export type LibrarySkill = {
  name: string;
  description: string;
  audience: Audience;
  /** `authored`, `agent`, `learned` or `vendored:<source>`. */
  origin: string;
  createdAt: string | null;
  updatedAt: string | null;
  error?: string;
};

export type LibraryAnswer = {
  skills: LibrarySkill[];
  /** Whether the person's role may write the library (`skills.create`). */
  canWrite: boolean;
  /** The ids of the tenant's voices. */
  voices: string[];
};

/** One commit of the library, newest first. */
export type HistoryEntry = {
  commit: string;
  at: string;
  subject: string;
  /** `person:<key>`, `agent:<key>/<machine>/<agent>`, `run:<key>/<run>`, `learner:<key>/<voice>` or `team:<who>`. */
  actor: string | null;
  machine: string | null;
  why: string | null;
  op: string | null;
  /** The file a rules, notes or proposal commit is about: `rules/<file>.md` or `machines/<id>/notes.md`. */
  target: string | null;
};

/** The history's largest page: a skill's history shorter than this is the whole of it. */
export const HISTORY_MAX = 100;

type ProposalBase = {
  id: string;
  why: string;
  by: string;
  createdAt: string;
  state: 'open' | 'approved' | 'refused';
};

/** A change to the always-on text: a yes applies it. */
export type TextProposal = ProposalBase & {
  kind?: undefined;
  /** `rules/<file>` or `machines/<id>/notes.md`. */
  target: string;
  before: string;
  after: string;
};

/**
 * What the learner asks the person to change in a tool it cannot change itself (a file of a voice's workspace, or of a skill someone else owns):
 * the voice, the file, what a run had to patch by hand and the change to make. The file is not in the library, so a yes only records it.
 */
export type ToolProposal = ProposalBase & {
  kind: 'tool';
  voice: string;
  file: string;
  patch: string;
  change: string;
};

export type Proposal = TextProposal | ToolProposal;

export const RULE_FILES = ['profile', 'rules', 'writing'] as const;
export type RuleFile = (typeof RULE_FILES)[number];

export type RulesAnswer = {
  files: Record<RuleFile, string>;
  /** The always-on text's size, and the most it may be. */
  tokens: number;
  limit: number;
};

export type NotesAnswer = { machine: string; text: string; tokens: number; limit: number };

/** The origins a person filters by, in the order of the filter. */
export const ORIGINS = [
  'authored',
  'agent',
  'app',
  'learned',
  'team',
  'product',
  'vendored',
] as const;
export type OriginKey = (typeof ORIGINS)[number];
export type OriginFilter = 'all' | OriginKey;

/** Where a skill comes from: the origin and, for an external one, the source's id. */
export type Origin = { key: OriginKey; source?: string };

type Listed = { name: string; source?: string; sourceMetadata?: unknown };

/** The key of the person whose library holds a skill of the page's list, or undefined for the product's, the team's and the database's. */
export function personOf(skill: { sourceMetadata?: unknown }): string | undefined {
  const meta = skill.sourceMetadata;
  if (meta !== null && typeof meta === 'object' && 'person' in meta) {
    return typeof meta.person === 'string' ? meta.person : undefined;
  }
  return undefined;
}

/** The page's list also lists the product's, the team's and the person's own skills; `entry` is the library's word on a skill of theirs. */
export function originOf(skill: Listed, entry: LibrarySkill | undefined): Origin {
  if (personOf(skill) !== undefined && entry) {
    if (entry.origin.startsWith('app:')) {
      return { key: 'app', source: entry.origin.slice('app:'.length) };
    }
    if (entry.origin.startsWith('vendored:')) {
      return { key: 'vendored', source: entry.origin.slice('vendored:'.length) };
    }
    if (entry.origin === 'agent' || entry.origin === 'learned') {
      return { key: entry.origin };
    }
    return { key: 'authored' };
  }
  switch (classifySkill(skill).origin) {
    case 'team':
      return { key: 'team' };
    case 'product':
      return { key: 'product' };
    case 'learned':
      return { key: 'learned' };
    default:
      return { key: 'authored' };
  }
}

/**
 * The Skill page's origin tabs: yours (what you wrote and what your coding agents wrote), what was learned from your chats, the team's,
 * the product's, and the external sources'. `changes` is the sixth, a feed rather than a list.
 */
export const SKILL_TABS = ['mine', 'learned', 'team', 'product', 'vendored', 'changes'] as const;
export type SkillTab = (typeof SKILL_TABS)[number];
export type OriginTab = Exclude<SkillTab, 'changes'>;

/** The tab a skill of this origin is listed under. */
export function tabOfOrigin(origin: Origin): OriginTab {
  switch (origin.key) {
    case 'authored':
    case 'agent':
    case 'app':
      return 'mine';
    default:
      return origin.key;
  }
}

/** Yours first, then what your agents and your chats wrote, what you follow, the team's and the product's. */
const RANK: readonly OriginKey[] = [
  'authored',
  'agent',
  'app',
  'learned',
  'vendored',
  'team',
  'product',
];
export const originRank = (origin: Origin): number => RANK.indexOf(origin.key);

/** Who gets a skill: `voices` is `'all'` for every voice of the tenant, else the ones named. */
export type Reach = { voices: string[] | 'all'; agents: boolean; machines: string[] | null };

/** Who gets a skill of the page's list: its audience for a library skill, else what its origin says. */
export function reachOf(skill: Listed, entry: LibrarySkill | undefined): Reach {
  if (personOf(skill) !== undefined && entry) {
    return { ...entry.audience };
  }
  const readers = readersOf(classifySkill(skill));
  return { voices: readers.voices ? 'all' : [], agents: readers.agents, machines: null };
}

export type Destination = 'everywhere' | 'voices' | 'agents' | `machine:${string}`;

/**
 * Whether a skill with this reach arrives where the person filters for ('everywhere' is no filter). With the computers known, a skill
 * narrowed to disconnected ones alone does not arrive at the coding tools.
 */
export function reaches(
  reach: Reach,
  destination: Destination,
  directory?: { machines: Array<{ id: string }>; machinesKnown: boolean },
): boolean {
  if (destination === 'everywhere') {
    return true;
  }
  if (destination === 'voices') {
    return reach.voices === 'all' || reach.voices.length > 0;
  }
  if (destination === 'agents') {
    const { machines } = reach;
    return (
      reach.agents &&
      (machines === null ||
        !directory?.machinesKnown ||
        directory.machines.some((machine) => machines.includes(machine.id)))
    );
  }
  const machine = destination.slice('machine:'.length);
  return reach.agents && (reach.machines === null || reach.machines.includes(machine));
}

export type Actor =
  | { kind: 'person' }
  | { kind: 'agent'; agent: string; machine: string }
  | { kind: 'run' }
  | { kind: 'learner'; voice: string }
  | { kind: 'team' }
  | { kind: 'cleanup' }
  | { kind: 'unknown' };

/** A history entry's `Actor` trailer as who it names. */
export function actorOf(label: string | null | undefined): Actor {
  const text = label ?? '';
  const colon = text.indexOf(':');
  const kind = colon < 0 ? '' : text.slice(0, colon);
  const parts = (colon < 0 ? '' : text.slice(colon + 1)).split('/');
  switch (kind) {
    case 'person':
      return { kind: 'person' };
    case 'agent':
      return { kind: 'agent', machine: parts[1] ?? '', agent: parts[2] || 'unknown' };
    case 'run':
      return { kind: 'run' };
    case 'learner':
      return { kind: 'learner', voice: parts[1] ?? '' };
    case 'team':
      return { kind: 'team' };
    case 'cleanup':
      return { kind: 'cleanup' };
    default:
      return { kind: 'unknown' };
  }
}

/** `rules/rules.md`, `rules/profile.md`, `rules/writing.md` or `machines/<id>/notes.md` as the tab it belongs to. */
export function tabOfTarget(target: string): string {
  const rule = /^rules\/(profile|rules|writing)\.md$/.exec(target);
  if (rule) {
    return rule[1];
  }
  const machine = /^machines\/([^/]+)\/notes\.md$/.exec(target);
  return machine ? `machine:${machine[1]}` : target;
}

export type DiffLine = { kind: 'same' | 'del' | 'add'; text: string };

const linesOf = (text: string): string[] => {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return lines.length > 0 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
};

/** The lines that go and the lines that come, with the lines both share between them (a longest common subsequence, by line). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = linesOf(before);
  const b = linesOf(after);
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i][j] =
        a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push({ kind: 'del', text: a[i++] });
    } else {
      out.push({ kind: 'add', text: b[j++] });
    }
  }
  while (i < a.length) {
    out.push({ kind: 'del', text: a[i++] });
  }
  while (j < b.length) {
    out.push({ kind: 'add', text: b[j++] });
  }
  return out;
}
