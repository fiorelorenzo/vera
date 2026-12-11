import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MachineWizardHost } from '../machines/ConnectMachineWizard';
import type { Flag, Machine, MachinesAnswer, PairRequest, Ticket } from '../machines/model';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      ((globalThis as { __lang?: string }).__lang === 'it' ? it : en)[key]?.replace(
        /\{\{(\w+)\}\}/g,
        (_m: string, name: string) => String(values?.[name] ?? ''),
      ) ?? key,
  };
});

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockDelete = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const ALL = { memory: true, skills: true, rules: true, connectors: true };
const EVERYTHING: Flag[] = ['memory', 'skills', 'rules', 'connectors'];
const MIN = 60_000;

const EXISTING: Machine = {
  id: 'devbox',
  name: 'devbox',
  os: 'Linux',
  hostname: 'dev',
  createdAt: '2026-11-01T10:00:00Z',
  lastSeenAt: null,
  lastSyncAt: '2026-11-19T10:00:00Z',
  clientVersion: '0.1.0',
  agents: [],
  receives: ALL,
  keyPrefix: 'vm_00000000',
  memoryOnly: false,
  revokedAt: null,
  skills: null,
  revision: null,
  hooks: { 'reflect-gate': true, 'gmail-format-guard': true, 'ui-render-reminder': true },
  hookStates: [],
  hooksChangedAt: null,
};
const KEY_ONLY: Machine = {
  ...EXISTING,
  id: 'memory-0123abcd',
  name: 'old laptop',
  receives: { memory: true, skills: false, rules: false },
  memoryOnly: true,
};

let listed: Machine[];
let waiting: PairRequest[];
let ticketsMade = 0;

const request = (over: Partial<PairRequest> = {}): PairRequest => ({
  id: 'a'.repeat(24),
  // The first ticket a test makes.
  ticketId: '1'.repeat(24),
  code: '7K2P-QX4M',
  name: 'workstation',
  receives: ALL,
  hostname: 'dev-ws',
  os: 'Linux',
  agents: [],
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 10 * MIN).toISOString(),
  ...over,
});

/** The machine the pairing makes once the person approves and the machine collects its key. */
const created = (over: Partial<Machine> = {}): Machine => ({
  ...EXISTING,
  id: 'workstation',
  name: 'workstation',
  createdAt: new Date().toISOString(),
  lastSyncAt: null,
  agents: [
    { name: 'omp', version: '19.0.1', configured: ALL },
    { name: 'aider', configured: { memory: false, skills: false, rules: false } },
  ],
  ...over,
});

const onClose = jest.fn();

const open = (props: { replacesId?: string | null; offered?: Flag[] } = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MachineWizardHost
        replacesId={props.replacesId ?? null}
        offered={props.offered ?? EVERYTHING}
        lang="en"
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
};

/** Types a name and presses Next: the ticket is made, and the command is shown. */
const toCommand = async (name = 'workstation') => {
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: name } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  });
  await screen.findByTestId('connect-command');
};

