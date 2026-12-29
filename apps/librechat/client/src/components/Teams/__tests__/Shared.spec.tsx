/** TENANT-ONLY: what a team was given, on its page, with the take-out for whoever may. */
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Team, TeamThing } from '~/data-provider/Teams';
import Shared from '../Shared';
import '@testing-library/jest-dom';

let mockThings: TeamThing[];
const mockTake = jest.fn();
const mockReturnsTo = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
}));
jest.mock('~/data-provider/Teams', () => ({
  useTeamThings: () => ({ data: mockThings, isError: false, refetch: jest.fn() }),
}));
jest.mock('../TeamTakeOut', () => ({
  __esModule: true,
  default: (props: {
    resourceType: string;
    resourceId: string;
    team: object | null;
    returnsTo?: string;
  }) => {
    if (props.team != null) {
      mockTake(props.resourceType, props.resourceId);
      mockReturnsTo(props.returnsTo);
    }
    return null;
  },
}));

const team = { id: 'rebase', name: 'Rebase' } as Team;
const thing = (over: Partial<TeamThing>): TeamThing => ({
  kind: 'project',
  id: 'p1',
  name: 'Site',
  path: '/projects/p1',
  from: 'Noa',
  mine: false,
  mayTake: false,
  ...over,
});
const draw = () => render(<Shared team={team} />, { wrapper: MemoryRouter });

beforeEach(() => mockTake.mockReset());

it('lists each thing with whose it is, and offers the take-out only where the person may', () => {
  mockThings = [
    thing({}),
    thing({ kind: 'chat', id: 'c1', name: 'Plan', mayTake: true, mine: true }),
  ];
  draw();
  expect(screen.getByRole('link', { name: 'Site' })).toHaveAttribute('href', '/projects/p1');
  expect(screen.getByText('com_teams_shared_project · com_teams_shared_from Noa')).toBeVisible();
  expect(screen.getByText('com_teams_shared_chat · com_teams_shared_mine')).toBeVisible();
  expect(screen.getAllByRole('button')).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options: Plan' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'com_audience_team_take_out Rebase' }));
  expect(mockTake).toHaveBeenCalledWith('sharedLink', 'c1');
});

it('says when nothing is shared with the team', () => {
  mockThings = [];
  draw();
  expect(screen.getByText('com_teams_shared_empty Rebase')).toBeInTheDocument();
});

it('names what an account cannot open without linking it', () => {
  mockThings = [thing({ path: undefined })];
  draw();
  expect(screen.getByText('Site')).toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('asks the take-out of an owned project with who the server says it goes back to', () => {
  mockThings = [thing({ mayTake: true, owned: true, returnsTo: 'Elio' })];
  draw();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options: Site' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'com_audience_team_take_out Rebase' }));
  expect(mockReturnsTo).toHaveBeenLastCalledWith('Elio');
});
