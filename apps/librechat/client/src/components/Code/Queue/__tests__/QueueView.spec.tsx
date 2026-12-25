import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys, request } from 'librechat-data-provider';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { CodeQueueView, QueuedCard, WorkingCard } from '~/hooks/useCodeQueue';
import { AuthContext } from '~/hooks/AuthContext';
import useQueueEntry from '../useQueueEntry';
import QueueView from '../QueueView';

jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);

const queued = (card: string, over: Partial<QueuedCard> = {}): QueuedCard => ({
  key: `lin:${card}`,
  card,
  title: `Title of ${card}`,
  project: 'app',
  person: 'ada@example.com',
  priority: 2,
  reasons: [],
  ...over,
});
const working = (card: string, over: Partial<WorkingCard> = {}): WorkingCard => ({
  key: `lin:${card}`,
  card,
  title: `Title of ${card}`,
  project: 'app',
  person: 'ada@example.com',
  stage: 'running',
  machine: 'laptop',
  ...over,
});

let served: CodeQueueView;
let down: boolean;
let posted: [string, unknown][];
let asks: object[];
/** What the service does with a "do this first". */
let onFirst: (body: { card: string; on: boolean }) => void;

const view = (over: Partial<CodeQueueView> = {}): CodeQueueView => ({
  queue: [],
  working: [],
  atOnce: { held: 0, limit: 2 },
  all: false,
  canSetLimit: false,
  ...over,
});

beforeEach(() => {
  served = view();
  down = false;
  posted = [];
  asks = [];
  onFirst = () => {};
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const reply = (body: object, status = 200) =>
      ({ status, ok: status < 400, json: async () => body }) as never;
    if (url === '/api/tenant/asks') {
      return reply({ asks });
    }
    if (url === '/api/tenant/code/queue') {
      return down ? reply({ code: 'CODE_UNAVAILABLE' }, 502) : reply(served);
    }
    const body = JSON.parse(init?.body as string);
    posted.push([url, body]);
    if (url === '/api/tenant/code/queue/first') {
      onFirst(body);
      return reply({ first: body.on });
    }
    if (url === '/api/tenant/code/queue/link') {
      return reply({ url: 'https://tracker.example/APP-1' });
    }
    return reply({ ok: true });
  }) as never;
});

afterEach(cleanup);

function codeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], {
    codeEnabled: true,
    escalationEnabled: true,
  });
  return client;
}

/** Focus as a click or a tap leaves it in a browser, which jsdom cannot tell from the keyboard's. */
const clickFocus = (element: HTMLElement) => {
  const matches = element.matches.bind(element);
  jest
    .spyOn(element, 'matches')
    .mockImplementation((selector) => selector !== ':focus-visible' && matches(selector));
  act(() => element.focus());
};

function show() {
  const client = codeClient();
  render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContext.Provider value={{ token: 't', user: { email: 'ada@example.com' } } as never}>
            <QueueView />
          </AuthContext.Provider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return {
    client,
    /** What the next look brings, as the five seconds would. */
    update: async (next: CodeQueueView) => {
      served = next;
      await act(() => client.refetchQueries(['codeQueue']));
    },
  };
}

const group = (name: string) => screen.getByRole('region', { name });
const titles = (name: string) =>
  Array.from(group(name).querySelectorAll('li[data-card]'), (card) =>
    card.getAttribute('data-card')?.replace('lin:', ''),
  );
const lineOf = (card: string) =>
  document.querySelector(`[data-card="lin:${card}"]`)?.textContent ?? '';

