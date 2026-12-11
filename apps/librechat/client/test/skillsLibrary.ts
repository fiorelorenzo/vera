import type { TSkillSummary } from 'librechat-data-provider';
import type {
  HistoryEntry,
  LibraryAnswer,
  LibrarySkill,
  Proposal,
  RulesAnswer,
} from '~/components/Skills/library/model';
import type { Machine, MachinesAnswer } from '~/components/Connections/machines/model';
import { makeSkill } from './itemFactories';

/**
 * A person's library as the head's routes answer it (`routes/tenantLibrary.js`), and the Skills page's list around it, for the specs of the
 * Skills page (LOR-924): `answer` plays the routes against a world a spec can read back, so a test sees what the page wrote.
 */

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
const ALL = { memory: true, skills: true, rules: true };

export const PERSON = 'u1';

export const machine = (over: Partial<Machine> = {}): Machine => ({
  id: 'devbox',
  name: 'devbox',
  os: 'Linux',
  hostname: 'dev',
  createdAt: iso(5 * DAY),
  lastSeenAt: iso(MIN),
  lastSyncAt: iso(2 * MIN),
  clientVersion: '0.1.0',
  agents: [],
  receives: ALL,
  keyPrefix: 'vm_1a2b3c4d',
  memoryOnly: false,
  revokedAt: null,
  skills: null,
  revision: null,
  hooks: { 'reflect-gate': true, 'gmail-format-guard': true, 'ui-render-reminder': true },
  hookStates: [],
  hooksChangedAt: null,
  ...over,
});

export type World = {
  library: LibraryAnswer;
  machines: MachinesAnswer;
  /** The Connections state's voices: the ones the person may use, with the names they read. */
  voices: Array<{ id: string; label: { en: string; it: string } }>;
  /** The history by skill name (`''` is the whole library's), or by `file:<target>` for one rules file or one machine's notes. */
  history: Record<string, HistoryEntry[]>;
  /** An undo takes this skill out of the library (what undoing its creation does). */
  undoDeletes: string | null;
  proposals: Proposal[];
  rules: RulesAnswer;
  notes: Record<string, string>;
  /** What the page asked, in order. */
  calls: Array<{ method: string; url: string; body?: unknown }>;
  /** A route that answers an error instead, by `METHOD path`. */
  failures: Record<string, { status: number; message: string; problems?: string[] }>;
};

export const librarySkill = (name: string, over: Partial<LibrarySkill> = {}): LibrarySkill => ({
  name,
  description: `Use when ${name} comes up.`,
  audience: { voices: ['chat'], agents: false, machines: null },
  origin: 'authored',
  createdAt: iso(3 * DAY),
  updatedAt: iso(2 * HOUR),
  ...over,
});

export function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    commit: 'a'.repeat(40),
    at: iso(2 * HOUR),
    subject: 'skill(people/u1/skills/x): update',
    actor: 'person:u1',
    machine: null,
    why: null,
    op: 'update',
    target: null,
    ...over,
  };
}

export function makeWorld(over: Partial<World> = {}): World {
  return {
    library: {
      skills: [
        librarySkill('paying-f24-from-fiscozen'),
        librarySkill('speeding-up-slow-ci', {
          origin: 'agent',
          audience: { voices: [], agents: true, machines: ['devbox'] },
        }),
        librarySkill('drafting-gmail-replies', { origin: 'learned' }),
        librarySkill('wrangler', {
          origin: 'vendored:cloudflare',
          audience: { voices: [], agents: true, machines: null },
        }),
      ],
      canWrite: true,
      voices: ['chat', 'acme'],
    },
    machines: {
      machines: [
        machine(),
        machine({ id: 'portatile', name: 'portatile', keyPrefix: 'vm_9f8e7d6c' }),
        machine({ id: 'memory-0123abcd', name: 'mac', memoryOnly: true }),
      ],
      memoryKeysAvailable: true,
      remotePath: '/api/machines/remote',
      rules: { openProposals: 1, currentRevision: 'rev' },
    },
    voices: [
      { id: 'chat', label: { en: 'Vera', it: 'Vera' } },
      { id: 'acme', label: { en: 'Acme', it: 'Acme' } },
    ],
    history: {
      'paying-f24-from-fiscozen': [
        entry({
          commit: 'b'.repeat(40),
          at: iso(2 * HOUR),
          actor: 'agent:u1/devbox/omp',
          machine: 'devbox',
          why: 'added the summary step',
          op: 'update',
        }),
        entry({
          commit: 'c'.repeat(40),
          at: iso(3 * DAY),
          actor: 'person:u1',
          op: 'create',
        }),
      ],
    },
    proposals: [
      {
        id: '0123456789ab',
        target: 'rules/rules.md',
        before: 'Never push to main.\nAsk before deploying.',
        after: 'Never push to main.\nAsk before deploying to production.',
        why: 'Deploying to staging costs little and is redone in a minute.',
        by: 'agent:u1/devbox/omp',
        createdAt: iso(HOUR),
        state: 'open',
      },
    ],
    rules: {
      files: {
        profile: 'I am a fractional CTO.\n',
        rules: 'Never push to main.\nAsk before deploying.\n',
        writing: 'Write short.\n',
      },
      tokens: 5900,
      limit: 8000,
    },
    notes: { devbox: 'Only 4 GB of memory here.\n' },
    undoDeletes: null,
    calls: [],
    failures: {},
    ...over,
  };
}

