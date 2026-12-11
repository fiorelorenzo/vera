import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ChatContext } from '~/Providers/ChatContext';
import { AuthContext } from '~/hooks/AuthContext';
import type { TenantRunSummary } from '~/hooks/useTenantRunPanel';
import { runsOfConversationKey } from '~/hooks/useTenantRunPanel';
import { OPEN_AGENT_EVENT } from '../agentBus';
import AgentLaunchCard from '../AgentLaunchCard';
import { StructuredResultsProvider } from '../StructuredResults';

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  };
});
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' } }),
}));

const CONV = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CALL = 'call_start_1';
const mockFetch = jest.fn();

const summary = (
  overrides: Partial<TenantRunSummary> & { identifier: string },
): TenantRunSummary => ({
  kind: 'issue',
  repo: 'assistant',
  subject: 'Live subject',
  state: 'running',
  waitingOn: null,
  startedAt: '2026-10-22T10:00:00.000Z',
  finishedAt: null,
  exitCode: null,
  branch: 'agent/lor-1',
  conversationId: CONV,
  ...overrides,
});

const start = (overrides: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  identifier: 'LOR-1',
  kind: 'issue',
  title: 'Fix the login',
  repo: 'assistant',
  branch: 'agent/lor-1',
  state: 'starting',
  conversationId: CONV,
  ...overrides,
});

const attachment = (structured: unknown, toolCallId = CALL) => ({
  type: 'structured_content',
  toolCallId,
  structured_content: structured,
});

/** A list answer the test releases when it wants the card to see it: until then the read is in flight. */
function deferredList() {
  let release: (rows: TenantRunSummary[]) => void = () => undefined;
  const pending = new Promise<TenantRunSummary[]>((resolve) => {
    release = resolve;
  });
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: () => pending,
  }));
  return release;
}

function answerWith(rows: TenantRunSummary[]) {
  mockFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => rows }));
}

interface MountOptions {
  toolName?: string;
  conversationId?: string;
  attachments?: unknown[];
  output?: string | null;
  dispatchEnabled?: boolean;
}

function mount(client: QueryClient, options: MountOptions = {}) {
  const { conversationId = CONV, attachments = [attachment(start())], output, toolName } = options;
  return render(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ token: 'tok' } as never}>
        <ChatContext.Provider value={{ conversation: { conversationId } } as never}>
          <StructuredResultsProvider attachments={attachments as never}>
            <AgentLaunchCard callId={CALL} output={output} toolName={toolName} />
          </StructuredResultsProvider>
        </ChatContext.Provider>
      </AuthContext.Provider>
    </QueryClientProvider>,
  );
}

const newClient = (dispatchEnabled = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([QueryKeys.startupConfig, true, 'default'], { dispatchEnabled });
  return client;
};

const card = () => screen.getByTestId('agent-launch-card');
const line = () => screen.getByTestId('agent-launch-line');

beforeEach(() => {
  global.fetch = mockFetch as unknown as typeof fetch;
  mockFetch.mockReset();
  answerWith([]);
});

