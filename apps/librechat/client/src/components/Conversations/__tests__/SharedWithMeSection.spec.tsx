import React from 'react';
import '@testing-library/jest-dom';
import { dataService } from 'librechat-data-provider';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SharedWithMeChat } from 'librechat-data-provider';
import SharedWithMeSection, { useSharedWithMe } from '../SharedWithMeSection';

const mockStartup = { sharedLinksEnabled: true };

let mockTakeable: Array<{ id: string; name: string }> | null = null;
const mockAsked = jest.fn();
const mockTake = jest.fn();
jest.mock('~/data-provider/Teams', () => ({
  useTakeableTeams: (_type: string, id: string, ask: boolean) => {
    if (ask) {
      mockAsked(id);
    }
    return {
      mayTake: mockTakeable != null,
      teams: ask ? (mockTakeable ?? []) : [],
      loading: false,
    };
  },
}));
jest.mock('~/components/Teams/TeamTakeOut', () => ({
  __esModule: true,
  default: ({ resourceId, team }: { resourceId: string; team: { id: string } | null }) => {
    if (team != null) {
      mockTake(resourceId, team.id);
    }
    return null;
  },
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getSharedWithMeChats: jest.fn() } };
});
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useSharedWithMeChatsQuery:
    jest.requireActual('~/data-provider/queries').useSharedWithMeChatsQuery,
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
  useLocalStorage: (_key: string, initial: unknown) =>
    jest.requireActual('react').useState(initial),
}));

const chat = (n: number, seen = false): SharedWithMeChat => ({
  shareId: `share-${n}`,
  title: `Plan ${n}`,
  sharedBy: { name: 'Ada' },
  sharedAt: '2026-12-27T10:00:00.000Z',
  linkId: `link-${n}`,
  seen,
});

const list = jest.mocked(dataService.getSharedWithMeChats);

function draw(chats: SharedWithMeChat[]) {
  list.mockResolvedValue({ chats });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toggleNav = jest.fn((afterSlide?: () => void) => afterSlide?.());
  const answers: boolean[] = [];
  function Column() {
    const shared = useSharedWithMe(true);
    answers.push(shared.isIn);
    return <SharedWithMeSection chats={shared.chats} toggleNav={toggleNav} />;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/c/new']}>
        <Column />
        <Routes>
          <Route path="/share/:shareId" element={<p data-testid="shared-copy" />} />
          <Route path="*" element={null} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, toggleNav, answers };
}

afterEach(() => {
  list.mockReset();
  mockStartup.sharedLinksEnabled = true;
  mockTakeable = null;
  mockTake.mockReset();
  mockAsked.mockReset();
});

describe('SharedWithMeSection', () => {
  it('draws nothing when nothing is shared with the person', async () => {
    const { container, answers } = draw([]);
    expect(answers[0]).toBe(false);

    await waitFor(() => expect(answers.at(-1)).toBe(true));
    await act(async () => {
      await list.mock.results[0].value;
    });

    expect(container).toBeEmptyDOMElement();
  });

  it('asks for nothing where sharing is off, and holds nothing up', async () => {
    mockStartup.sharedLinksEnabled = false;
    const { container, answers } = draw([chat(1)]);
    await act(async () => {});

    expect(list).not.toHaveBeenCalled();
    expect(answers.at(-1)).toBe(true);
    expect(container).toBeEmptyDOMElement();
  });

  it('clears the dot when a row is opened and opens the copy, closing the drawer', async () => {
    const { toggleNav } = draw([chat(1), chat(2, true)]);

    const row = await screen.findByRole('link', { name: /Plan 1/ });
    expect(screen.getAllByTestId('shared-chat-unread-dot')).toHaveLength(1);
    expect(row).toHaveAccessibleName('com_ui_shared_chat_by Plan 1 Ada, com_ui_unread');

    fireEvent.click(row);

    expect(await screen.findByTestId('shared-copy')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-chat-unread-dot')).not.toBeInTheDocument();
    expect(toggleNav).toHaveBeenCalledTimes(1);
  });

  it('shows the first few and the rest only when asked', async () => {
    draw(Array.from({ length: 12 }, (_, index) => chat(index + 1)));

    expect(await screen.findAllByRole('link')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_show_all' }));
    expect(screen.getAllByRole('link')).toHaveLength(12);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_show_less' }));
    expect(screen.getAllByRole('link')).toHaveLength(5);
  });

  it('offers a member the take-out of a chat from its row, and nothing where no team lets them', async () => {
    draw([chat(1)]);
    await screen.findByRole('link', { name: /Plan 1/ });
    expect(screen.queryByRole('button', { name: /com_ui_more_options/ })).not.toBeInTheDocument();

    cleanup();
    mockTakeable = [{ id: 'rebase', name: 'Rebase' }];
    draw([chat(2)]);
    const more = await screen.findByRole('button', { name: 'com_ui_more_options: Plan 2' });
    /* Nothing is asked about a row merely listed. */
    expect(mockAsked).not.toHaveBeenCalled();
    fireEvent.click(more);
    expect(mockAsked).toHaveBeenCalledWith('link-2');
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'com_audience_team_take_out Rebase' }),
    );

    expect(mockTake).toHaveBeenCalledWith('link-2', 'rebase');
  });
});