/** The Skills page's own list around the library: the person's skills, the team's and the product's. */
export function pageSkills(): TSkillSummary[] {
  const own = (name: string, id: string) =>
    makeSkill({
      _id: id,
      name,
      source: 'deployment',
      sourceMetadata: { deployment: true, root: 'people', person: PERSON },
    });
  return [
    makeSkill({
      _id: 'p-shared',
      name: 'filing-linear-issues',
      source: 'deployment',
      sourceMetadata: { deployment: true, root: 'shared' },
    }),
    makeSkill({
      _id: 'p-head',
      name: 'proposing-transcript-actions',
      source: 'deployment',
      sourceMetadata: { deployment: true, root: 'head' },
    }),
    makeSkill({
      _id: 'p-worker',
      name: 'opening-a-pull-request',
      source: 'deployment',
      sourceMetadata: { deployment: true, root: 'worker' },
    }),
    makeSkill({
      _id: 't-1',
      name: 'our-release-notes',
      source: 'deployment',
      sourceMetadata: { deployment: true, root: 'team' },
    }),
    own('paying-f24-from-fiscozen', 'l-1'),
    own('speeding-up-slow-ci', 'l-2'),
    own('drafting-gmail-replies', 'l-3'),
    own('wrangler', 'l-4'),
  ];
}

const refuse = (world: World, key: string) => {
  const failure = world.failures[key];
  if (!failure) {
    return null;
  }
  return Promise.reject({
    response: {
      status: failure.status,
      data: {
        ok: false,
        message: failure.message,
        problems: (failure.problems ?? []).map((message) => ({ message })),
      },
    },
  });
};

/** What the page sends to a write route. */
export type Body = {
  text?: string;
  commit?: string;
  decision?: 'approve' | 'refuse';
  why?: string;
  voices?: string[];
  agents?: boolean;
  machines?: string[] | null;
};

/** The routes the Skills page calls, answered from `world`; a write changes it. */
export function answer(
  world: World,
  method: string,
  url: string,
  body: Body = {},
): Promise<unknown> {
  world.calls.push({ method, url, body });
  const [path, query = ''] = url.split('?');
  const params = new URLSearchParams(query);
  const failed = refuse(world, `${method} ${path}`);
  if (failed) {
    return failed;
  }
  if (path === '/api/machines') {
    return Promise.resolve(world.machines);
  }
  if (path === '/api/tenant/settings/connections') {
    return Promise.resolve({ voices: world.voices });
  }
  const prefix = '/api/tenant/library';
  if (!path.startsWith(prefix)) {
    return Promise.reject(new Error(`unexpected ${method} ${url}`));
  }
  const route = path.slice(prefix.length);
  if (method === 'GET' && route === '/skills') {
    return Promise.resolve(world.library);
  }
  if (method === 'GET' && route === '/history') {
    const file = params.get('file');
    return Promise.resolve({
      entries: world.history[file ? `file:${file}` : (params.get('name') ?? '')] ?? [],
    });
  }
  if (method === 'GET' && route === '/proposals') {
    const state = params.get('state');
    return Promise.resolve({
      proposals: world.proposals.filter((proposal) => !state || proposal.state === state),
    });
  }
  if (method === 'GET' && route === '/rules') {
    return Promise.resolve(world.rules);
  }
  const notes = /^\/machines\/([^/]+)\/notes$/.exec(route);
  if (notes && method === 'GET') {
    return Promise.resolve({
      machine: notes[1],
      text: world.notes[notes[1]] ?? '',
      tokens: world.rules.tokens,
      limit: world.rules.limit,
    });
  }
  if (notes && method === 'PUT') {
    world.notes[notes[1]] = body.text ?? '';
    return Promise.resolve({
      ok: true,
      action: 'update',
      machine: notes[1],
      commit: 'd'.repeat(40),
    });
  }
  const audience = /^\/skills\/([^/]+)\/audience$/.exec(route);
  if (audience && method === 'POST') {
    const skill = world.library.skills.find((candidate) => candidate.name === audience[1]);
    if (skill) {
      const { why: _why, ...change } = body;
      skill.audience = { ...skill.audience, ...change };
    }
    return Promise.resolve({ ok: true, action: 'update', commit: 'e'.repeat(40) });
  }
  if (method === 'POST' && route === '/undo') {
    world.history[''] = [entry({ commit: body.commit, op: 'revert' })];
    if (world.undoDeletes) {
      world.library.skills = world.library.skills.filter(
        (skill) => skill.name !== world.undoDeletes,
      );
    }
    return Promise.resolve({ ok: true, action: 'revert', commit: 'f'.repeat(40) });
  }
  const rule = /^\/rules\/(profile|rules|writing)\.md$/.exec(route);
  if (rule && method === 'PUT') {
    world.rules.files[rule[1] as 'profile' | 'rules' | 'writing'] = body.text ?? '';
    return Promise.resolve({
      ok: true,
      action: 'update',
      file: `${rule[1]}.md`,
      commit: 'd'.repeat(40),
    });
  }
  const decision = /^\/proposals\/([0-9a-f]{12})$/.exec(route);
  if (decision && method === 'POST') {
    const proposal = world.proposals.find((candidate) => candidate.id === decision[1]);
    if (proposal) {
      proposal.state = body.decision === 'approve' ? 'approved' : 'refused';
    }
    return Promise.resolve({ ok: true, id: decision[1], state: proposal?.state });
  }
  return Promise.reject(new Error(`unexpected ${method} ${url}`));
}