const tick = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
  });

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockDelete.mockResolvedValue(undefined);
  (globalThis as { __lang?: string }).__lang = 'en';
  listed = [EXISTING];
  waiting = [];
  ticketsMade = 0;
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/machines') {
      const answer: MachinesAnswer = {
        machines: listed,
        memoryKeysAvailable: true,
        remotePath: '/api/machines/remote',
        rules: { openProposals: 0, currentRevision: null },
      };
      return Promise.resolve(answer);
    }
    if (url === '/api/machines/requests') return Promise.resolve({ requests: waiting });
    return Promise.reject(new Error(`unexpected GET ${url}`));
  });
  mockPost.mockImplementation((url: string, body: Record<string, unknown>) => {
    if (url === '/api/machines/tickets') {
      ticketsMade += 1;
      const made: Ticket = {
        ticket: `vt_${String(ticketsMade).repeat(64)}`,
        ticketId: String(ticketsMade).repeat(24),
        name: String(body.name),
        receives: body.receives as Ticket['receives'],
        expiresAt: new Date(Date.now() + 10 * MIN).toISOString(),
        ...(body.replaces ? { replaces: String(body.replaces) } : {}),
      };
      return Promise.resolve(made);
    }
    if (/\/api\/machines\/requests\/.+\/(approve|refuse)$/.test(url)) {
      return Promise.resolve({
        id: 'a'.repeat(24),
        state: url.endsWith('approve') ? 'approved' : 'refused',
      });
    }
    return Promise.reject(new Error(`unexpected POST ${url}`));
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('step 1: a name and what it receives', () => {
  it('has the name, four boxes all on and a line of help each', async () => {
    open();
    expect(
      await screen.findByRole('heading', { name: 'Name it and choose what it gets' }),
    ).toBeInTheDocument();
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, true, true]);
    expect(screen.getByText('Its agents read and write your archive.')).toBeInTheDocument();
    expect(
      screen.getByText(/get the connectors you have in the assistant, under the same names/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Changes its agents suggest come to you as proposals/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('does not offer a box the role cannot see, and asks for the others only', async () => {
    open({ offered: ['memory'] });
    await screen.findByLabelText('Name');
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.queryByText('Your skills')).toBeNull();

    await toCommand('laptop');
    expect(mockPost).toHaveBeenCalledWith('/api/machines/tickets', {
      name: 'laptop',
      receives: { memory: true, skills: false, rules: false, connectors: false },
    });
  });

  it('sends connectors in the ticket and lets the person leave them off', async () => {
    open();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'laptop' } });
    fireEvent.click(screen.getAllByRole('checkbox')[3]);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    expect(mockPost).toHaveBeenCalledWith('/api/machines/tickets', {
      name: 'laptop',
      receives: { memory: true, skills: true, rules: true, connectors: false },
    });
  });

  it('will not go on with every box off', async () => {
    open();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'x' } });
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
  });

  it('says so when three commands are already waiting', async () => {
    mockPost.mockRejectedValue({ response: { status: 409, data: { code: 'TOO_MANY_TICKETS' } } });
    open();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'x' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    expect(await screen.findByText(/You already have three commands waiting/)).toBeInTheDocument();
    expect(screen.queryByTestId('connect-command')).toBeNull();
  });
});

describe('step 2: the command', () => {
  it('shows the command with the ticket, a copy, the script to read and the expiry, and holds no key', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    open();
    await toCommand();

    const command = `sh -c "$(curl -fsSL ${window.location.origin}/connect.sh)" -- vt_${'1'.repeat(64)}`;
    expect(screen.getByTestId('connect-command')).toHaveTextContent(command, {
      normalizeWhitespace: false,
    });
    expect(document.body).not.toHaveTextContent(/vm_[a-f0-9]{8}/);
    expect(screen.getByRole('link', { name: 'Read the script' })).toHaveAttribute(
      'href',
      `${window.location.origin}/connect.sh`,
    );
    expect(screen.getByTestId('ticket-expiry')).toHaveTextContent(/Single use, valid until/);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    });
    expect(writeText).toHaveBeenCalledWith(command);
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('keeps the manual steps closed until they are opened, and a key never appears in them', async () => {
    open();
    await toCommand();
    expect(screen.queryByTestId('manual-omp')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Prefer to set it up by hand/ }));
    expect(screen.getByTestId('manual-omp')).toHaveTextContent('/api/machines/remote/memory');
    expect(screen.getByTestId('manual-omp')).toHaveTextContent('apiToken: <key>');
    expect(document.body).not.toHaveTextContent(/vm_[a-f0-9]{8}/);
  });

  it('offers a new command once the ticket has expired, and the new one replaces it', async () => {
    open();
    await toCommand();
    expect(screen.queryByText('This command has expired.')).toBeNull();

    await tick(10 * MIN + 1000);
    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent('This command has expired.');
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();

    await act(async () => {
      fireEvent.click(within(warning).getByRole('button', { name: 'Make a new command' }));
    });
    await waitFor(() => expect(ticketsMade).toBe(2));
    expect(screen.queryByText('This command has expired.')).toBeNull();
    expect(screen.getByTestId('connect-command')).toHaveTextContent(`vt_${'2'.repeat(64)}`);
    expect(screen.getByTestId('ticket-expiry')).toBeInTheDocument();
  });

  it('moves to the approval by itself when the machine asks', async () => {
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    expect(await screen.findByTestId('pair-code')).toHaveTextContent('7K2P-QX4M');
  });
});

