/**
 * A team's settings on the double of its routes: the roles table, deleting a role somebody holds, handing the team over when
 * the second step fails, and closing it.
 */
import React from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  ANNA,
  ELIO,
  MARTA,
  TEAM_ID,
  studioNove,
  createTeamsDouble,
} from '../../../../test/teamsDouble';
import type { DoubleSeed, TeamsDouble } from '../../../../test/teamsDouble';
import { renderTeams } from '../../../../test/teamsHarness';
import TeamPage from '../TeamPage';

let mockDouble: TeamsDouble;
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { doubleRequest } = require('../../../../test/teamsDouble');
  return {
    ...jest.requireActual('librechat-data-provider'),
    apiBaseUrl: () => '',
    request: doubleRequest(() => mockDouble),
  };
});
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { localizeEnglish } = require('../../../../test/teamsStrings');
  return { useLocalize: () => localizeEnglish, useDocumentTitle: () => undefined };
});
jest.mock('~/hooks/useLang', () => () => 'en');
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
  useMediaQuery: () => false,
}));

async function open(over: Partial<DoubleSeed> = {}) {
  mockDouble = createTeamsDouble({ me: ANNA, teams: [studioNove()], ...over });
  renderTeams(<TeamPage />, { at: `/teams/${TEAM_ID}?tab=settings`, path: '/teams/:teamId' });
  await screen.findByTestId('team-roles');
}

const press = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element);
  });
const cell = (role: string, permission: string) =>
  screen.getByRole('switch', { name: `${role}: ${permission}` });
const rolesOf = (userId: string) =>
  mockDouble.teams[0]?.people.find((person) => person.userId === userId)?.roles;

