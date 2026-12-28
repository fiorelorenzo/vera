/**
 * A team's page on the double of its routes: who is offered what, inviting one address after another, and what each refusal
 * says.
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
import { teamsApi } from '~/data-provider/Teams';
import TeamPage from '../TeamPage';

let mockDouble: TeamsDouble;
let mockPhone = false;
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { doubleRequest: asRequest } = require('../../../../test/teamsDouble');
  return {
    ...jest.requireActual('librechat-data-provider'),
    apiBaseUrl: () => '',
    request: asRequest(() => mockDouble),
  };
});
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { localizeEnglish } = require('../../../../test/teamsStrings');
  return { useLocalize: () => localizeEnglish, useDocumentTitle: () => undefined };
});
jest.mock('~/hooks/useLang', () => () => 'en');
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { settingsAccess: { read: true } } }),
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
  useMediaQuery: () => mockPhone,
}));

const seed = (over: Partial<DoubleSeed> = {}): DoubleSeed => ({
  me: ANNA,
  mayMake: true,
  teams: [studioNove()],
  ...over,
});

function open(over: Partial<DoubleSeed> = {}, at = `/teams/${TEAM_ID}`) {
  mockDouble = createTeamsDouble(seed(over));
  return renderTeams(<TeamPage />, { at, path: '/teams/:teamId' });
}

const posts = () =>
  mockDouble.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/invitations'));
const addresses = () => screen.getByLabelText('Addresses to invite');
const invite = async (text: string) => {
  fireEvent.change(await screen.findByLabelText('Addresses to invite'), {
    target: { value: text },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Invite' }));
  });
};
const outcome = () => screen.getByTestId('team-invite-outcome');
const row = (userId: string) => screen.getByTestId(`team-person-${userId}`);

beforeEach(() => {
  mockPhone = false;
});

describe('a team the person owns', () => {
  it('lists people and pending invitations in one table, with the invite field and what may be done', async () => {
    open();
    const table = await screen.findByTestId('team-people');
    expect(within(table).getByText('nora@example.com')).toBeInTheDocument();
    expect(within(table).getByText('Invited by Marta Riva')).toBeInTheDocument();
    expect(within(table).getByText(/^Ends on .*3/)).toBeInTheDocument();
    /* The last owner is told to hand over or close, and is offered no way out. */
    expect(
      within(row(ANNA.userId)).getByText('Hand over or close the team to leave'),
    ).toBeVisible();
    expect(within(row(ANNA.userId)).queryByRole('button', { name: 'Leave the team' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Take the role .* from You$/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove Marta Riva' })).toBeInTheDocument();
    expect(
      screen.getByText('3 people, you are its owner', { selector: 'span' }),
    ).toBeInTheDocument();
    expect(addresses()).toBeInTheDocument();
  });

  it("never takes the owner's role off the last owner, whatever else they hold", async () => {
    const team = studioNove();
    team.people[0].roles = ['owner', 'member'];
    open({ teams: [team] });
    await screen.findByTestId('team-people');
    expect(
      screen.getByRole('button', { name: 'Take the role Member away from You' }),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Take the role Owner away from You' })).toBeNull();
  });

  it('keeps the controls while a change is on its way, and then moves the focus to the row', async () => {
    open();
    await screen.findByTestId('team-people');
    const take = screen.getByRole('button', { name: 'Take the role Sviluppo away from Elio Sala' });
    const add = screen.getByRole('button', { name: 'Add a role to Marta Riva' });
    /* The change is held on its way until the screen has been looked at. */
    const original = teamsApi.setRoles;
    let release = () => {};
    const held = jest.spyOn(teamsApi, 'setRoles').mockImplementation(
      (...args) =>
        new Promise((resolve) => {
          release = () => resolve(original(...args));
        }),
    );
    take.focus();
    await act(async () => {
      fireEvent.click(take);
    });
    /* The control goes with the role, so the focus is on the row at the press, before any answer. */
    const name = within(row(ELIO.userId)).getByText('Elio Sala');
    expect(name).toHaveFocus();
    /* Still there, marked as waiting; a second press does nothing. */
    await waitFor(() => expect(take).toHaveAttribute('aria-disabled', 'true'));
    expect(add).toHaveAttribute('aria-disabled', 'true');
    await act(async () => {
      fireEvent.click(take);
    });
    expect(held).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(take).not.toBeInTheDocument());
    expect(name).toHaveFocus();
    held.mockRestore();
  });

  it('adds and removes a role in place', async () => {
    open();
    await screen.findByTestId('team-people');
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Take the role Sviluppo away from Elio Sala' }),
      );
    });
    await waitFor(() =>
      expect(mockDouble.teams[0].people.find((p) => p.userId === ELIO.userId)?.roles).toEqual([
        'member',
      ]),
    );
    /* The only role left cannot be taken off. */
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Take the role Member away from Elio Sala' }),
      ).toBeNull(),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add a role to Elio Sala' }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Administrator' }));
    });
    await waitFor(() =>
      expect(mockDouble.teams[0].people.find((p) => p.userId === ELIO.userId)?.roles).toEqual([
        'member',
        'administrator',
      ]),
    );
  });

  it('removes somebody only after saying what they lose and what stays theirs', async () => {
    open();
    await screen.findByTestId('team-people');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Marta Riva' }));
    const dialog = await screen.findByTestId('team-person-confirm');
    expect(dialog).toHaveTextContent('loses access to Studio Nove at once');
    expect(dialog).toHaveTextContent('Their chats, memory, files and connected accounts stay');
    expect(mockDouble.teams[0].people).toHaveLength(3);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    });
    await waitFor(() => expect(mockDouble.teams[0].people).toHaveLength(2));
  });

  it('gives the list’s title the focus as an invitation is cancelled, before any answer', async () => {
    open();
    await screen.findByTestId('team-people');
    const held = jest
      .spyOn(teamsApi, 'cancelInvite')
      .mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Cancel the invitation to nora@example.com' }),
      );
    });
    expect(screen.getByRole('heading', { name: 'People' })).toHaveFocus();
    held.mockRestore();
  });

  it('cancels an invitation and sends one again with its roles', async () => {
    open();
    await screen.findByTestId('team-people');
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Send the invitation to nora@example.com again' }),
      );
    });
    await waitFor(() => expect(outcome()).toHaveTextContent('Invitation sent.'));
    expect(posts()[0].body).toEqual({ email: 'nora@example.com', roles: ['member'] });
    /* Sending again leaves the field as it was. */
    expect(addresses()).toHaveValue('');
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Cancel the invitation to nora@example.com' }),
      );
    });
    await waitFor(() => expect(mockDouble.teams[0].invitations).toHaveLength(0));
  });
});

