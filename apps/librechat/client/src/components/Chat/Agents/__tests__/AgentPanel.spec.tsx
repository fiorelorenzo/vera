import React from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mainTextareaId } from '~/common';
import { AuthContext } from '~/hooks/AuthContext';
import type { TenantRunSummary } from '~/hooks/useTenantRunPanel';
import { RightPanelProvider } from '~/components/RightPanel/RightPanelContext';
import RightPanelHost from '~/components/RightPanel/RightPanelHost';
import { agentChipId } from '~/components/RightPanel/ids';
import store from '~/store';
import { openAgentRun } from '../agentBus';

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  };
});
jest.mock('~/components/Chat/Asks/AskStack', () => ({
  __esModule: true,
  default: ({ scope, focusId }: { scope: unknown; focusId?: string | null }) => (
    <div data-testid="ask-stack" data-scope={JSON.stringify(scope)} data-focus={focusId ?? ''} />
  ),
}));
jest.mock('../RunTranscript', () => ({
  __esModule: true,
  default: ({ runId, run }: { runId: string; run: { status: string; subject: string | null } }) => (
    <div
      data-testid="run-transcript"
      data-run-id={runId}
      data-status={run.status}
      data-subject={run.subject ?? ''}
    />
  ),
}));

const CONV = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const mockFetch = jest.fn();
let rows: TenantRunSummary[] = [];

const summary = (
  overrides: Partial<TenantRunSummary> & { identifier: string },
): TenantRunSummary => ({
  kind: 'task',
  repo: 'assistant',
  subject: `Subject of ${overrides.identifier}`,
  state: 'running',
  waitingOn: null,
  startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  finishedAt: null,
  exitCode: null,
  conversationId: CONV,
  ...overrides,
});

const ended = (identifier: string, overrides: Partial<TenantRunSummary> = {}) =>
  summary({
    identifier,
    state: 'done',
    finishedAt: new Date(Date.now() - 3600_000).toISOString(),
    exitCode: 0,
    ...overrides,
  });

function Where() {
  const location = useLocation();
  const panel = useRecoilValue(store.rightPanel);
  const run = useRecoilValue(store.agentPanelRun);
  return (
    <>
      <output data-testid="where">{`${location.pathname}${location.search}`}</output>
      <output data-testid="state">{`${panel ?? 'null'}|${run ?? 'null'}`}</output>
    </>
  );
}

interface MountOptions {
  entry?: string;
  dispatchEnabled?: boolean;
  chip?: string;
  client?: QueryClient;
  /** The conversation of the chat; null is a new chat, which has none yet. */
  conversation?: string | null;
}

function mount({
  entry = `/c/${CONV}`,
  dispatchEnabled = true,
  chip,
  client,
  conversation = CONV,
}: MountOptions = {}) {
  const queries = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled });
  const view = render(
    <QueryClientProvider client={queries}>
      <AuthContext.Provider value={{ token: 'tok' } as never}>
        <RecoilRoot
          initializeState={({ set }) =>
            set(store.conversationByIndex(0), { conversationId: conversation } as never)
          }
        >
          <MemoryRouter initialEntries={[entry]}>
            <RightPanelProvider>
              {chip != null && (
                <button type="button" id={agentChipId(chip)} aria-label="agent chip" />
              )}
              <textarea id={mainTextareaId} aria-label="Message" />
              <Where />
              <RightPanelHost />
            </RightPanelProvider>
          </MemoryRouter>
        </RecoilRoot>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, queries };
}

const posts = () =>
  mockFetch.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url as string);
const listReads = () =>
  mockFetch.mock.calls.filter(([, init]) => init?.method !== 'POST').map(([url]) => url as string);

const dialog = () => screen.findByRole('dialog', { name: 'Agent' });
const transcript = () => screen.findByTestId('run-transcript');
const state = () => screen.getByTestId('state').textContent;

beforeAll(async () => {
  // Opened lazily by the host: load it once, under a budget of its own, so no test pays for a cold import.
  await import('../AgentPanel');
}, 90_000);

