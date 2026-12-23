import { EMPTY_STAGED, buildRequest } from '../ops';
import {
  addProject,
  draftOf,
  idFor,
  minutesOf,
  publishing,
  stageCheck,
  stageCode,
  unsetCode,
} from '../code/model';

const config = {
  code: {
    projects: [
      { id: 'harbor-notes', installation: 'lin', repos: [{ repo: 'acme/a' }], credential: 'T' },
    ],
  },
};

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