describe('a plain member', () => {
  it('sees the list and the roles read only, with the way out and nothing else', async () => {
    open({ me: ELIO });
    await screen.findByTestId('team-people');
    expect(screen.queryByLabelText('Addresses to invite')).toBeNull();
    expect(screen.queryByText('nora@example.com')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Add a role/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Take the role/ })).toBeNull();
    expect(within(row(ELIO.userId)).getByRole('button', { name: 'Leave the team' })).toBeEnabled();
  });

  it('leaves after a confirmation and lands on a new chat', async () => {
    open({ me: ELIO });
    await screen.findByTestId('team-people');
    fireEvent.click(screen.getByRole('button', { name: 'Leave the team' }));
    const dialog = await screen.findByTestId('team-person-confirm');
    expect(dialog).toHaveTextContent('Your chats, memory, files and connected accounts stay yours');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Leave the team' }));
    });
    await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/c/new'));
    expect(mockDouble.teams[0].people.map((p) => p.userId)).not.toContain(ELIO.userId);
  });
});

it('touches nobody who holds a permission the person lacks', async () => {
  open({ me: MARTA });
  await screen.findByTestId('team-people');
  /* Marta administers: the owner holds `close`, which she does not. */
  expect(screen.queryByRole('button', { name: 'Remove Anna Ferri' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add a role to Anna Ferri' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove Elio Sala' })).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add a role to Elio Sala' }));
  });
  expect(await screen.findByRole('menuitem', { name: 'Administrator' })).toBeInTheDocument();
  expect(screen.queryByRole('menuitem', { name: 'Owner' })).toBeNull();
});

