import { changesOf, unseenCount } from '../changes';
import type { HistoryEntry } from '../model';

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  commit: 'aaaaaaaa11111111',
  at: '2026-11-30T10:00:00+01:00',
  subject: 'skill(people/abc/skills/revision-pr): update',
  actor: 'learner:abc/chat',
  machine: null,
  why: 'corrected twice in chat',
  op: 'edit',
  target: null,
  ...over,
});

describe('the changes feed (LOR-1079)', () => {
  it('lists what the learner and the coding agents wrote, edited or deleted, newest first, and nothing the person did', () => {
    const changes = changesOf([
      entry({
        commit: 'c1',
        subject: 'skill(people/abc/skills/note-riunione): create',
        op: 'create',
      }),
      entry({ commit: 'c2', actor: 'person:abc' }),
      entry({
        commit: 'c3',
        actor: 'agent:abc/devbox/omp',
        subject: 'skill(people/abc/skills/old-one): delete',
        op: 'delete',
      }),
      entry({ commit: 'c4', actor: 'run:abc/r1' }),
    ]);

    expect(changes.map((c) => [c.commit, c.name, c.kind, c.by])).toEqual([
      ['c1', 'note-riunione', 'create', 'learner'],
      ['c3', 'old-one', 'delete', 'agent'],
      ['c4', 'revision-pr', 'edit', 'agent'],
    ]);
  });

  it('leaves out what is not a change of a skill’s text: its audience, an undo, a rules file, a refresh from a source', () => {
    const changes = changesOf([
      entry({ subject: 'skill(people/abc/skills/revision-pr): audience' }),
      entry({ subject: 'skill(people/abc): revert 1234abcd' }),
      entry({ subject: 'rules(people/abc): rules', op: 'rules', target: 'rules/rules.md' }),
      entry({ subject: 'skill(people/abc/skills/x): vendor' }),
    ]);

    expect(changes).toEqual([]);
  });

  it('marks a change as undone once a later commit took it back, so it is not offered twice', () => {
    const changes = changesOf([
      entry({
        commit: 'ffff0000aaaa',
        subject: 'skill(people/abc): revert 1234abcd',
        actor: 'person:abc',
        op: 'revert',
      }),
      entry({ commit: '1234abcd9999' }),
      entry({ commit: '5678ef01bbbb' }),
    ]);

    expect(changes.map((c) => [c.commit, c.undone])).toEqual([
      ['1234abcd9999', true],
      ['5678ef01bbbb', false],
    ]);
  });

  it('counts only what is newer than the last time the person marked the feed as seen, whatever offset git wrote', () => {
    const changes = changesOf([
      entry({ commit: 'n1', at: '2026-11-30T12:00:00+01:00' }),
      entry({ commit: 'n2', at: '2026-11-30T10:00:00+00:00' }),
    ]);

    // 12:00 at +01:00 is 11:00 UTC; the other is 10:00 UTC.
    expect(unseenCount(changes, null)).toBe(2);
    expect(unseenCount(changes, '2026-11-30T11:30:00.000Z')).toBe(0);
    expect(unseenCount(changes, '2026-11-30T10:30:00.000Z')).toBe(1);
    expect(unseenCount(changes, '2026-11-30T09:00:00.000Z')).toBe(2);
  });

  it('does not count an undone change as unseen', () => {
    const changes = changesOf([
      entry({
        commit: 'ffff0000aaaa',
        subject: 'skill(people/abc): revert 1234abcd',
        actor: 'person:abc',
      }),
      entry({ commit: '1234abcd9999' }),
    ]);

    expect(unseenCount(changes, null)).toBe(0);
  });
});
