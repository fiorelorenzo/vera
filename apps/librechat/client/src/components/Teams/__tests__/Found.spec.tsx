/**
 * Where teams are found: the quiet line and the list beside one's own things, the offer in a share panel and the card of a
 * waiting invitation. Nothing where the installation has no teams, and the first screen never waits.
 */
import React from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, focusManager } from '@tanstack/react-query';
import { clearBootCopy, keepBootCopy, restoreBootCopy } from '~/components/Boot/bootCopy';
import { ANNA, TEAM_ID, studioNove, createTeamsDouble } from '../../../../test/teamsDouble';
import type { DoubleSeed, TeamsDouble } from '../../../../test/teamsDouble';
import { renderTeams } from '../../../../test/teamsHarness';
import { isFirstRead } from '~/components/Boot/useFirstBatch';
import { teamErrorKey } from '../model';
import en from '~/locales/en/translation.json';
import it_ from '~/locales/it/translation.json';
import TeamInvitations from '../TeamInvitations';
import TeamsNearby from '../TeamsNearby';
import TeamOffer from '../TeamOffer';

let mockDouble: TeamsDouble;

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
  return { useLocalize: () => localizeEnglish };
});
jest.mock('~/hooks/useLang', () => () => 'en');

const seed = (over: Partial<DoubleSeed> = {}): DoubleSeed => ({ me: ANNA, ...over });
const waiting = {
  id: 'inv-1',
  team: { id: TEAM_ID, name: 'Studio Nove' },
  people: 3,
  from: { name: 'Marta Riva', email: 'marta@example.com' },
  roles: [{ key: 'member', name: null }],
  endsAt: '2027-01-03T10:00:00.000Z',
};

function open(element: React.ReactElement, over: Partial<DoubleSeed> = {}) {
  mockDouble = createTeamsDouble(seed(over));
  return renderTeams(element);
}

const settled = (client: ReturnType<typeof open>['client']) =>
  waitFor(() => expect(client.isFetching()).toBe(0));

describe('beside one’s own things', () => {
  it.each([
    ['the installation has no teams', { off: true, mayMake: true }],
    ['the account is a guest’s', { guest: true, mayMake: true }],
    ['there is no team and none may be made', { mayMake: false }],
  ])('shows nothing where %s', async (_why, over) => {
    const { client } = open(
      <>
        <TeamsNearby />
        <TeamInvitations />
      </>,
      { ...over, waiting: [] },
    );
    await settled(client);
    expect(screen.queryByTestId('teams-nearby')).toBeNull();
    expect(screen.queryByTestId('team-invitations')).toBeNull();
  });

  it('shows nothing while the teams are being read, or when they cannot be', async () => {
    mockDouble = createTeamsDouble(seed({ mayMake: true }));
    mockDouble.fail('GET', /teams$/, 500, 'failed');
    const { client } = renderTeams(<TeamsNearby />);
    expect(screen.queryByTestId('teams-nearby')).toBeNull();
    await settled(client);
    expect(screen.queryByTestId('teams-nearby')).toBeNull();
  });

  it('asks once, however many places draw it, and asks nothing else where there are no teams', async () => {
    const { client } = open(
      <>
        <TeamsNearby />
        <TeamsNearby />
        <TeamInvitations />
      </>,
      { off: true },
    );
    await settled(client);
    expect(mockDouble.calls).toHaveLength(1);
  });

  it('asks an installation with no teams once, however often the window is looked at', async () => {
    const { client } = open(<TeamsNearby />, { off: true });
    await settled(client);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await settled(client);
    expect(mockDouble.calls).toHaveLength(1);
    focusManager.setFocused(undefined);
  });

  it('asks again on the next load an installation that had no teams, whatever the copy of the screen kept', async () => {
    const before = open(<TeamsNearby />, { off: true });
    const stop = keepBootCopy(before.client, ANNA.userId);
    await settled(before.client);
    stop();
    before.unmount();

    /* Teams are turned on, and the page is loaded again. */
    mockDouble = createTeamsDouble(seed({ mayMake: true }));
    const client = new QueryClient();
    restoreBootCopy(client, ANNA.userId);
    renderTeams(<TeamsNearby />, { client });

    expect(await screen.findByRole('button', { name: 'Create a team' })).toBeInTheDocument();
    expect(mockDouble.calls).toHaveLength(1);
    clearBootCopy();
  });

  it('never holds the first screen', async () => {
    open(<TeamsNearby />, { mayMake: true });
    mockDouble = createTeamsDouble(seed({ mayMake: true }));
    const { client } = renderTeams(<TeamsNearby />);
    expect(client.getQueryCache().getAll().filter(isFirstRead)).toEqual([]);
    await settled(client);
  });

  it('offers the first team in one line, asks its name and opens its page', async () => {
    open(<TeamsNearby />, { mayMake: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Create a team' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), {
      target: { value: '  Studio Nove ' },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create the team' }));
    });
    await waitFor(() => expect(mockDouble.teams).toHaveLength(1));
    expect(mockDouble.teams[0].name).toBe('Studio Nove');
    expect(screen.getByTestId('address')).toHaveTextContent(`/teams/${mockDouble.teams[0].id}`);
  });

  it.each([
    ['not_allowed', 403, 'You may not make a team here.'],
    ['one_team_only', 409, 'Here you can be in one team only'],
    ['invalid', 400, 'Something in what you entered is not accepted.'],
  ])('says %s in the dialog and keeps the name', async (code, status, words) => {
    open(<TeamsNearby />, { mayMake: true });
    mockDouble.fail('POST', /teams$/, status, code);
    fireEvent.click(await screen.findByRole('button', { name: 'Create a team' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Studio Nove' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create the team' }));
    });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(words);
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Studio Nove');
  });

  it('lists the teams by name after the first, with no way to make one for who may not', async () => {
    open(<TeamsNearby />, { teams: [studioNove()], mayMake: false });
    expect(await screen.findByRole('link', { name: /Studio Nove/ })).toHaveAttribute(
      'href',
      `/teams/${TEAM_ID}`,
    );
    expect(screen.queryByRole('button', { name: 'Create a team' })).toBeNull();
  });
});