describe("the card from the start tool's own result", () => {
  it('draws the start at once, as working and starting up, before the list has the run', async () => {
    deferredList();
    mount(newClient());
    expect(card()).toHaveAttribute('data-source', 'seed');
    expect(card()).toHaveAttribute('data-state', 'running');
    expect(card()).toHaveAccessibleName('Assignment given to omp');
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Fix the login');
    expect(within(card()).getByTestId('agent-state-pill')).toHaveTextContent('Working');
    expect(line()).toHaveTextContent('Starting up');
    expect(card()).toHaveTextContent('assistant');
    expect(card()).toHaveTextContent('agent/lor-1');
    expect(card().className).toContain('border-border-light');
    // Nothing to open yet: the run is not in the list.
    expect(screen.queryByTestId('agent-launch-open')).not.toBeInTheDocument();
  });

  it("reads this conversation's agents, with a token, for the run it drew", async () => {
    deferredList();
    mount(newClient());
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(`/api/tenant/runs?conversationId=${CONV}`);
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('is taken over by the live list: state, line, source and Open all change', async () => {
    const release = deferredList();
    mount(newClient());
    expect(card()).toHaveAttribute('data-source', 'seed');
    release([
      summary({
        identifier: 'LOR-1',
        waitingOn: {
          question: 'Which month?',
          options: null,
          askedAt: '2026-10-22T10:05:00.000Z',
          kind: 'question',
        },
      }),
    ]);
    await waitFor(() => expect(card()).toHaveAttribute('data-source', 'live'));
    expect(card()).toHaveAttribute('data-state', 'waiting');
    expect(within(card()).getByTestId('agent-state-pill')).toHaveTextContent('Waiting for you');
    expect(line()).toHaveTextContent('Asks: Which month?');
    // The title the start named stays; the repo and branch are the run's own.
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Fix the login');
    expect(screen.getByTestId('agent-launch-open')).toBeInTheDocument();
  });

  it.each([
    [
      'a question',
      { question: '  ', options: null, askedAt: 'x', kind: 'question' },
      'Asks a question',
    ],
    [
      'a permission',
      { question: '\u202E', options: null, askedAt: 'x', kind: 'gate' },
      'Asks for permission',
    ],
  ] as const)(
    'says %s with a sentence of its own when the agent gave no text, never a trimmed one',
    (_name, waitingOn, text) => {
      const client = newClient();
      client.setQueryData(runsOfConversationKey(CONV), [
        summary({ identifier: 'LOR-1', waitingOn: { ...waitingOn } }),
      ]);
      mount(client);
      expect(line().textContent).toBe(text);
    },
  );

  it('has the warning border while the agent waits, and not otherwise', async () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({
        identifier: 'LOR-1',
        waitingOn: { question: 'Go?', options: null, askedAt: 'x', kind: 'gate' },
      }),
    ]);
    mount(client);
    expect(card()).toHaveAttribute('data-state', 'waiting');
    expect(card().className).toContain('border-status-warning-border');
    expect(card().className).not.toContain('border-border-light');
    expect(line().className).toContain('text-status-warning');
    expect(line()).toHaveTextContent('Asks for permission: Go?');
    await act(async () => {
      client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-1' })]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(card()).toHaveAttribute('data-state', 'running');
    expect(card().className).not.toContain('border-status-warning-border');
    expect(line()).toHaveTextContent('Working on it');
  });

  it.each([
    [
      'finished with a report',
      { state: 'done', report: '# Shipped it\nmore' },
      'Completed',
      'Done: Shipped it',
    ],
    ['finished without one', { state: 'done' }, 'Completed', 'Finished its assignment'],
    ['failed', { state: 'failed', exitCode: 1 }, 'Failed', 'Did not finish'],
    ['stopped', { state: 'stale' }, 'Stopped', 'Stopped before the end'],
  ])('follows the run to the end: %s', (_name, patch, pill, text) => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'LOR-1', finishedAt: '2026-10-22T10:30:00.000Z', ...patch }),
    ]);
    mount(client);
    expect(within(card()).getByTestId('agent-state-pill')).toHaveTextContent(pill);
    expect(line()).toHaveTextContent(text);
    expect(card()).toHaveTextContent(/ended /);
    expect(screen.getByTestId('agent-launch-open')).toBeInTheDocument();
  });

  it('finds its run in the list whatever the case of the identifier', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'lor-1' })]);
    mount(client);
    expect(card()).toHaveAttribute('data-source', 'live');
  });

  it('does not take another agent of the conversation for its own', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-99' })]);
    mount(client);
    expect(card()).toHaveAttribute('data-state', 'closed');
    expect(card()).toHaveAttribute('data-source', 'seed');
  });
});

describe('Open', () => {
  it('asks the panel to open that agent', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-1' })]);
    const opened = jest.fn();
    const listener = (event: Event) => opened((event as CustomEvent<string>).detail);
    window.addEventListener(OPEN_AGENT_EVENT, listener);
    mount(client);
    const open = screen.getByRole('button', { name: 'Open the transcript of omp' });
    expect(open).toHaveTextContent('Open');
    fireEvent.click(open);
    window.removeEventListener(OPEN_AGENT_EVENT, listener);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledWith('LOR-1');
  });
});

