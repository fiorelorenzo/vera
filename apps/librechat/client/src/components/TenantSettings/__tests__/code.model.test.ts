import { EMPTY_STAGED, buildRequest } from '../ops';
import {
  addProject,
  draftOf,
  idFor,
  minutesOf,
  publishing,
  memoryFits,
  stageCheck,
  stageCode,
  unsetCode,
  withMachineLimit,
} from '../code/model';

const config = {
  code: {
    projects: [
      { id: 'harbor-notes', installation: 'lin', repos: [{ repo: 'acme/a' }], credential: 'T' },
    ],
  },
};

describe('how many cards at once', () => {
  it('changes one machine’s number whatever the case of its name, and takes the list away with the last', () => {
    const one = withMachineLimit(undefined, 'Desk', 2);
    expect(one).toEqual([{ name: 'Desk', atOnce: 2 }]);
    expect(withMachineLimit(one, 'desk', 3)).toEqual([{ name: 'Desk', atOnce: 3 }]);
    expect(withMachineLimit(one, 'laptop', 1)).toHaveLength(2);
    expect(withMachineLimit(one, 'DESK', undefined)).toBeUndefined();
  });

  it('says how many a machine’s memory holds only where a project says what a card needs', () => {
    const project = config.code.projects[0];
    expect(memoryFits(16000, [{ ...project, memoryMb: 6000 }, project])).toEqual({
      fits: 2,
      needs: 6000,
    });
    expect(memoryFits(16000, [project])).toBeNull();
    expect(memoryFits(null, [{ ...project, memoryMb: 6000 }])).toBeNull();
  });
});

describe('the Code area’s staged changes', () => {
  it('keeps what was staged of one project when another is added, and writes the list once', () => {
    let staged = stageCode(EMPTY_STAGED, config, ['code', 'projects', 0, 'chrome'], true);
    staged = addProject(staged, config, {
      id: 'tide-table',
      installation: 'lin',
      repos: [{ repo: 'acme/b' }],
      credential: 'T',
    });
    staged = stageCode(staged, config, ['code', 'projects', 1, 'chrome'], true);
    expect(draftOf(config, staged).projects?.map(({ id, chrome }) => [id, chrome])).toEqual([
      ['harbor-notes', true],
      ['tide-table', true],
    ]);
    expect(buildRequest(staged, 'r').ops.map(({ path }) => path)).toEqual([['code', 'projects']]);
  });

  it('gives a new project an id no other has, and keeps what is not a time as typed', () => {
    expect(idFor('Harbor Notes!', ['harbor-notes'])).toBe('harbor-notes-2');
    expect([minutesOf('2 hours'), minutesOf('90'), minutesOf('soon')]).toEqual([120, 90, 'soon']);
  });

  it('says production is reached by itself only when the merge asks nobody either', () => {
    const production = { mode: 'auto' as const, trigger: 'workflow:deploy.yml' };
    const of = (merge: 'auto' | 'ask' | 'never') =>
      publishing({ ...config.code.projects[0], delivery: { merge, production } });
    expect([of('auto'), of('ask'), of('never')]).toEqual(['itself', 'after_merge', 'never']);
  });

  it('takes a check away with everything staged inside it, so it is not written back without its address', () => {
    const block = ['code', 'projects', 0, 'delivery', 'production', 'verify'];
    let staged = stageCode(EMPTY_STAGED, config, [...block, 'check'], 'https://example.com/up');
    staged = stageCode(staged, config, [...block, 'status'], 204);
    expect(buildRequest(unsetCode(staged, config, block), 'r').ops).toEqual([]);
  });

  it('brings the whole check back when a cleared address is typed again', () => {
    const verify = { check: 'https://example.com/up', status: 204 };
    const stored = {
      code: { projects: [{ ...config.code.projects[0], delivery: { production: { verify } } }] },
    };
    const block = ['code', 'projects', 0, 'delivery', 'production', 'verify'];
    const cleared = stageCheck(EMPTY_STAGED, stored, block, undefined);
    expect(stageCheck(cleared, stored, block, verify.check).edits).toEqual({});
    const other = stageCheck(cleared, stored, block, 'https://example.com/other');
    expect(draftOf(stored, other).projects?.[0].delivery?.production?.verify).toEqual({
      ...verify,
      check: 'https://example.com/other',
    });
  });
});
