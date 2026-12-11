import React from 'react';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TenantRunSummary } from '~/hooks/useTenantRunPanel';
import { runsOfConversationKey } from '~/hooks/useTenantRunPanel';
import { AuthContext } from '~/hooks/AuthContext';
import { RightPanelProvider } from '~/components/RightPanel/RightPanelContext';
import store from '~/store';
import { OPEN_AGENT_EVENT } from '../agentBus';
import AgentChips from '../AgentChips';

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  };
});

const CONV = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const mockFetch = jest.fn();
let answer: TenantRunSummary[] = [];

const summary = (
  overrides: Partial<TenantRunSummary> & { identifier: string },
): TenantRunSummary => ({
  kind: 'task',
  repo: 'assistant',
  subject: null,
  state: 'running',
  waitingOn: null,
  startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  finishedAt: null,
  exitCode: null,
  conversationId: CONV,
  ...overrides,
});

const waiting = (identifier: string, overrides: Partial<TenantRunSummary> = {}) =>
  summary({
    identifier,
    waitingOn: { question: 'Which month?', options: null, askedAt: new Date().toISOString() },
    ...overrides,
  });

const finished = (identifier: string, overrides: Partial<TenantRunSummary> = {}) =>
  summary({
    identifier,
    state: 'done',
    finishedAt: new Date(Date.now() - 3600_000).toISOString(),
    exitCode: 0,
    ...overrides,
  });

function Probe() {
  const panel = useRecoilValue(store.rightPanel);
  const run = useRecoilValue(store.agentPanelRun);
  return <output data-testid="probe">{`${panel ?? 'null'}|${run ?? 'null'}`}</output>;
}

function mount(
  client: QueryClient,
  options: { conversationId?: string; panel?: boolean; open?: string } = {},
) {
  const { conversationId = CONV, panel = true, open } = options;
  const chips = <AgentChips conversationId={conversationId} />;
  const tree = (id: string) => (
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ token: 'tok' } as never}>
        <RecoilRoot
          initializeState={({ set }) => {
            if (open != null) {
              set(store.rightPanel, 'tasks');
              set(store.agentPanelRun, open);
            }
          }}
        >
          {panel ? <RightPanelProvider>{chipsFor(id)}</RightPanelProvider> : chipsFor(id)}
          <Probe />
        </RecoilRoot>
      </AuthContext.Provider>
    </QueryClientProvider>
  );
  const chipsFor = (id: string) =>
    id === conversationId ? chips : <AgentChips conversationId={id} />;
  const view = render(tree(conversationId));
  return { ...view, switchTo: (id: string) => view.rerender(tree(id)) };
}

const newClient = (dispatchEnabled = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled });
  return client;
};