describe('the offer in a share panel', () => {
  it('is made only before the first team, to who may make one', async () => {
    const offered = open(<TeamOffer />, { mayMake: true });
    expect(await screen.findByText('Working together often?')).toBeInTheDocument();
    offered.unmount();
    for (const over of [{ mayMake: false }, { mayMake: true, teams: [studioNove()] }]) {
      const { client, unmount } = open(<TeamOffer />, over);
      await settled(client);
      expect(screen.queryByTestId('team-offer')).toBeNull();
      unmount();
    }
  });
});

describe('making a team from the offer', () => {
  it('lands on the new team, although the list names it before the dialog has closed', async () => {
    open(<TeamOffer />, { mayMake: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Create a team' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Studio Nove' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create the team' }));
    });
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent(`/teams/${mockDouble.teams[0]?.id}`),
    );
  });
});

describe('an invitation that waits', () => {
  const answer = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    const dialog = await screen.findByTestId('team-invitation-dialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name }));
    });
    return dialog;
  };

  it('says what the team will see and what stays theirs, and opens the team once accepted', async () => {
    open(<TeamInvitations />, { waiting: [{ ...waiting }] });
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    const dialog = await screen.findByTestId('team-invitation-dialog');
    expect(dialog).toHaveTextContent('Marta Riva invites you to Studio Nove');
    expect(dialog).toHaveTextContent('3 people. You join as Member');
    expect(dialog).toHaveTextContent('What they will see of youYour name and address');
    expect(dialog).toHaveTextContent('What stays yours onlyChats, memory, files and accounts');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Accept' }));
    });
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent(`/teams/${TEAM_ID}`),
    );
    expect(screen.queryByTestId('team-invitations')).toBeNull();
  });

  it('goes away once declined', async () => {
    open(<TeamInvitations />, { waiting: [{ ...waiting }] });
    await answer('No, thanks');
    await waitFor(() => expect(screen.queryByTestId('team-invitations')).toBeNull());
    expect(screen.queryByTestId('team-invitation-dialog')).toBeNull();
    expect(mockDouble.teams).toHaveLength(0);
  });

  it('says an ended invitation is over and offers no answer', async () => {
    open(<TeamInvitations />, { waiting: [{ ...waiting }] });
    mockDouble.fail('POST', /accept$/, 410, 'ended');
    const dialog = await answer('Accept');
    await waitFor(() => expect(dialog).toHaveTextContent('This invitation is no longer valid.'));
    expect(within(dialog).queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('says that one team only is possible here', async () => {
    open(<TeamInvitations />, { waiting: [{ ...waiting }] });
    mockDouble.fail('POST', /accept$/, 409, 'one_team_only');
    const dialog = await answer('Accept');
    await waitFor(() => expect(dialog).toHaveTextContent('Here you can be in one team only'));
  });
});

it('has a sentence of its own for every code of the routes, in both languages', () => {
  const codes = [
    ...['not_found', 'invalid', 'failed', 'not_allowed', 'one_team_only', 'not_permitted'],
    ...['beyond_own', 'home_team', 'name_mismatch', 'close_failed', 'name_taken', 'too_many'],
    ...['built_in', 'role_held', 'last_owner', 'unknown_role', 'invite_not_allowed'],
    ...['already_member', 'mail_off', 'rate', 'ended'],
  ];
  const keys = codes.map((code) => teamErrorKey({ response: { data: { code } } }));
  for (const table of [en, it_] as Array<Record<string, string>>) {
    expect(new Set(keys.map((key) => table[key])).size).toBe(codes.length);
    expect(keys.filter((key) => !table[key])).toEqual([]);
  }
});