describe('step 3: approving the request', () => {
  it('waits with the brand mark, then shows the code large with Approve and the way to say it is not mine', async () => {
    open();
    await toCommand();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    const waitingFor = await screen.findByTestId('loading');
    expect(waitingFor).toHaveAttribute('aria-busy', 'true');
    expect(waitingFor.querySelector('svg')).not.toBeNull();
    expect(screen.getByText('Waiting for the machine to ask')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();

    waiting = [request()];
    await tick(2000);
    const code = await screen.findByTestId('pair-code');
    expect(code).toHaveTextContent('7K2P-QX4M');
    expect(screen.getByText(/Asked by "dev-ws" on Linux/)).toBeInTheDocument();
    expect(screen.getByText(/Check that this is the code its terminal shows/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'It is not mine' })).toBeInTheDocument();
  });

  it("does not take another machine's request for its own", async () => {
    open();
    await toCommand('workstation');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    // Another ticket's request, with the same name and what it replaces, comes first: only the ticket's id says whose is whose.
    waiting = [
      request({ id: 'b'.repeat(24), ticketId: '9'.repeat(24), code: 'ZZZZ-ZZZZ' }),
      request(),
    ];
    await tick(2000);
    expect(await screen.findByTestId('pair-code')).toHaveTextContent('7K2P-QX4M');
    expect(screen.queryByText('ZZZZ-ZZZZ')).toBeNull();

    // And alone, it is not taken for this ticket's.
    waiting = [request({ id: 'b'.repeat(24), ticketId: '9'.repeat(24), code: 'ZZZZ-ZZZZ' })];
    await tick(2000);
    expect(
      await screen.findByText('That request has expired, or it was answered already.'),
    ).toBeInTheDocument();
  });

  it("refuses a request that is not the person's: the answer is sent and the ticket is burned", async () => {
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    await screen.findByTestId('pair-code');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'It is not mine' }));
    });
    expect(mockPost).toHaveBeenCalledWith(`/api/machines/requests/${'a'.repeat(24)}/refuse`, {});
    expect(await screen.findByText(/Refused\. That command is burned/)).toBeInTheDocument();
    expect(screen.queryByTestId('pair-code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();

    // The head burned that ticket: its request is not on the list any more.
    waiting = [];
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Make a new command' }));
    });
    await waitFor(() => expect(ticketsMade).toBe(2));
    expect(await screen.findByTestId('connect-command')).toHaveTextContent(`vt_${'2'.repeat(64)}`);
  });

  it('says so when the request is gone before it is answered', async () => {
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    await screen.findByTestId('pair-code');

    waiting = [];
    await tick(2000);
    expect(
      await screen.findByText('That request has expired, or it was answered already.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Make a new command' })).toBeInTheDocument();
  });

  it('says so when approving finds the request already gone', async () => {
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    await screen.findByTestId('pair-code');
    mockPost.mockRejectedValueOnce({
      response: { status: 404, data: { code: 'REQUEST_NOT_FOUND' } },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    expect(
      await screen.findByText('That request has expired, or it was answered already.'),
    ).toBeInTheDocument();
  });
});