/** The list as a conversation's cache holds it (what a poll or a push leaves there). */
const setList = (client: QueryClient, rows: TenantRunSummary[], conversationId = CONV) =>
  act(async () => {
    client.setQueryData(runsOfConversationKey(conversationId), rows);
    // The query client tells its observers on the next macrotask.
    if ('clock' in setTimeout) {
      await jest.advanceTimersByTimeAsync(0);
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });

const items = () => screen.queryAllByTestId('agent-chip-item');
const chipNames = () =>
  screen.queryAllByTestId('agent-chip').map((chip) => chip.getAttribute('data-agent'));

function reducedMotion(reduced: boolean) {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1400 });
  answer = [];
  mockFetch.mockReset().mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => answer };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  reducedMotion(false);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('which agents are listed', () => {
  it('asks for this conversation and shows only its agents, whatever the answer also carries', async () => {
    answer = [
      summary({ identifier: 'MINE-1' }),
      summary({ identifier: 'THEIRS-1', conversationId: OTHER }),
      summary({ identifier: 'NOWHERE-1', conversationId: null }),
    ];
    mount(newClient());
    await screen.findByTestId('agent-chips');
    expect(chipNames()).toEqual(['MINE-1']);
    expect(screen.queryByText(/THEIRS-1/)).not.toBeInTheDocument();
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`/api/tenant/runs?conversationId=${CONV}`);
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('draws no list while nothing is going and nothing ended unopened', async () => {
    answer = [
      finished('SEEN-1', { seenAt: new Date().toISOString() }),
      finished('GONE-1', { dismissedAt: 'x' }),
    ];
    mount(newClient());
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
  });

  it('orders a waiting agent first, then a working one, then a finished one nobody opened', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      finished('DONE-1'),
      summary({ identifier: 'RUN-1' }),
      waiting('ASK-1'),
    ]);
    mount(client);
    expect(chipNames()).toEqual(['ASK-1', 'RUN-1', 'DONE-1']);
  });

  it('says what each agent is: name, state word, state, and an accessible name that opens the transcript', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      waiting('ASK-1'),
      summary({ identifier: 'RUN-1' }),
      finished('DONE-1'),
      finished('BAD-1', { state: 'failed', exitCode: 1 }),
    ]);
    mount(client);
    // Four chips read the same agent, so each name carries its title.
    const ask = screen.getByRole('button', {
      name: /^omp, .+, Waiting for you\. Open the transcript\.$/,
    });
    expect(ask).toHaveAttribute('data-state', 'waiting');
    expect(ask).toHaveTextContent('omp');
    expect(ask).toHaveTextContent('Waiting for you');
    const run = screen.getByRole('button', { name: /^omp, .+, Working\. Open the transcript\.$/ });
    expect(run).toHaveAttribute('data-state', 'running');
    expect(
      screen.getByRole('button', { name: /^omp, .+, Completed\. Open the transcript\.$/ }),
    ).toHaveAttribute('data-state', 'finished');
    const failed = screen.getByRole('button', {
      name: /^omp, .+, Failed\. Open the transcript\.$/,
    });
    expect(failed).toHaveAttribute('data-state', 'failed');
    // The state is carried by its own colour as well as by the word.
    expect(within(ask).getByText('Waiting for you').className).toContain('text-status-warning');
    expect(within(run).getByText('Working').className).toContain('text-accent-primary');
    expect(within(failed).getByText('Failed').className).toContain('text-status-error');
    // The waiting chip has the warning fill; the working one does not.
    expect(ask.closest('li')?.className).toContain('bg-status-warning-subtle');
    expect(run.closest('li')?.className).not.toContain('bg-status-warning-subtle');
  });

  it('adds the title to the chips once there are two, and not to a lone one', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'A-1', subject: 'Fix the login' }),
      summary({ identifier: 'A-2', subject: 'Write the docs' }),
    ]);
    mount(client);
    expect(
      screen.getByRole('button', {
        name: 'omp, Fix the login, Working. Open the transcript.',
      }),
    ).toHaveTextContent('Fix the login');
    expect(
      screen.getByRole('button', {
        name: 'omp, Write the docs, Working. Open the transcript.',
      }),
    ).toHaveTextContent('Write the docs');
  });

  it('leaves the title out of a lone chip', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'A-1', subject: 'Fix the login' }),
    ]);
    mount(client);
    expect(
      screen.getByRole('button', { name: 'omp, Working. Open the transcript.' }),
    ).not.toHaveTextContent('Fix the login');
  });

  it('draws nothing at all when the deployment has no dispatch layer, and never asks', async () => {
    answer = [waiting('ASK-1')];
    mount(newClient(false));
    await act(async () => undefined);
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-chips-live')).not.toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('draws nothing at all where there is no right panel to open, not even the live region', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [waiting('ASK-1')]);
    mount(client, { panel: false });
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-chips-live')).not.toBeInTheDocument();
  });

  it('asks for nothing for a conversation that is not saved yet', async () => {
    mount(newClient(), { conversationId: 'new' });
    await act(async () => undefined);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
  });
});