describe('inviting', () => {
  it('sends the addresses one after the other and lets each answer for itself', async () => {
    open();
    await screen.findByTestId('team-people');
    mockDouble.fail('POST', /invitations$/, 403, 'invite_not_allowed');
    await invite('pia@example.com, marta@example.com; luca@example.com nothing');
    await waitFor(() => expect(outcome()).toHaveTextContent('Not an address.'));
    expect(outcome()).toHaveTextContent('pia@example.com You may not invite people here.');
    expect(outcome()).toHaveTextContent('marta@example.com Already in the team.');
    expect(outcome()).toHaveTextContent('luca@example.com Invitation sent.');
    expect(posts().map((call) => (call.body as { email: string }).email)).toEqual([
      'pia@example.com',
      'marta@example.com',
      'luca@example.com',
    ]);
    /* What could still be sent after a correction stays; who is in already does not. */
    expect(addresses()).toHaveValue('pia@example.com, nothing');
  });

  it('says that no mail can leave', async () => {
    open({ mail: false });
    await screen.findByTestId('team-people');
    await invite('pia@example.com');
    await waitFor(() => expect(outcome()).toHaveTextContent('Mail is not set up here'));
  });

  it('says the same for every address where only accounts may be invited', async () => {
    open({ mayInvite: 'accounts' });
    await screen.findByTestId('team-people');
    expect(
      screen.getByText('They get the invitation if they have an account here.'),
    ).toBeInTheDocument();
    await invite('has-account@example.com, has-none@example.com');
    await waitFor(() => expect(mockDouble.teams[0].invitations).toHaveLength(3));
    const said = 'If they have an account here, they get the invitation.';
    await waitFor(() => expect(outcome()).toHaveTextContent(`has-none@example.com ${said}`));
    expect(outcome()).toHaveTextContent(`has-account@example.com ${said}`);
    expect(await screen.findByText('has-none@example.com', { selector: 'p' })).toBeVisible();
    expect(screen.getByText('has-account@example.com', { selector: 'p' })).toBeVisible();
  });

  it('is not offered where the installation lets the person invite nobody', async () => {
    open({ mayInvite: 'nobody' });
    await screen.findByTestId('team-people');
    expect(screen.queryByLabelText('Addresses to invite')).toBeNull();
    expect(screen.queryByRole('button', { name: /again$/ })).toBeNull();
    /* Cancelling needs only the team's permission. */
    expect(
      screen.getByRole('button', { name: 'Cancel the invitation to nora@example.com' }),
    ).toBeInTheDocument();
  });

  it('waits a short Retry-After itself, says so and goes on', async () => {
    jest.useFakeTimers();
    try {
      open();
      await screen.findByTestId('team-people');
      mockDouble.fail('POST', /invitations$/, 429, 'rate', { retryAfter: 12 });
      await invite('pia@example.com, luca@example.com');
      expect(outcome()).toHaveTextContent('going on in 12 seconds');
      expect(posts()).toHaveLength(1);
      await act(async () => {
        jest.advanceTimersByTime(12_000);
      });
      await waitFor(() => expect(posts()).toHaveLength(3));
      await waitFor(() => expect(outcome()).toHaveTextContent('luca@example.com Invitation sent.'));
      expect(outcome()).not.toHaveTextContent('going on in');
      expect(addresses()).toHaveValue('');
    } finally {
      jest.useRealTimers();
    }
  });

  it("goes through the head's limit: a burst of ten, then a wait each, then the hour's twenty", async () => {
    jest.useFakeTimers();
    try {
      open();
      await screen.findByTestId('team-people');
      const emails = Array.from({ length: 22 }, (_, n) => `p${n}@example.com`);
      await invite(emails.join(', '));
      await waitFor(() => expect(outcome()).toHaveTextContent('going on in 12 seconds'));
      /* Ten at once and the refused eleventh. */
      expect(posts()).toHaveLength(11);
      for (let waits = 0; waits < 10; waits += 1) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(12_000);
        });
      }
      await waitFor(() => expect(outcome()).toHaveTextContent('Try again after'));
      expect(mockDouble.teams[0].invitations).toHaveLength(21);
      expect(addresses()).toHaveValue('p20@example.com, p21@example.com');
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops at a long Retry-After, keeps what was not sent and says when to try again', async () => {
    open();
    await screen.findByTestId('team-people');
    const emails = Array.from({ length: 12 }, (_, n) => `p${n}@example.com`);
    mockDouble.fail('POST', /invitations$/, 429, 'rate', { retryAfter: 1800 });
    await invite(emails.join(', '));
    await waitFor(() => expect(outcome()).toHaveTextContent('Try again after'));
    expect(outcome()).toHaveTextContent('The addresses not sent are still in the field.');
    expect(posts()).toHaveLength(1);
    expect(addresses()).toHaveValue(emails.join(', '));
  });
});