describe('step 4: the result per agent', () => {
  const approved = async () => {
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    await screen.findByTestId('pair-code');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    expect(mockPost).toHaveBeenCalledWith(`/api/machines/requests/${'a'.repeat(24)}/approve`, {});
    waiting = [];
  };

  it("waits for the machine's first report, then shows what it set up for each agent", async () => {
    await approved();
    expect(
      await screen.findByRole('heading', { name: 'workstation is connected' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Waiting for workstation to report what it found')).toBeInTheDocument();

    // The row exists once the machine collects its key, but it has reported nothing yet.
    listed = [EXISTING, created()];
    await tick(2000);
    expect(screen.getByText('Waiting for workstation to report what it found')).toBeInTheDocument();

    listed = [
      EXISTING,
      created({
        lastSyncAt: new Date().toISOString(),
        agents: [
          { name: 'omp', version: '19.0.1', configured: ALL },
          { name: 'aider', configured: { memory: false, skills: false, rules: false } },
        ],
      }),
    ];
    await tick(2000);
    const table = await screen.findByRole('table');
    const row = (agent: string) => within(table).getByRole('row', { name: new RegExp(agent) });
    expect(row('omp')).toHaveTextContent('yes');
    expect(row('aider')).toHaveTextContent('not yet');
    // An agent that is missing something is named, rather than saying all is on the machine.
    expect(
      screen.getByText('Not fully set up on: aider. The machine tries again at its next sync.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/The skills and rules are on the machine already/)).toBeNull();
    expect(screen.queryByTestId('loading')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says the skills and rules are on the machine when every agent has what it should', async () => {
    await approved();
    listed = [
      EXISTING,
      created({
        lastSyncAt: new Date().toISOString(),
        agents: [{ name: 'omp', version: '19.0.1', configured: ALL }],
      }),
    ];
    await tick(2000);
    expect(
      await screen.findByText(/The skills and rules are on the machine already/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Not fully set up/)).toBeNull();
  });

  it('says the machine will show its agents after its first sync when 60 seconds pass without a report', async () => {
    await approved();
    listed = [EXISTING, created()];
    await tick(30_000);
    expect(screen.getByText('Waiting for workstation to report what it found')).toBeInTheDocument();
    await tick(31_000);
    expect(
      await screen.findByText(
        /workstation is connected\. It will show its agents after its first sync/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('loading')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('is not fooled by a machine that was already in the list with the same name', async () => {
    listed = [{ ...EXISTING, name: 'workstation', id: 'workstation-old' }];
    open();
    await toCommand();
    waiting = [request()];
    await tick(2000);
    await screen.findByTestId('pair-code');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    await tick(4000);
    expect(screen.getByText('Waiting for workstation to report what it found')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

describe('completing a memory key', () => {
  it("starts with the key's name and sends the key it replaces with the ticket", async () => {
    listed = [EXISTING, KEY_ONLY];
    open({ replacesId: 'memory-0123abcd' });
    expect(await screen.findByLabelText('Name')).toHaveValue('old laptop');
    await toCommand('old laptop');
    expect(mockPost).toHaveBeenCalledWith('/api/machines/tickets', {
      name: 'old laptop',
      receives: ALL,
      replaces: 'memory-0123abcd',
    });
  });
});

describe('in Italian', () => {
  it('says the steps and the buttons in Italian', async () => {
    (globalThis as { __lang?: string }).__lang = 'it';
    open();
    expect(
      await screen.findByRole('heading', { name: 'Dalle un nome e scegli cosa riceve' }),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Nome'), { target: { value: 'dev' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Avanti' }));
    });
    expect(await screen.findByRole('button', { name: 'Copia' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Leggi lo script' })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Avanti' }));
    });
    expect(screen.getByRole('button', { name: 'Approva' })).toBeInTheDocument();
    waiting = [request({ name: 'dev' })];
    await tick(2000);
    expect(await screen.findByRole('button', { name: 'Non è la mia' })).toBeInTheDocument();
  });
});

const getCount = (url: string) => mockGet.mock.calls.filter((call) => call[0] === url).length;
const toApprove = async () => {
  await toCommand();
  waiting = [request()];
  await tick(2000);
  await screen.findByTestId('pair-code');
};

describe('the pairing code, read aloud', () => {
  it('spells the code character by character and is described by the intro, keeping the visible code', async () => {
    open();
    await toApprove();
    const code = screen.getByTestId('pair-code');
    expect(code).toHaveTextContent('7K2P-QX4M');
    expect(code).toHaveAttribute('role', 'img');
    expect(code).toHaveAttribute('aria-label', '7, K, 2, P, Q, X, 4, M');
    const intro = screen.getByText(/Check that this is the code its terminal shows/);
    expect(intro.id).not.toBe('');
    expect(code).toHaveAttribute('aria-describedby', intro.id);
  });
});

describe('polling', () => {
  it('stops asking for requests once the ticket expired and no request was seen', async () => {
    open();
    await toCommand();
    await tick(10 * MIN + 1000);
    await screen.findByRole('alert');
    const calls = getCount('/api/machines/requests');
    expect(calls).toBeGreaterThan(0);
    await tick(20_000);
    expect(getCount('/api/machines/requests')).toBe(calls);
  });

  it('stops asking for the machine once it reported, without waiting for the 60 seconds', async () => {
    open();
    await toApprove();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    waiting = [];
    listed = [
      EXISTING,
      created({ lastSyncAt: new Date().toISOString(), agents: [{ name: 'omp', configured: ALL }] }),
    ];
    await tick(2000);
    await screen.findByRole('table');
    const calls = getCount('/api/machines');
    await tick(20_000);
    expect(getCount('/api/machines')).toBe(calls);
  });
});

describe('keeping the list fresh', () => {
  it('reads the machines again when the request is approved', async () => {
    open();
    await toApprove();
    const before = getCount('/api/machines');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    await waitFor(() => expect(getCount('/api/machines')).toBeGreaterThan(before));
  });

  it('reads the machines again when the wizard is closed, and then closes', async () => {
    open();
    await screen.findByLabelText('Name');
    const before = getCount('/api/machines');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(getCount('/api/machines')).toBeGreaterThan(before));
  });

  it('reads the machines again when Done closes the last step', async () => {
    open();
    await toApprove();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    });
    listed = [
      EXISTING,
      created({ lastSyncAt: new Date().toISOString(), agents: [{ name: 'omp', configured: ALL }] }),
    ];
    await tick(2000);
    await screen.findByRole('table');
    const before = getCount('/api/machines');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(getCount('/api/machines')).toBeGreaterThan(before));
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe('focus on a new command', () => {
  it('moves to the new command after the old one expired', async () => {
    open();
    await toCommand();
    await tick(10 * MIN + 1000);
    const warning = await screen.findByRole('alert');
    await act(async () => {
      fireEvent.click(within(warning).getByRole('button', { name: 'Make a new command' }));
    });
    await waitFor(() => expect(screen.getByTestId('connect-command')).toHaveFocus());
    expect(screen.getByTestId('connect-command')).toHaveTextContent(`vt_${'2'.repeat(64)}`);
  });

  it('moves to the new command after a refusal', async () => {
    open();
    await toApprove();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'It is not mine' }));
    });
    waiting = [];
    const again = await screen.findByRole('button', { name: 'Make a new command' });
    await act(async () => {
      fireEvent.click(again);
    });
    await waitFor(() => expect(screen.getByTestId('connect-command')).toHaveFocus());
  });

  it('moves to the new command after the request was gone', async () => {
    open();
    await toApprove();
    waiting = [];
    await tick(2000);
    const again = await screen.findByRole('button', { name: 'Make a new command' });
    await act(async () => {
      fireEvent.click(again);
    });
    await waitFor(() => expect(screen.getByTestId('connect-command')).toHaveFocus());
  });
});

describe('leaving with an open ticket or request', () => {
  const revoked = (n: number) => `/api/machines/tickets/${String(n).repeat(24)}`;

  it('revokes the ticket when going back to the name, and the next command is a new ticket', async () => {
    open();
    await toCommand();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    });
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith(revoked(1)));
    expect(await screen.findByLabelText('Name')).toBeInTheDocument();
    expect(screen.queryByTestId('connect-command')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    expect(await screen.findByTestId('connect-command')).toHaveTextContent(`vt_${'2'.repeat(64)}`);
  });

  it('revokes the open ticket on Cancel from the command, before it leaves', async () => {
    open();
    await toCommand();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockDelete).toHaveBeenCalledWith(revoked(1));
    expect(mockDelete.mock.invocationCallOrder[0]).toBeLessThan(
      onClose.mock.invocationCallOrder[0],
    );
  });

  it('revokes the ticket on Cancel while it waits for the machine to ask', async () => {
    open();
    await toCommand();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    });
    await screen.findByTestId('loading');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockDelete).toHaveBeenCalledWith(revoked(1));
  });

  it('refuses the pending request on Cancel, before it leaves', async () => {
    open();
    await toApprove();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const refuse = mockPost.mock.calls.findIndex(
      (call) => call[0] === `/api/machines/requests/${'a'.repeat(24)}/refuse`,
    );
    expect(refuse).toBeGreaterThanOrEqual(0);
    expect(mockPost.mock.invocationCallOrder[refuse]).toBeLessThan(
      onClose.mock.invocationCallOrder[0],
    );
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('asks nothing of the head when Cancel leaves the first step', async () => {
    open();
    await screen.findByLabelText('Name');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('revokes nothing on Cancel once the ticket expired', async () => {
    open();
    await toCommand();
    await tick(10 * MIN + 1000);
    await screen.findByRole('alert');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