describe('the one ring when an agent starts to wait', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('does not ring for what the first list already holds, nor say anything', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [waiting('ASK-1')]);
    mount(client);
    expect(items()).toHaveLength(1);
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-chips-live')).toBeEmptyDOMElement();
  });

  it('does not ring for the first list when it arrives by the network either', async () => {
    jest.useRealTimers();
    answer = [waiting('ASK-1')];
    mount(newClient());
    await screen.findByTestId('agent-chips');
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-chips-live')).toBeEmptyDOMElement();
  });

  it('rings once, on the chip that started to wait, says so for a screen reader, and stops after a second', async () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client);
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();

    await setList(client, [waiting('RUN-1'), summary({ identifier: 'RUN-2' })]);
    const rings = screen.getAllByTestId('agent-chip-ring');
    expect(rings).toHaveLength(1);
    expect(rings[0].closest('li')).toContainElement(
      screen.getByRole('button', { name: /^omp, .*Waiting for you/ }),
    );
    expect(rings[0]).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByTestId('agent-chips-live')).toHaveTextContent('An agent is waiting for you');

    act(() => {
      jest.advanceTimersByTime(999);
    });
    expect(screen.getByTestId('agent-chip-ring')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(2);
    });
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
    // The sentence stays a little longer for a slow reader, then clears.
    expect(screen.getByTestId('agent-chips-live')).toHaveTextContent('An agent is waiting for you');
    act(() => {
      jest.advanceTimersByTime(6000);
    });
    expect(screen.getByTestId('agent-chips-live')).toBeEmptyDOMElement();
  });

  it('does not ring again for an agent that keeps waiting across polls', async () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'RUN-1' })]);
    mount(client);
    await setList(client, [waiting('RUN-1')]);
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
    await setList(client, [waiting('RUN-1', { subject: 'renamed' })]);
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
  });

  it('rings for a new agent that arrives already waiting, once the list has been seen', async () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'RUN-1' })]);
    mount(client);
    await setList(client, [summary({ identifier: 'RUN-1' }), waiting('ASK-9')]);
    expect(screen.getAllByTestId('agent-chip-ring')).toHaveLength(1);
  });

  it('starts a new baseline when the conversation changes: what the other one already waits on is not news', async () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'RUN-1' })]);
    client.setQueryData(runsOfConversationKey(OTHER), [
      waiting('ASK-7', { conversationId: OTHER }),
    ]);
    reducedMotion(true);
    const view = mount(client);
    view.switchTo(OTHER);
    expect(chipNames()).toEqual(['ASK-7']);
    expect(screen.queryByTestId('agent-chip-ring')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-chips-live')).toBeEmptyDOMElement();
    // ...and the baseline is the new conversation's: a second agent that starts to wait there does ring.
    await setList(
      client,
      [waiting('ASK-7', { conversationId: OTHER }), waiting('ASK-8', { conversationId: OTHER })],
      OTHER,
    );
    expect(screen.getAllByTestId('agent-chip-ring')).toHaveLength(1);
  });
});

describe('entering and leaving', () => {
  it('keeps a chip that left flagged as leaving for the exit, then removes it', async () => {
    jest.useFakeTimers();
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client);
    await setList(client, [summary({ identifier: 'RUN-2' })]);
    const leaving = items().filter((item) => item.getAttribute('data-leaving') === 'true');
    expect(leaving).toHaveLength(1);
    expect(leaving[0]).toHaveAttribute('aria-hidden', 'true');
    expect(within(leaving[0]).getByTestId('agent-chip')).toHaveAttribute('data-agent', 'RUN-1');
    expect(items()).toHaveLength(2);
    act(() => {
      jest.advanceTimersByTime(250);
    });
    expect(chipNames()).toEqual(['RUN-2']);
    expect(items().every((item) => item.getAttribute('data-leaving') == null)).toBe(true);
  });

  it('removes the chip at once under a reduced-motion preference', async () => {
    reducedMotion(true);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client);
    await setList(client, [summary({ identifier: 'RUN-2' })]);
    expect(chipNames()).toEqual(['RUN-2']);
    expect(items().some((item) => item.getAttribute('data-leaving') === 'true')).toBe(false);
  });

  it('removes the whole list with its last chip', async () => {
    reducedMotion(true);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'RUN-1' })]);
    mount(client);
    await setList(client, []);
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
  });

  it('shows a leaving chip without its clear control, so a second tap cannot land on it', async () => {
    jest.useFakeTimers();
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [finished('DONE-1')]);
    mount(client);
    expect(screen.getAllByTestId('agent-chip-clear')).toHaveLength(1);
    await setList(client, []);
    expect(items()).toHaveLength(1);
    expect(screen.queryByTestId('agent-chip-clear')).not.toBeInTheDocument();
  });
});

