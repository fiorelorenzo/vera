import { librarySkill } from 'test/skillsLibrary';
import { makeSkill } from 'test/itemFactories';
import { actorOf, lineDiff, originOf, originRank, reachOf, reaches, tabOfTarget } from '../model';

const own = (name = 'a-skill') =>
  makeSkill({
    name,
    source: 'deployment',
    sourceMetadata: { deployment: true, root: 'people', person: 'u1' },
  });
const tree = (root: string) =>
  makeSkill({ source: 'deployment', sourceMetadata: { deployment: true, root } });

describe('where a skill comes from and who gets it', () => {
  it('reads a library skill’s origin from the library, the rest from the loader’s marks', () => {
    expect(originOf(own(), librarySkill('a-skill', { origin: 'authored' }))).toEqual({
      key: 'authored',
    });
    expect(originOf(own(), librarySkill('a-skill', { origin: 'agent' }))).toEqual({ key: 'agent' });
    expect(originOf(own(), librarySkill('a-skill', { origin: 'learned' }))).toEqual({
      key: 'learned',
    });
    expect(originOf(own(), librarySkill('a-skill', { origin: 'vendored:cloudflare' }))).toEqual({
      key: 'vendored',
      source: 'cloudflare',
    });
    expect(originOf(own(), undefined)).toEqual({ key: 'authored' });
    expect(originOf(tree('team'), undefined)).toEqual({ key: 'team' });
    expect(originOf(tree('shared'), undefined)).toEqual({ key: 'product' });
    expect(originOf(makeSkill({ source: 'inline' }), undefined)).toEqual({ key: 'authored' });
  });

  it('orders yours, your agents’, learned, external, the team’s, the product’s', () => {
    const order = [
      { key: 'product' },
      { key: 'team' },
      { key: 'vendored' },
      { key: 'learned' },
      { key: 'agent' },
      { key: 'authored' },
    ] as const;
    expect([...order].sort((a, b) => originRank(a) - originRank(b)).map((o) => o.key)).toEqual([
      'authored',
      'agent',
      'learned',
      'vendored',
      'team',
      'product',
    ]);
  });

  it('works out who gets a product or a team skill from its tree, and a library skill from its audience', () => {
    expect(reachOf(tree('shared'), undefined)).toEqual({
      voices: 'all',
      agents: true,
      machines: null,
    });
    expect(reachOf(tree('head'), undefined)).toEqual({
      voices: 'all',
      agents: false,
      machines: null,
    });
    expect(reachOf(tree('worker'), undefined)).toEqual({
      voices: [],
      agents: true,
      machines: null,
    });
    expect(reachOf(tree('team'), undefined)).toEqual({
      voices: 'all',
      agents: false,
      machines: null,
    });
    expect(
      reachOf(
        own(),
        librarySkill('a-skill', {
          audience: { voices: ['chat'], agents: true, machines: ['devbox'] },
        }),
      ),
    ).toEqual({ voices: ['chat'], agents: true, machines: ['devbox'] });
  });

  it('matches a destination: voices, coding agents, a machine', () => {
    const onDevbox = { voices: [], agents: true, machines: ['devbox'] };
    const everywhere = { voices: 'all', agents: true, machines: null } as const;
    const voiceOnly = { voices: ['chat'], agents: false, machines: null };
    const listed = { machines: [{ id: 'devbox' }], machinesKnown: true };
    const gone = { voices: [], agents: true, machines: ['old-attic'] };
    expect(reaches(gone, 'agents', listed)).toBe(false);
    expect(reaches(gone, 'everywhere', listed)).toBe(true);
    expect(reaches(gone, 'agents', { machines: [], machinesKnown: false })).toBe(true);
    expect(reaches(voiceOnly, 'everywhere')).toBe(true);
    expect(reaches(voiceOnly, 'voices')).toBe(true);
    expect(reaches(voiceOnly, 'agents')).toBe(false);
    expect(reaches(voiceOnly, 'machine:devbox')).toBe(false);
    expect(reaches(onDevbox, 'voices')).toBe(false);
    expect(reaches(onDevbox, 'machine:devbox')).toBe(true);
    expect(reaches(onDevbox, 'machine:portatile')).toBe(false);
    expect(reaches(everywhere, 'machine:portatile')).toBe(true);
    expect(reaches({ voices: [], agents: false, machines: null }, 'voices')).toBe(false);
  });
});

describe('who made a change, and which text a target is', () => {
  it('reads the actor of a commit', () => {
    expect(actorOf('person:u1')).toEqual({ kind: 'person' });
    expect(actorOf('agent:u1/devbox/omp')).toEqual({
      kind: 'agent',
      machine: 'devbox',
      agent: 'omp',
    });
    expect(actorOf('run:u1/abc')).toEqual({ kind: 'run' });
    expect(actorOf('learner:u1/chat')).toEqual({ kind: 'learner', voice: 'chat' });
    expect(actorOf('team:ada@example.com')).toEqual({ kind: 'team' });
    expect(actorOf('cleanup:65f0c1a2b3c4d5e6f7a8b9c0')).toEqual({ kind: 'cleanup' });
    expect(actorOf(null)).toEqual({ kind: 'unknown' });
    expect(actorOf('nobody')).toEqual({ kind: 'unknown' });
  });

  it('names the tab a proposal’s target belongs to', () => {
    expect(tabOfTarget('rules/rules.md')).toBe('rules');
    expect(tabOfTarget('rules/profile.md')).toBe('profile');
    expect(tabOfTarget('rules/writing.md')).toBe('writing');
    expect(tabOfTarget('machines/devbox/notes.md')).toBe('machine:devbox');
    expect(tabOfTarget('somewhere/else.md')).toBe('somewhere/else.md');
  });
});

describe('the line diff of a proposal', () => {
  it('shows what goes, what comes and the lines both share, in order', () => {
    expect(
      lineDiff(
        'Never push to main.\nAsk before deploying.\nBe brief.',
        'Never push to main.\nAsk before deploying to production.\nBe brief.',
      ),
    ).toEqual([
      { kind: 'same', text: 'Never push to main.' },
      { kind: 'del', text: 'Ask before deploying.' },
      { kind: 'add', text: 'Ask before deploying to production.' },
      { kind: 'same', text: 'Be brief.' },
    ]);
  });

  it('is all additions for a text that replaces nothing, and all removals for one that goes', () => {
    expect(lineDiff('', 'One.\nTwo.\n')).toEqual([
      { kind: 'add', text: 'One.' },
      { kind: 'add', text: 'Two.' },
    ]);
    expect(lineDiff('One.', '')).toEqual([{ kind: 'del', text: 'One.' }]);
    expect(lineDiff('Same.', 'Same.')).toEqual([{ kind: 'same', text: 'Same.' }]);
  });
});
