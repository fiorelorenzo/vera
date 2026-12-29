/** TENANT-ONLY: projects listed under whose they are: the person's own, their teams', and those shared by name. */
import { renderHook } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import useProjectGroups from '../useProjectGroups';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider/Teams', () => {
  const list = { teams: [{ id: 'rebase', name: 'Rebase' }] };
  return { useTeams: () => list };
});

const project = (id: string, over: Partial<TChatProject> = {}) =>
  ({ _id: id, name: id, ...over }) as TChatProject;
const groupsOf = (projects: TChatProject[], grouped = true) =>
  renderHook(() => useProjectGroups(projects, grouped, 'com_ui_your_projects')).result.current.map(
    (group) => [group.label, group.projects.map((each) => each._id)],
  );

it('puts the person’s own first, then each team’s whoever owns it, then what names them', () => {
  expect(
    groupsOf([
      project('mine'),
      project('mine-given', { team: 'rebase' }),
      project('theirs-given', { team: 'rebase', access: 'viewer' }),
      project('named', { access: 'editor' }),
      /* A team the person is not in any more groups nothing. */
      project('left', { team: 'gone', access: 'viewer' }),
    ]),
  ).toEqual([
    ['com_ui_your_projects', ['mine']],
    ['Rebase', ['mine-given', 'theirs-given']],
    ['com_ui_projects_shared_with_me', ['named', 'left']],
  ]);
});

it('leaves the list as it was where the server says nothing is given to a team', () => {
  const projects = [project('mine'), project('named', { access: 'viewer' })];
  expect(groupsOf(projects, false)).toEqual([[undefined, ['mine', 'named']]]);
});

it('keeps the headings though nothing loaded yet is given to a team, so loading more lays nothing out anew', () => {
  expect(groupsOf([project('mine')])).toEqual([['com_ui_your_projects', ['mine']]]);
});