it.each([
  ['not_permitted', 403, 'Your role does not let you do this.'],
  ['beyond_own', 403, 'This holds a permission you do not have.'],
  ['last_owner', 409, 'A team needs an owner. Hand it over or close it first.'],
  ['unknown_role', 409, 'That role no longer exists.'],
  ['home_team', 409, "This is the installation's own team"],
  ['failed', 500, 'It did not work. Try again in a moment.'],
])('says a refused role change (%s) in words of its own', async (code, status, words) => {
  open();
  await screen.findByTestId('team-people');
  mockDouble.fail('PUT', /members/, status, code);
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: 'Take the role Sviluppo away from Elio Sala' }),
    );
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(words);
});

it("shows the installation's own team read only, with the way to Settings", async () => {
  open({ teams: [{ ...studioNove(), kind: 'home' }] });
  await screen.findByTestId('team-people');
  expect(screen.getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
    'href',
    '/settings?area=people',
  );
  expect(
    screen.queryByRole('button', { name: /^(Remove|Leave|Add a role|Take the role)/ }),
  ).toBeNull();
  expect(screen.queryByLabelText('Addresses to invite')).toBeNull();
  expect(screen.queryByText('Actions')).toBeNull();
  expect(screen.queryByText(/Your roles|^Roles in/)).toBeNull();
});

it('says in one line that a team is gone, and leads back, having asked for it once', async () => {
  open({ teams: [] });
  expect(
    await screen.findByText('This team is no longer there, or you are no longer in it.'),
  ).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to chats' })).toHaveAttribute('href', '/c/new');
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 300)));
  const reads = (path: string) => mockDouble.calls.filter((call) => call.path === path).length;
  expect(reads(`/api/tenant/teams/${TEAM_ID}`)).toBe(1);
  /* The list once as the page opens and once because a team in it may be gone. */
  expect(reads('/api/tenant/teams')).toBeLessThanOrEqual(2);
  expect(screen.getByText(/no longer there/)).toBeInTheDocument();
});

it('asks for nothing at an address that names no team', async () => {
  open({}, '/teams/invitations');
  expect(await screen.findByText(/no longer there/)).toBeInTheDocument();
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  expect(mockDouble.calls.map((call) => call.path)).not.toContain('/api/tenant/teams/invitations');
});

it('is no page at all where the installation has no teams', async () => {
  open({ off: true });
  expect(await screen.findByTestId('not-found')).toBeInTheDocument();
});

it('gives a phone one row per person, opening what can be done', async () => {
  mockPhone = true;
  open();
  await screen.findByTestId('team-people');
  /* The field waits behind a button. */
  expect(screen.queryByLabelText('Addresses to invite')).toBeNull();
  fireEvent.click(screen.getByTestId(`team-person-${ELIO.userId}`));
  const dialog = await screen.findByTestId('team-row-dialog');
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Sviluppo' }));
  });
  await waitFor(() =>
    expect(mockDouble.teams[0].people.find((p) => p.userId === ELIO.userId)?.roles).toEqual([
      'member',
    ]),
  );
});