describe('the queue of Vera Code', () => {
  it('puts each card in its group and says why, an unknown reason as a neutral one', async () => {
    served = view({
      atOnce: { held: 1, limit: 2 },
      working: [
        working('APP-1', { taken: 'ready' }),
        working('APP-2', { stage: 'merge', machine: undefined, gate: 'g2' }),
      ],
      queue: [
        queued('APP-3', {
          first: true,
          priority: 3,
          raisedBy: 'APP-9',
          reasons: [{ code: 'total-limit', limit: 2 }],
        }),
        queued('APP-4', { priority: 0, reasons: [{ code: 'total-limit' }] }),
        queued('APP-5', { reasons: [{ code: 'blocked', by: ['APP-3', 'APP-99'] }] }),
        queued('APP-6', { reasons: [{ code: 'something-new' }] }),
        queued('APP-7', {
          person: 'bo@example.com',
          reasons: [{ code: 'unable', lacks: [{ machine: 'laptop', what: 'browser' }] }],
        }),
      ],
    });
    show();
    await screen.findByText('Title of APP-1');
    expect(screen.getByRole('heading', { level: 1, name: 'Vera Code' })).toBeInTheDocument();
    expect(titles('In progress')).toEqual(['APP-1']);
    expect(titles('Next')).toEqual(['APP-3', 'APP-4']);
    expect(titles('Waiting')).toEqual(['APP-2', 'APP-5', 'APP-6', 'APP-7']);
    expect(lineOf('APP-1')).toContain('Working on laptop · Vera took it by herself');
    expect(lineOf('APP-2')).toContain('Waits for an answer · Merging the work');
    expect(lineOf('APP-3')).toContain(
      'Put first · Medium priority · Blocks APP-9, so takes its priority · Starts at the first free place',
    );
    /* Every card waits for a place: only the next says it. */
    expect(lineOf('APP-4')).not.toContain('first free place');
    expect(lineOf('APP-4')).toContain('No priority');
    expect(lineOf('APP-5')).toContain('Waits for "Title of APP-3", APP-99 to be finished');
    expect(lineOf('APP-6')).toContain('Cannot start yet');
    expect(lineOf('APP-6')).not.toContain('something-new');
    expect(lineOf('APP-7')).toContain('laptop has no browser · Card of bo@example.com');
    expect(screen.getByText('1 of 2 places taken')).toBeInTheDocument();
    /* Who may not write settings reads the number. */
    expect(screen.queryByRole('button', { name: 'One more at once' })).toBeNull();
    expect(screen.getByTestId('queue-limit')).toHaveTextContent('2');
  });

  it('puts a card first and takes that back, moving it at once although the keyboard is on it', async () => {
    served = view({ queue: [queued('APP-1'), queued('APP-2')] });
    onFirst = ({ card, on }) => {
      const [a, b] = [queued('APP-1'), queued('APP-2', { first: on })];
      served = view({ queue: card === 'lin:APP-2' && on ? [b, a] : [a, b] });
    };
    show();
    const first = await screen.findByRole('button', { name: 'Do this first: Title of APP-2' });
    expect(screen.queryByRole('button', { name: /Do this first: Title of APP-1/ })).toBeNull();
    first.focus();
    await act(async () => {
      fireEvent.click(first);
    });
    expect(posted[0]).toEqual(['/api/tenant/code/queue/first', { card: 'lin:APP-2', on: true }]);
    await waitFor(() => expect(titles('Next')).toEqual(['APP-2', 'APP-1']));
    const back = screen.getByRole('button', { name: 'Take off the top: Title of APP-2' });
    expect(back).toHaveFocus();
    expect(screen.getByTestId('queue-said')).toHaveTextContent('Title of APP-2 is next.');
    await act(async () => {
      fireEvent.click(back);
    });
    expect(posted[1]).toEqual(['/api/tenant/code/queue/first', { card: 'lin:APP-2', on: false }]);
    await waitFor(() => expect(titles('Next')).toEqual(['APP-1', 'APP-2']));
  });

  it('follows the service, but keeps every card in its place while the pointer or the keyboard is on one', async () => {
    served = view({ queue: [queued('APP-1'), queued('APP-2')] });
    const { update } = show();
    await screen.findByText('Title of APP-1');
    const said = screen.getByTestId('queue-said');
    expect(said).toHaveTextContent('');

    fireEvent.pointerOver(screen.getByText('Title of APP-2'));
    await update(
      view({
        working: [working('APP-1')],
        queue: [queued('APP-3'), queued('APP-2', { priority: 1 })],
      }),
    );
    expect(titles('Next')).toEqual(['APP-1', 'APP-2']);
    expect(titles('In progress')).toEqual([]);
    /* What a card says is current even where its place is not. */
    await waitFor(() => expect(lineOf('APP-2')).toContain('Urgent priority'));
    expect(said).toHaveTextContent('');

    fireEvent.pointerLeave(screen.getByText('Title of APP-2').closest('li')!.closest('div')!);
    await waitFor(() => expect(titles('Next')).toEqual(['APP-3', 'APP-2']));
    expect(titles('In progress')).toEqual(['APP-1']);
    expect(said).toHaveTextContent('Now working on Title of APP-1. Title of APP-3 joined');

    const line = screen.getByRole('button', { name: /Title of APP-2/, expanded: false });
    act(() => line.focus());
    await update(view({ queue: [queued('APP-2')] }));
    expect(titles('Next')).toEqual(['APP-3', 'APP-2']);
    act(() => line.blur());
    await waitFor(() => expect(titles('Next')).toEqual(['APP-2']));
  });

  it('is not held by the focus a click or a tap leaves behind, before or after "Do this first"', async () => {
    served = view({ queue: [queued('APP-1'), queued('APP-2')] });
    onFirst = () => {
      served = view({ queue: [queued('APP-2', { first: true }), queued('APP-1')] });
    };
    const { update } = show();
    const line = await screen.findByRole('button', { name: /Title of APP-1/, expanded: false });
    clickFocus(line);
    await update(view({ queue: [queued('APP-2'), queued('APP-1')] }));
    await waitFor(() => expect(titles('Next')).toEqual(['APP-2', 'APP-1']));

    await update(view({ queue: [queued('APP-1'), queued('APP-2')] }));
    const first = await screen.findByRole('button', { name: 'Do this first: Title of APP-2' });
    fireEvent.pointerOver(first);
    clickFocus(first);
    await act(async () => {
      fireEvent.click(first, { detail: 1 });
    });
    await waitFor(() => expect(titles('Next')).toEqual(['APP-2', 'APP-1']));
    await update(view({ queue: [queued('APP-1'), queued('APP-2')] }));
    await waitFor(() => expect(titles('Next')).toEqual(['APP-1', 'APP-2']));
  });

  it('takes "Do this first" away from a card that started while it kept its place', async () => {
    served = view({ queue: [queued('APP-1'), queued('APP-2')] });
    const { update } = show();
    const first = await screen.findByRole('button', { name: 'Do this first: Title of APP-2' });
    act(() => first.focus());
    await update(view({ working: [working('APP-2')], queue: [queued('APP-1')] }));
    expect(titles('Next')).toEqual(['APP-1', 'APP-2']);
    await waitFor(() => expect(first).toBeDisabled());
    expect(first).toHaveClass('invisible');
    expect(
      screen.getByRole('button', { name: /Title of APP-2.*APP-2/, expanded: false }),
    ).toHaveFocus();
  });

  it('shows the service as down, and offers no sidebar entry, for the answer of an older service', async () => {
    served = { queue: [] } as never;
    show();
    expect(await screen.findByText('Vera Code is not answering')).toBeInTheDocument();
    cleanup();
    const client = codeClient();
    const { result } = renderHook(() => useQueueEntry(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <AuthContext.Provider value={{ token: 't' } as never}>{children}</AuthContext.Provider>
        </QueryClientProvider>
      ),
    });
    await waitFor(() => expect(client.getQueryState(['codeQueue'])?.status).toBe('error'));
    expect(result.current).toBe(false);
  });

  it('asks again by itself while the tab is visible, and nothing in a hidden one', async () => {
    jest.useFakeTimers();
    const reads = () =>
      (global.fetch as jest.Mock).mock.calls.filter(([url]) => url === '/api/tenant/code/queue')
        .length;
    served = view({ queue: [queued('APP-1')] });
    show();
    await screen.findByText('Title of APP-1');
    served = view({ queue: [queued('APP-1'), queued('APP-2')] });
    await act(() => jest.advanceTimersByTimeAsync(5000));
    expect(titles('Next')).toEqual(['APP-1', 'APP-2']);

    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = reads();
    await act(() => jest.advanceTimersByTimeAsync(20_000));
    expect(reads()).toBe(before);
    visibility.mockRestore();
    jest.useRealTimers();
  });

  it('opens a card to its links and to the question it waits on, answered there', async () => {
    served = view({
      working: [
        working('APP-1', { gate: 'g1', pr: 'https://github.com/acme/app/pull/4' }),
        working('APP-2', { gate: 'g2', person: 'bo@example.com' }),
      ],
    });
    asks = [
      {
        id: 'g1',
        kind: 'gate',
        status: 'pending',
        createdAt: '2026-12-01T10:00:00Z',
        question: 'Euro only?',
        options: ['Euro', 'Both'],
        profile: null,
        run: null,
      },
    ];
    show();
    await waitFor(() => expect(lineOf('APP-1')).toContain('Waits for your answer'));
    fireEvent.click(screen.getByRole('button', { name: /Title of APP-1/, expanded: false }));
    const card = within(document.querySelector<HTMLElement>('[data-card="lin:APP-1"]')!);
    expect(await card.findByRole('link', { name: 'Open card' })).toHaveAttribute(
      'href',
      'https://tracker.example/APP-1',
    );
    expect(card.getByRole('link', { name: 'Open the pull request' })).toHaveAttribute(
      'href',
      'https://github.com/acme/app/pull/4',
    );
    await act(async () => {
      fireEvent.click(card.getByRole('button', { name: 'Both' }));
    });
    expect(posted.at(-1)).toEqual([
      '/api/tenant/asks/g1/answer',
      expect.objectContaining({ content: { answer: 'Both' } }),
    ]);
    /* A question of somebody else is only said to be out. */
    fireEvent.click(screen.getByRole('button', { name: /Title of APP-2/, expanded: false }));
    expect(screen.getByText('The question went to somebody else.')).toBeInTheDocument();
  });

  it('changes the most cards at once through the settings change, and holds the number until it applies', async () => {
    served = view({ canSetLimit: true, queue: [queued('APP-1')] });
    jest
      .spyOn(request, 'get')
      .mockImplementation(async (url: string) =>
        url.endsWith('/state') ? { revision: 'r7' } : { id: 'j1', status: 'running', message: '' },
      );
    const post = jest.spyOn(request, 'post').mockResolvedValue({
      unchanged: false,
      revision: 'r8',
      job: { id: 'j1', status: 'queued', message: '' },
    });
    const { update } = show();
    const more = await screen.findByRole('button', { name: 'One more at once' });
    await act(async () => {
      fireEvent.click(more);
    });
    expect(post).toHaveBeenCalledWith('/api/tenant/settings/changes', {
      ops: [{ op: 'set', path: ['code', 'limits', 'atOnce'], value: 3 }],
      expectedRevision: 'r7',
    });
    expect(screen.getByTestId('queue-limit')).toHaveTextContent('3');
    expect(more).toBeDisabled();
    await update(view({ canSetLimit: true, atOnce: { held: 0, limit: 3 } }));
    await waitFor(() => expect(more).toBeEnabled());
  });

  it('draws an empty queue, and a service that is down, then keeps the last queue while it is', async () => {
    down = true;
    const { client, update } = show();
    expect(await screen.findByText('Vera Code is not answering')).toBeInTheDocument();
    /* While it is asked again it stays said to be down, and no loader comes back. */
    const answering = global.fetch;
    const held = Promise.withResolvers<object>();
    global.fetch = jest.fn(() => held.promise) as never;
    act(() => void client.refetchQueries(['codeQueue']));
    expect(screen.getByText('Vera Code is not answering')).toBeInTheDocument();
    expect(screen.queryByText('Loading the queue')).toBeNull();
    await act(async () => held.resolve({ status: 502, json: async () => ({}) }));
    global.fetch = answering;
    down = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    });
    expect(await screen.findByText('The queue is empty')).toBeInTheDocument();
    await update(view({ queue: [queued('APP-1')] }));
    await screen.findByText('Title of APP-1');
    down = true;
    await update(view());
    expect(await screen.findByTestId('queue-stale')).toBeInTheDocument();
    expect(screen.getByText('Title of APP-1')).toBeInTheDocument();
  });
});