describe('a run the list does not have', () => {
  it('reads closed once the list answered without it, with no Open', async () => {
    answerWith([]);
    mount(newClient());
    await waitFor(() => expect(card()).toHaveAttribute('data-state', 'closed'));
    expect(within(card()).getByTestId('agent-state-pill')).toHaveTextContent('Closed');
    expect(line()).toHaveTextContent('No longer listed');
    expect(card()).toHaveAttribute('data-source', 'seed');
    expect(screen.queryByTestId('agent-launch-open')).not.toBeInTheDocument();
    // What the start said is still there to read.
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Fix the login');
  });

  it('never shows the run of another conversation: the list drops it, and the card reads closed', async () => {
    answerWith([summary({ identifier: 'LOR-1', conversationId: OTHER })]);
    mount(newClient());
    await waitFor(() => expect(card()).toHaveAttribute('data-state', 'closed'));
    expect(screen.queryByTestId('agent-launch-open')).not.toBeInTheDocument();
  });

  it('stays as the start described it, not closed, while the read is still going', () => {
    deferredList();
    mount(newClient());
    expect(card()).toHaveAttribute('data-state', 'running');
  });
});

describe('what the card refuses to draw', () => {
  it('draws nothing for a start that was made in another conversation', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-1' })]);
    mount(client, { attachments: [attachment(start({ conversationId: OTHER }))] });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });

  it('draws a start that names no conversation, in the conversation that holds it', () => {
    deferredList();
    mount(newClient(), { attachments: [attachment(start({ conversationId: undefined }))] });
    expect(card()).toBeInTheDocument();
  });

  it('draws nothing when the result does not name a run', () => {
    mount(newClient(), { attachments: [attachment(start({ identifier: '../x' }))] });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });

  it('draws nothing for the structured content of another call', () => {
    mount(newClient(), { attachments: [attachment(start(), 'call_other')] });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });

  it('draws nothing when there is neither a structured result nor a text that names a run', () => {
    mount(newClient(), { attachments: [], output: 'Started, no details' });
    expect(screen.queryByTestId('agent-launch-card')).not.toBeInTheDocument();
  });
});

describe('a message saved before the head carried structured content', () => {
  const output = JSON.stringify({
    runId: 'run-1',
    identifier: 'LOR-1',
    branch: 'agent/lor-1',
  });

  it("falls back to the identifier and branch in the tool's text", () => {
    deferredList();
    mount(newClient(), { attachments: [], output });
    expect(card()).toHaveAttribute('data-source', 'seed');
    expect(card()).toHaveAccessibleName('Assignment given to omp');
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('LOR-1');
    expect(card()).toHaveTextContent('agent/lor-1');
    expect(line()).toHaveTextContent('Starting up');
  });

  it('takes its title from the run once the list has it', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-1' })]);
    mount(client, { attachments: [], output });
    expect(card()).toHaveAttribute('data-source', 'live');
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Live subject');
  });

  it('prefers the structured result when both are there', () => {
    deferredList();
    mount(newClient(), { output });
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Fix the login');
    expect(card()).toHaveAccessibleName('Assignment given to omp');
  });
});