describe('a finished agent nobody opened', () => {
  it("draws the agent's logo before its name, and the state's icon with its word", () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      waiting('ASK-1'),
      summary({ identifier: 'RUN-1' }),
      finished('DONE-1'),
      finished('BAD-1', { state: 'failed', exitCode: 1 }),
    ]);
    mount(client);
    for (const chip of screen.getAllByTestId('agent-chip')) {
      expect(within(chip).getByTestId('agent-mark').querySelector('svg')).not.toBeNull();
    }
    // The working agent's state icon is the loader, in the accent; no stock spinner anywhere on the chips.
    const run = screen.getByRole('button', { name: /^omp, .+, Working\. Open the transcript\.$/ });
    expect(within(run).getByTestId('agent-loader')).toBeInTheDocument();
    expect(screen.getByTestId('agent-chips').querySelector('.animate-spin')).toBeNull();
    expect(
      screen.getByTestId('agent-chips').querySelector('.motion-safe\\:animate-spin'),
    ).toBeNull();
  });

  it('has the unopened dot and a clear control named after the agent', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      finished('DONE-1', { subject: 'Fix the login' }),
      summary({ identifier: 'RUN-1' }),
    ]);
    mount(client);
    const chip = screen.getByRole('button', { name: /^omp, .*Completed/ });
    const dot = within(chip).getByTestId('agent-chip-unopened');
    expect(dot).toHaveTextContent('Not opened yet');
    expect(dot.className).toContain('bg-accent-primary');
    expect(screen.getByRole('button', { name: 'Clear Fix the login' })).toBe(
      screen.getByTestId('agent-chip-clear'),
    );
    // A working agent has neither.
    expect(screen.getAllByTestId('agent-chip-unopened')).toHaveLength(1);
    expect(screen.getAllByTestId('agent-chip-clear')).toHaveLength(1);
  });

  it('clears it through the head and drops the chip', async () => {
    reducedMotion(true);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [finished('DONE-1')]);
    mount(client);
    fireEvent.click(screen.getByTestId('agent-chip-clear'));
    await waitFor(() =>
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/tenant/runs/DONE-1/dismiss',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument());
  });

  it('does not open the transcript when it is cleared', () => {
    const opened = jest.fn();
    window.addEventListener(OPEN_AGENT_EVENT, opened);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [finished('DONE-1')]);
    mount(client);
    fireEvent.click(screen.getByTestId('agent-chip-clear'));
    window.removeEventListener(OPEN_AGENT_EVENT, opened);
    expect(opened).not.toHaveBeenCalled();
  });

  it('does not show one that was already opened or cleared, on this device or another', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      finished('OPENED-1', { seenAt: new Date().toISOString() }),
      finished('CLEARED-1', { dismissedAt: new Date().toISOString() }),
    ]);
    mount(client);
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
  });

  it('does not list one that ended more than a week ago', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      finished('OLD-1', { finishedAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString() }),
    ]);
    mount(client);
    expect(screen.queryByTestId('agent-chips')).not.toBeInTheDocument();
  });
});

describe('tapping a chip', () => {
  it('asks the panel to open that agent', () => {
    const opened = jest.fn();
    const listener = (event: Event) => opened((event as CustomEvent<string>).detail);
    window.addEventListener(OPEN_AGENT_EVENT, listener);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client);
    fireEvent.click(screen.getAllByTestId('agent-chip')[1]);
    window.removeEventListener(OPEN_AGENT_EVENT, listener);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls[0][0]).toBe(chipNames()[1]);
    // The chips only ask: the panel itself is the host's to open.
    expect(screen.getByTestId('probe')).toHaveTextContent('null|null');
  });

  it('closes the panel when the chip of the agent on screen is tapped, and leaves the event alone', () => {
    const opened = jest.fn();
    window.addEventListener(OPEN_AGENT_EVENT, opened);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client, { open: 'RUN-1' });
    const chip = screen.getByRole('button', { name: /^omp, .*Working/, pressed: true });
    expect(chip).toHaveAttribute('data-agent', 'RUN-1');
    expect(screen.getByTestId('probe')).toHaveTextContent('tasks|RUN-1');
    fireEvent.click(chip);
    window.removeEventListener(OPEN_AGENT_EVENT, opened);
    expect(screen.getByTestId('probe')).toHaveTextContent(/^null\|/);
    expect(opened).not.toHaveBeenCalled();
  });

  it('marks only the open agent as pressed, and opens another one with the panel already open', () => {
    const opened = jest.fn();
    const listener = (event: Event) => opened((event as CustomEvent<string>).detail);
    window.addEventListener(OPEN_AGENT_EVENT, listener);
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'RUN-1' }),
      summary({ identifier: 'RUN-2' }),
    ]);
    mount(client, { open: 'RUN-1' });
    const chips = screen.getAllByTestId('agent-chip');
    expect(chips.map((chip) => chip.getAttribute('aria-pressed'))).toEqual(
      chips.map((chip) => String(chip.getAttribute('data-agent') === 'RUN-1')),
    );
    fireEvent.click(
      chips.find((chip) => chip.getAttribute('data-agent') === 'RUN-2') as HTMLElement,
    );
    window.removeEventListener(OPEN_AGENT_EVENT, listener);
    expect(opened).toHaveBeenCalledWith('RUN-2');
  });

  it('does not treat an agent as open when the panel shows something else', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'RUN-1' })]);
    mount(client);
    expect(screen.getByTestId('agent-chip')).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps the open agent among the chips once it ended and was read, while its panel is open', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      finished('DONE-1', { seenAt: new Date().toISOString() }),
    ]);
    mount(client, { open: 'DONE-1' });
    expect(chipNames()).toEqual(['DONE-1']);
    // Read already: no dot, no clear control.
    expect(screen.queryByTestId('agent-chip-unopened')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-chip-clear')).not.toBeInTheDocument();
  });
});