beforeEach(() => {
  // A window too narrow for a column beside the chat: the panel is a drawer, a dialog with a name.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 700 });
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
  rows = [];
  mockFetch.mockReset().mockImplementation(async (_url: string, init?: { method?: string }) => ({
    ok: true,
    status: 200,
    json: async () => (init?.method === 'POST' ? { ok: true } : rows),
  }));
  global.fetch = mockFetch as unknown as typeof fetch;
});

describe('opening', () => {
  it('opens on the event a chip or a card sends, and mounts the transcript of that run', async () => {
    rows = [summary({ identifier: 'LOR-1' }), summary({ identifier: 'LOR-2' })];
    mount();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    act(() => openAgentRun('LOR-2'));
    await dialog();
    const shown = await transcript();
    expect(shown).toHaveAttribute('data-run-id', 'LOR-2');
    expect(shown).toHaveAttribute('data-status', 'running');
    expect(shown).toHaveAttribute('data-subject', 'Subject of LOR-2');
    expect(screen.getAllByTestId('run-transcript')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Close the agent panel' })).toBeInTheDocument();
    expect(listReads()).toEqual([`/api/tenant/runs?conversationId=${CONV}`]);
  });

  it('finds the run whatever the case of the identifier it is asked for', async () => {
    rows = [summary({ identifier: 'LOR-2' })];
    mount();
    act(() => openAgentRun('lor-2'));
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-2');
  });

  it('opens on ?task=<id> and drops the parameter from the address, keeping the others', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=LOR-1&projectId=p1` });
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-1');
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent(`/c/${CONV}?projectId=p1`),
    );
    expect(screen.getByTestId('where').textContent).not.toContain('task=');
  });

  it('opens from a push link, /c/<conversation>?task=<id>', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=LOR-1` });
    await dialog();
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-1');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/c/${CONV}`));
  });

  it('does not open for a ?task= that is not a run identifier, and still cleans it from the address', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=../x` });
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/c/${CONV}`));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(state()).toBe('null|null');
  });

  it('does not open at all on a deployment with no dispatch layer', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=LOR-1`, dispatchEnabled: false });
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/c/${CONV}`));
    act(() => openAgentRun('LOR-1'));
    await act(async () => undefined);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps the run the panel is on as the store's agent run while open, and forgets it on close", async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount();
    expect(state()).toBe('null|null');
    act(() => openAgentRun('LOR-1'));
    await transcript();
    expect(state()).toBe('tasks|LOR-1');
    fireEvent.click(screen.getByRole('button', { name: 'Close the agent panel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(state()).toBe('null|null');
  });

  it('switches to another agent when asked while open', async () => {
    rows = [summary({ identifier: 'LOR-1' }), summary({ identifier: 'LOR-2' })];
    mount();
    act(() => openAgentRun('LOR-1'));
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-1');
    act(() => openAgentRun('LOR-2'));
    await waitFor(() =>
      expect(screen.getByTestId('run-transcript')).toHaveAttribute('data-run-id', 'LOR-2'),
    );
    expect(state()).toBe('tasks|LOR-2');
  });
});