describe('the first message of a new chat', () => {
  it('reads the conversation the start recorded while the chat is still "new"', async () => {
    deferredList();
    mount(newClient(), { conversationId: 'new' });
    expect(card()).toBeInTheDocument();
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    expect(mockFetch.mock.calls[0][0]).toBe(`/api/tenant/runs?conversationId=${CONV}`);
  });

  it('asks for nothing when neither the chat nor the start has a conversation', async () => {
    mount(newClient(), {
      conversationId: 'new',
      attachments: [attachment(start({ conversationId: undefined }))],
    });
    await act(async () => undefined);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('the agent logo and the kind label', () => {
  it('draws the pi logo beside the name, never initials', () => {
    deferredList();
    mount(newClient());
    const header = card().querySelector('header') as HTMLElement;
    expect(within(header).getByTestId('agent-mark').querySelector('svg')).not.toBeNull();
    expect(header).toHaveTextContent('omp');
    expect(header.textContent).not.toMatch(/\b(CC|CX|GM|OM)\b/);
  });

  it('calls an issue or a repo job an assignment', () => {
    deferredList();
    mount(newClient());
    expect(within(card()).getByText('Assignment')).toBeInTheDocument();
  });

  it('draws a research with its own label and no repo, branch or pull request line', () => {
    deferredList();
    mount(newClient(), {
      attachments: [
        attachment(
          start({ kind: 'research', title: 'Compare two queues', repo: null, branch: null }),
        ),
      ],
    });
    expect(card()).toHaveAccessibleName('Research given to omp');
    expect(within(card()).getByText('Research')).toBeInTheDocument();
    expect(within(card()).queryByText('Assignment')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-launch-title')).toHaveTextContent('Compare two queues');
    expect(card().querySelector('code')).toBeNull();
  });

  it('knows a research from the tool name when the result names no kind', () => {
    deferredList();
    mount(newClient(), {
      toolName: 'research_mcp_dispatch',
      attachments: [attachment(start({ kind: undefined }))],
    });
    expect(within(card()).getByText('Research')).toBeInTheDocument();
  });

  it('follows a finished research to its end with no repo line, then says what it finished', async () => {
    answerWith([
      summary({
        identifier: 'LOR-1',
        kind: 'research',
        repo: null,
        branch: null,
        state: 'done',
        finishedAt: '2026-10-22T10:20:00.000Z',
      }),
    ]);
    mount(newClient(), {
      attachments: [attachment(start({ kind: 'research', repo: null, branch: null }))],
    });
    await waitFor(() => expect(card()).toHaveAttribute('data-state', 'finished'));
    expect(line()).toHaveTextContent('Finished the research');
    expect(card().querySelector('code')).toBeNull();
  });

  it('shows the loader of a live agent in its line, not a stock spinner', () => {
    deferredList();
    mount(newClient());
    expect(within(line()).getByTestId('agent-loader')).toBeInTheDocument();
    expect(card().querySelector('.animate-spin, .motion-safe\\:animate-spin')).toBeNull();
  });
});

describe("the agent's cost on its card (LOR-724)", () => {
  const cost = () => screen.getByTestId('agent-launch-cost');

  it('shows what a running agent reports so far, live', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({ identifier: 'LOR-1', liveUsage: { costUsd: 0.4321 } }),
    ]);
    mount(client);
    expect(cost()).toHaveTextContent('Cost so far $0.43');
    expect(cost()).toHaveAttribute('data-cost', 'live');
  });

  it('shows the final cost once the agent ended, not the progress it left behind', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({
        identifier: 'LOR-1',
        state: 'done',
        finishedAt: '2026-10-22T10:30:00.000Z',
        usage: { costUsd: 0.5 },
        liveUsage: { costUsd: 0.25 },
      }),
    ]);
    mount(client);
    expect(cost()).toHaveTextContent('Cost $0.50');
    expect(cost()).not.toHaveTextContent('so far');
    expect(cost()).toHaveAttribute('data-cost', 'final');
  });

  it('says the agent reported none, never a zero, when it ended without a cost', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({
        identifier: 'LOR-1',
        state: 'done',
        finishedAt: '2026-10-22T10:30:00.000Z',
        usage: { inputTokens: 10, costUsd: null },
      }),
    ]);
    mount(client);
    expect(cost()).toHaveTextContent('The agent reported no cost');
    expect(cost()).not.toHaveTextContent('$');
    expect(cost()).toHaveAttribute('data-cost', 'none');
  });

  it('says none is reported yet while a running agent has said no cost', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [summary({ identifier: 'LOR-1' })]);
    mount(client);
    expect(cost()).toHaveTextContent('No cost reported yet');
  });

  it('draws a reported cost of zero as a cost', () => {
    const client = newClient();
    client.setQueryData(runsOfConversationKey(CONV), [
      summary({
        identifier: 'LOR-1',
        state: 'done',
        finishedAt: '2026-10-22T10:30:00.000Z',
        usage: { costUsd: 0 },
      }),
    ]);
    mount(client);
    expect(cost()).toHaveTextContent('Cost $0.00');
  });

  it('draws no cost before the card knows its run', () => {
    deferredList();
    mount(newClient());
    expect(screen.queryByTestId('agent-launch-cost')).not.toBeInTheDocument();
  });
});