describe('the roles table', () => {
  it('is changed cell by cell, and never for the owner', async () => {
    await open();
    expect(screen.queryByRole('switch', { name: /^Owner:/ })).toBeNull();
    expect(cell('Member', 'Invite and remove people')).toHaveAttribute('aria-checked', 'false');
    await press(cell('Member', 'Invite and remove people'));
    await waitFor(() =>
      expect(cell('Member', 'Invite and remove people')).toHaveAttribute('aria-checked', 'true'),
    );
    expect(mockDouble.teams[0].roles.find((role) => role.key === 'member')?.can).toEqual([
      'content.add',
      'content.take',
      'members',
    ]);
  });

  it('offers no permission the person lacks', async () => {
    await open({ me: MARTA });
    /* The administrator lacks `close`: that row is read only, whatever the role. */
    expect(screen.queryByRole('switch', { name: 'Member: Close the team' })).toBeNull();
    expect(cell('Member', 'Make and give roles')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Close the team' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hand the team to someone else' })).toBeNull();
  });

  it('is read only, with no action at all, for who has no permission', async () => {
    await open({ me: ELIO });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New role' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Options of the role/ })).toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close the team' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hand the team to someone else' })).toBeNull();
    expect(screen.getByText('Studio Nove', { selector: 'dd' })).toBeInTheDocument();
  });

  it('refuses to delete a role a pending invitation gives, naming the address', async () => {
    const team = studioNove();
    team.people[2].roles = ['member'];
    team.invitations[0].roles = ['role-dev'];
    await open({ teams: [team] });
    await press(screen.getByRole('button', { name: 'Options of the role Sviluppo' }));
    await press(await screen.findByRole('menuitem', { name: 'Delete the role' }));
    const dialog = await screen.findByTestId('team-role-delete');
    expect(dialog).toHaveTextContent(
      'Cancel first the invitations that give it: nora@example.com.',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete the role' })).toBeDisabled();
  });

  it('refuses to delete a role somebody holds, naming who has to be moved', async () => {
    await open();
    await press(screen.getByRole('button', { name: 'Options of the role Sviluppo' }));
    await press(await screen.findByRole('menuitem', { name: 'Delete the role' }));
    const dialog = await screen.findByTestId('team-role-delete');
    expect(dialog).toHaveTextContent('First take this role away from: Elio Sala.');
    expect(within(dialog).getByRole('button', { name: 'Delete the role' })).toBeDisabled();
  });

  it('says in its own words a role the head still finds held', async () => {
    const team = studioNove();
    team.people[2].roles = ['member'];
    await open({ teams: [team] });
    mockDouble.fail('DELETE', /roles/, 409, 'role_held');
    await press(screen.getByRole('button', { name: 'Options of the role Sviluppo' }));
    await press(await screen.findByRole('menuitem', { name: 'Delete the role' }));
    const dialog = await screen.findByTestId('team-role-delete');
    await press(within(dialog).getByRole('button', { name: 'Delete the role' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Somebody still holds this role.',
    );
  });

  it.each([
    ['name_taken', 'A role with this name already exists.'],
    ['too_many', 'A team can have 20 roles of its own at most.'],
    ['built_in', 'A built-in role cannot be changed this way.'],
    ['beyond_own', 'This holds a permission you do not have.'],
  ])('keeps the new role form open and says %s', async (code, words) => {
    await open();
    mockDouble.fail('POST', /roles$/, 409, code);
    await press(screen.getByRole('button', { name: 'New role' }));
    const dialog = await screen.findByTestId('team-role-form');
    fireEvent.change(within(dialog).getByLabelText('Role name'), { target: { value: 'Sales' } });
    await press(within(dialog).getByRole('button', { name: 'Create the role' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
  });
});

describe('handing the team over', () => {
  async function handTo(name: string) {
    await press(screen.getByRole('button', { name: 'Hand the team to someone else' }));
    const dialog = await screen.findByTestId('team-hand-over');
    fireEvent.click(within(dialog).getByRole('radio', { name: new RegExp(name) }));
    await press(within(dialog).getByRole('button', { name: 'Hand it over' }));
    return dialog;
  }

  it('makes the other person owner first, then steps down to administrator', async () => {
    await open();
    await handTo('Elio Sala');
    await waitFor(() => expect(rolesOf(ANNA.userId)).toEqual(['administrator']));
    expect(rolesOf(ELIO.userId)).toEqual(['member', 'role-dev', 'owner']);
    const puts = mockDouble.calls.filter((call) => call.method === 'PUT');
    expect(puts.map((call) => call.path.split('/').pop())).toEqual([ELIO.userId, ANNA.userId]);
  });

  it('says there are two owners when the second step fails, and offers that step alone again', async () => {
    await open();
    mockDouble.fail('PUT', new RegExp(`members/${ANNA.userId}$`), 500, 'failed');
    const dialog = await handTo('Marta Riva');
    await waitFor(() => expect(dialog).toHaveTextContent('There are two owners.'));
    expect(rolesOf(ANNA.userId)).toEqual(['owner']);
    expect(rolesOf(MARTA.userId)).toContain('owner');
    await press(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(rolesOf(ANNA.userId)).toEqual(['administrator']));
    expect(mockDouble.calls.filter((call) => call.method === 'PUT')).toHaveLength(3);
  });

  it('changes nothing when the first step is refused', async () => {
    await open();
    mockDouble.fail('PUT', /members/, 403, 'not_permitted');
    const dialog = await handTo('Marta Riva');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Your role does not let you do this.',
    );
    expect(mockDouble.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
    expect(rolesOf(ANNA.userId)).toEqual(['owner']);
  });
});

describe('closing the team', () => {
  it('says who loses access and what becomes theirs, and asks the name typed', async () => {
    const team = studioNove();
    team.owns = [
      { kind: 'project', count: 4 },
      { kind: 'artifact', count: 1 },
      { kind: 'agent', count: 2 },
      { kind: 'connection', count: 1 },
      { kind: 'memory', count: 12 },
    ];
    await open({ teams: [team] });
    await press(screen.getByRole('button', { name: 'Close the team' }));
    const dialog = await screen.findByTestId('team-close');
    expect(dialog).toHaveTextContent('3 people lose access at once.');
    expect(dialog).toHaveTextContent('4 projects, 1 artifact, and 2 agents');
    expect(dialog).toHaveTextContent('Disconnected: 1 connected account.');
    expect(dialog).toHaveTextContent('Deleted: 12 shared memories.');
    const confirm = within(dialog).getByRole('button', { name: 'Close the team' });
    const name = within(dialog).getByLabelText('Type Studio Nove to confirm');
    fireEvent.change(name, { target: { value: 'studio nove' } });
    expect(confirm).toBeDisabled();
    fireEvent.change(name, { target: { value: 'Studio Nove' } });
    await press(confirm);
    await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/c/new'));
    expect(mockDouble.teams).toHaveLength(0);
  });

  it('says nothing of accounts or memory where the team has none', async () => {
    await open();
    await press(screen.getByRole('button', { name: 'Close the team' }));
    const dialog = await screen.findByTestId('team-close');
    expect(dialog).not.toHaveTextContent(/Disconnected|Deleted|become yours/);
  });

  it('asks for the new name when another owner has renamed the team meanwhile', async () => {
    await open();
    await press(screen.getByRole('button', { name: 'Close the team' }));
    const dialog = await screen.findByTestId('team-close');
    mockDouble.teams[0].name = 'Studio Dieci';
    fireEvent.change(within(dialog).getByLabelText('Type Studio Nove to confirm'), {
      target: { value: 'Studio Nove' },
    });
    await press(within(dialog).getByRole('button', { name: 'Close the team' }));
    expect(
      await within(dialog).findByLabelText('Type Studio Dieci to confirm'),
    ).toBeInTheDocument();
  });

  it.each([
    ['close_failed', 500, 'still open. Try again.'],
    ['name_mismatch', 400, "The name typed is not the team's name."],
  ])('stays open and says %s', async (code, status, words) => {
    await open();
    mockDouble.fail('POST', /close$/, status, code);
    await press(screen.getByRole('button', { name: 'Close the team' }));
    const dialog = await screen.findByTestId('team-close');
    fireEvent.change(within(dialog).getByLabelText('Type Studio Nove to confirm'), {
      target: { value: 'Studio Nove' },
    });
    await press(within(dialog).getByRole('button', { name: 'Close the team' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
    expect(screen.getByTestId('address')).toHaveTextContent(TEAM_ID);
  });
});
