import React from 'react';
import '@testing-library/jest-dom';
import { dataService } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SharedWithMeChat } from 'librechat-data-provider';
import SharedWithMeSection from '../SharedWithMeSection';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getSharedWithMeChats: jest.fn() } };
});
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: true } }),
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
  seen,
});

const list = jest.mocked(dataService.getSharedWithMeChats);

function draw(chats: SharedWithMeChat[]) {
  list.mockResolvedValue({ chats });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toggleNav = jest.fn((afterSlide?: () => void) => afterSlide?.());
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/c/new']}>
        <SharedWithMeSection toggleNav={toggleNav} isAuthenticated />
        <Routes>
          <Route path="/share/:shareId" element={<p data-testid="shared-copy" />} />
          <Route path="*" element={null} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, toggleNav };
}

afterEach(() => list.mockReset());

describe('SharedWithMeSection', () => {
  it('draws nothing when nothing is shared with the person', async () => {
    const { container } = draw([]);

    await waitFor(() => expect(list).toHaveBeenCalled());
    await act(async () => {
      await list.mock.results[0].value;
    });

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
});