describe('an agent that is not in this conversation', () => {
  it('reads as missing and never mounts a transcript, even if the answer carried it', async () => {
    rows = [summary({ identifier: 'LOR-9', conversationId: OTHER })];
    mount();
    act(() => openAgentRun('LOR-9'));
    await dialog();
    expect(await screen.findByText('This agent is not in this conversation.')).toBeInTheDocument();
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
  });

  it('reads as missing for an identifier the list has never heard of', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=NOPE-1` });
    expect(await screen.findByText('This agent is not in this conversation.')).toBeInTheDocument();
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
  });

  it("asks only for this conversation's agents", async () => {
    rows = [];
    mount({ entry: `/c/${CONV}?task=LOR-1` });
    await screen.findByText('This agent is not in this conversation.');
    expect(listReads()).toEqual([`/api/tenant/runs?conversationId=${CONV}`]);
  });
});

describe('a new chat, which has no conversation yet', () => {
  it('opens a run started from the command line (it reports into none) from a push link', async () => {
    rows = [
      summary({ identifier: 'CLI-1', conversationId: null }),
      summary({ identifier: 'CHAT-1', conversationId: OTHER }),
    ];
    mount({ entry: '/c/new?task=CLI-1', conversation: 'new' });
    await dialog();
    expect(await transcript()).toHaveAttribute('data-run-id', 'CLI-1');
    expect(listReads()).toEqual(['/api/tenant/runs']);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/c/new'));
  });

  it('refuses a run that has a conversation: it is not shown in the new chat', async () => {
    rows = [summary({ identifier: 'CHAT-1', conversationId: OTHER })];
    mount({ entry: '/c/new?task=CHAT-1', conversation: 'new' });
    expect(await screen.findByText('This agent is not in this conversation.')).toBeInTheDocument();
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
  });

  it('treats a chat with no conversation object at all the same way', async () => {
    rows = [summary({ identifier: 'CLI-1', conversationId: null })];
    mount({ entry: '/c/new?task=CLI-1', conversation: null });
    expect(await transcript()).toHaveAttribute('data-run-id', 'CLI-1');
  });
});

describe('no agent chosen', () => {
  it('asks to pick one and puts the focus of the ask stack where ?ask= pointed', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?ask=gate-3` });
    await dialog();
    expect(
      await screen.findByText('Pick an agent from the chips above the message box.'),
    ).toBeInTheDocument();
    const stack = screen.getByTestId('ask-stack');
    expect(stack).toHaveAttribute('data-focus', 'gate-3');
    expect(stack).toHaveAttribute('data-scope', JSON.stringify('unscoped'));
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
  });

  it('keeps the ask stack above a transcript, with the same focus', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount({ entry: `/c/${CONV}?task=LOR-1&ask=gate-4` });
    await transcript();
    expect(screen.getByTestId('ask-stack')).toHaveAttribute('data-focus', 'gate-4');
    const stack = screen.getByTestId('ask-stack');
    const body = screen.getByTestId('agent-panel-transcript');
    expect(stack.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no ask focus when the panel is opened by a chip', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    mount();
    act(() => openAgentRun('LOR-1'));
    await transcript();
    expect(screen.getByTestId('ask-stack')).toHaveAttribute('data-focus', '');
  });
});

describe('an agent that ended is read once its transcript is on screen', () => {
  it('marks it seen exactly once, and keeps the transcript under the reader', async () => {
    rows = [ended('DONE-1')];
    const { queries } = mount();
    // Listing it is not reading it: nothing is sent while the panel is closed.
    await queries.fetchQuery(['warm'], async () => 1);
    expect(posts()).toEqual([]);
    act(() => openAgentRun('DONE-1'));
    expect(await transcript()).toHaveAttribute('data-status', 'finished');
    await waitFor(() => expect(posts()).toEqual(['/api/tenant/runs/DONE-1/seen']));
    // The list moves on (a poll, a push): the transcript stays, and nothing is sent again.
    await act(async () => {
      await queries.invalidateQueries();
    });
    await waitFor(() => expect(listReads().length).toBeGreaterThan(1));
    expect(screen.getByTestId('run-transcript')).toHaveAttribute('data-run-id', 'DONE-1');
    expect(posts()).toEqual(['/api/tenant/runs/DONE-1/seen']);
  });

  it('marks a failed or stopped one too', async () => {
    rows = [ended('BAD-1', { state: 'failed', exitCode: 1 })];
    mount({ entry: `/c/${CONV}?task=BAD-1` });
    expect(await transcript()).toHaveAttribute('data-status', 'failed');
    await waitFor(() => expect(posts()).toEqual(['/api/tenant/runs/BAD-1/seen']));
  });

  it('never marks one that is still going, nor one that waits', async () => {
    rows = [
      summary({ identifier: 'RUN-1' }),
      summary({
        identifier: 'ASK-1',
        waitingOn: { question: 'Which month?', options: null, askedAt: 'x', kind: 'question' },
      }),
    ];
    const { queries } = mount();
    act(() => openAgentRun('RUN-1'));
    expect(await transcript()).toHaveAttribute('data-status', 'running');
    act(() => openAgentRun('ASK-1'));
    await waitFor(() =>
      expect(screen.getByTestId('run-transcript')).toHaveAttribute('data-status', 'waiting'),
    );
    await act(async () => {
      await queries.invalidateQueries();
    });
    expect(posts()).toEqual([]);
  });

  it('marks the one it is on, not the ended ones it only lists', async () => {
    rows = [ended('DONE-1'), ended('DONE-2'), summary({ identifier: 'RUN-1' })];
    mount();
    act(() => openAgentRun('RUN-1'));
    await transcript();
    await act(async () => undefined);
    expect(posts()).toEqual([]);
    act(() => openAgentRun('DONE-2'));
    await waitFor(() => expect(posts()).toEqual(['/api/tenant/runs/DONE-2/seen']));
  });

  it('opens one that was already read (a link to it) without telling the head again', async () => {
    rows = [ended('DONE-1', { seenAt: new Date().toISOString() })];
    mount({ entry: `/c/${CONV}?task=DONE-1` });
    expect(await transcript()).toHaveAttribute('data-run-id', 'DONE-1');
    await act(async () => undefined);
    expect(posts()).toEqual([]);
  });

  it('is not marked for a run of another conversation', async () => {
    rows = [ended('DONE-9', { conversationId: OTHER })];
    mount({ entry: `/c/${CONV}?task=DONE-9` });
    await screen.findByText('This agent is not in this conversation.');
    expect(posts()).toEqual([]);
  });
});

describe('while the list loads, and when it cannot', () => {
  it('shows the loader until the list answers, then the transcript', async () => {
    let release: (value: TenantRunSummary[]) => void = () => undefined;
    const pending = new Promise<TenantRunSummary[]>((resolve) => {
      release = resolve;
    });
    mockFetch.mockImplementation(async () => ({ ok: true, status: 200, json: () => pending }));
    mount({ entry: `/c/${CONV}?task=LOR-1` });
    await dialog();
    expect(await screen.findByTestId('loading')).toHaveTextContent('Loading the agent');
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
    expect(screen.queryByText('This agent is not in this conversation.')).not.toBeInTheDocument();
    release([summary({ identifier: 'LOR-1' })]);
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-1');
    expect(screen.queryByTestId('loading')).not.toBeInTheDocument();
  });

  it('says it could not reach the server, and tries again on request', async () => {
    mockFetch.mockImplementation(async () => ({ ok: false, status: 502, json: async () => [] }));
    mount({ entry: `/c/${CONV}?task=LOR-1` });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent("Couldn't reach the server. Try again.");
    expect(screen.queryByTestId('run-transcript')).not.toBeInTheDocument();
    const reads = listReads().length;
    mockFetch.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => [summary({ identifier: 'LOR-1' })],
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await transcript()).toHaveAttribute('data-run-id', 'LOR-1');
    expect(listReads().length).toBeGreaterThan(reads);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows no loader and no error when no agent was asked for', async () => {
    mockFetch.mockImplementation(async () => ({ ok: false, status: 502, json: async () => [] }));
    mount({ entry: `/c/${CONV}?ask=gate-3` });
    await screen.findByText('Pick an agent from the chips above the message box.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('loading')).not.toBeInTheDocument();
  });
});

describe('closing returns the focus', () => {
  it('goes back to the chip of the agent that was open, after a key', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    const user = userEvent.setup();
    mount({ chip: 'LOR-1' });
    act(() => openAgentRun('LOR-1'));
    await transcript();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.getElementById(agentChipId('LOR-1'))).toHaveFocus();
  });

  it('goes to the message box when the chip of that agent is gone', async () => {
    rows = [summary({ identifier: 'LOR-1' })];
    const user = userEvent.setup();
    mount({ chip: 'LOR-2' });
    act(() => openAgentRun('LOR-1'));
    await transcript();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('goes to the message box when the panel was opened on no agent at all', async () => {
    const user = userEvent.setup();
    mount({ entry: `/c/${CONV}?ask=gate-3`, chip: 'LOR-1' });
    await dialog();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });
});
