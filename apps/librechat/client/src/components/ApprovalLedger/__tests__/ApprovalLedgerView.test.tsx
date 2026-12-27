import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import ApprovalLedgerView from '../ApprovalLedgerView';
import { STATE_LABEL_KEY, STATE_LOOK } from '../LedgerRows';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const en = require('~/locales/en/translation.json') as Record<string, string>;
import type { LedgerPage, LedgerRow } from '../types';
import store from '~/store';
import { formatDay } from '~/utils/format';

/** The real strings of both locales, with named values filled in the way i18next does. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const it = require('~/locales/it/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) => {
      const table = (globalThis as { __lang?: string }).__lang === 'it' ? it : en;
      const plural =
        values?.count === undefined
          ? undefined
          : table[`${key}_${values.count === 1 ? 'one' : 'other'}`];
      return (plural ?? table[key] ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_match: string, name: string) => String(values?.[name] ?? ''),
      );
    },
  };
});
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
/** The list of what waits is its own component, with its own specs (`WaitingSection.spec.tsx`). */
jest.mock('../WaitingSection', () => () => null);
jest.mock('@librechat/client', () => ({
  StatusBadge: jest.requireActual('@librechat/client').StatusBadge,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  useMediaQuery: () => false,
}));

const mockUseApprovalLedger = jest.fn();
jest.mock('../useApprovalLedger', () => ({
  useApprovalLedger: (...args: unknown[]) => mockUseApprovalLedger(...args),
}));

const row = (over: Partial<LedgerRow>): LedgerRow => ({
  id: 'r1',
  decidedAt: '2026-10-06T12:32:00.000Z',
  tool: 'send_gmail_message',
  server: 'gws-personal',
  decision: 'approve',
  state: 'approved',
  outcome: 'done',
  withheld: null,
  reason: null,
  who: { name: 'Luca', own: true },
  voice: 'Vera',
  conversation: { id: 'convo-1', exists: true },
  ...over,
});

const ROWS: LedgerRow[] = [
  row({}),
  row({
    id: 'r2',
    tool: 'refund_charge',
    server: 'stripe-production',
    decision: 'reject',
    state: 'rejected',
    outcome: null,
    reason: 'wrong customer',
    who: { name: 'Anna Conti', own: false },
    voice: 'Seaview',
    conversation: null,
    decidedAt: '2026-10-05T16:47:00.000Z',
  }),
  row({
    id: 'r3',
    tool: 'createJiraIssue',
    server: 'jira-seaview',
    decision: 'edit',
    state: 'edited',
    conversation: { id: 'gone', exists: false },
  }),
];

const page = (over: Partial<LedgerPage> = {}): LedgerPage => ({
  scope: 'all',
  rows: ROWS,
  counts: { all: 3, approved: 1, edited: 1, rejected: 1, answered: 0, pending: 0 },
  nextCursor: null,
  startedAt: '2026-10-04T09:00:00.000Z',
  ...over,
});

const query = (over: Record<string, unknown> = {}) => ({
  data: { pages: [page()] },
  isLoading: false,
  isError: false,
  refetch: jest.fn(),
  hasNextPage: false,
  fetchNextPage: jest.fn(),
  isFetchingNextPage: false,
  ...over,
});

const localDate = (iso: string, locale: string) => formatDay(iso, locale);

function renderView(lang = 'en-US') {
  (globalThis as { __lang?: string }).__lang = lang.startsWith('it') ? 'it' : 'en';
  return render(
    <RecoilRoot initializeState={({ set }) => set(store.lang, lang)}>
      <MemoryRouter>
        <ApprovalLedgerView />
      </MemoryRouter>
    </RecoilRoot>,
  );
}

describe('ApprovalLedgerView', () => {
  beforeEach(() => {
    mockUseApprovalLedger.mockReset();
    mockUseApprovalLedger.mockReturnValue(query());
  });

  it('draws the columns in the decided order, one row and one card per decision', () => {
    renderView();

    const table = screen.getByTestId('ledger-table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['When', 'What', 'Decision', 'Who', 'Conversation']);
    expect(screen.getAllByTestId('ledger-row')).toHaveLength(3);
    expect(screen.getAllByTestId('ledger-card')).toHaveLength(3);
  });

  it('shows the decision as a state, never as the stored code', () => {
    renderView();

    const first = screen.getAllByTestId('ledger-row')[0];
    const states = screen.getAllByTestId('ledger-row').map((r) => {
      const chip = within(r).getByTestId('ledger-decision');
      return [chip.getAttribute('data-state'), chip.textContent];
    });
    expect(states).toEqual([
      ['approved', 'Approved'],
      ['rejected', 'Rejected'],
      ['edited', 'Edited'],
    ]);
    expect(first.textContent).not.toMatch(/\bapprove\b|\breject\b/);
  });

  it('gives every state its own colour and icon, and the filter says the same word as the chip', () => {
    renderView();

    const looks = new Map<string, string>();
    for (const state of ['approved', 'edited', 'rejected', 'answered', 'pending'] as const) {
      const filter = screen.getByTestId(`ledger-filter-${state}`);
      const icon = filter.querySelector('svg');
      expect(icon).not.toBeNull();
      const { tone } = STATE_LOOK[state];
      looks.set(state, `${tone}|${icon?.innerHTML}`);
      // The word is the chip's own, said by the filter beside its count.
      expect(filter.textContent).toBe(
        `${en[STATE_LABEL_KEY[state]]}${state === 'rejected' || state === 'approved' || state === 'edited' ? 1 : 0}`,
      );
    }
    expect(new Set(looks.values()).size).toBe(5);
    expect(new Set([...looks.values()].map((look) => look.split('|')[0])).size).toBe(5);
    const chips = screen.getAllByTestId('ledger-row').map((r) => {
      const chip = within(r).getByTestId('ledger-decision');
      return [
        chip.getAttribute('data-state'),
        chip.getAttribute('data-tone'),
        chip.querySelector('svg')?.innerHTML,
      ];
    });
    for (const [state, tone, icon] of chips) {
      expect(`${tone}|${icon}`).toBe(looks.get(state as string));
    }
  });

  it('says the same Italian word in the filter and in the chip', () => {
    renderView('it-IT');

    const rejected = within(screen.getAllByTestId('ledger-row')[1]).getByTestId('ledger-decision');
    expect(rejected.textContent).toBe('Rifiutata');
    expect(screen.getByTestId('ledger-filter-rejected').textContent).toBe('Rifiutata1');
    expect(screen.getByTestId('ledger-filter-edited').textContent).toBe('Modificata1');
  });

  it('shows the tool title and the stored summary, and still renders a row without one', () => {
    const withSummary = row({
      summary: { recipients: { count: 3, domains: ['acme.com', 'gmail.com'] }, amount: '120 EUR' },
    });
    mockUseApprovalLedger.mockReturnValue(
      query({ data: { pages: [page({ rows: [withSummary, ROWS[1]] })] } }),
    );
    renderView();

    const [first, second] = screen.getAllByTestId('ledger-row');
    expect(first.textContent).toContain('Send gmail message');
    expect(within(first).getByTestId('ledger-facts').textContent).toBe(
      '3 recipients at acme.com, gmail.com · Amount 120 EUR',
    );
    expect(within(second).queryByTestId('ledger-facts')).toBeNull();
    expect(second.textContent).toContain('Refund charge');
  });

  it('names a message by who it went to and what came of it, never by its tool', () => {
    const sent = row({
      tool: 'MessageSendText',
      message: { channel: 'WhatsApp', count: 1, to: 'Ada Rossi' },
      asked: { ask: 'Use "Message send text" of WhatsApp?', done: 'Done' },
    });
    mockUseApprovalLedger.mockReturnValue(query({ data: { pages: [page({ rows: [sent] })] } }));
    renderView();

    const [only] = screen.getAllByTestId('ledger-row');
    expect(only.textContent).toContain('Message to Ada Rossi on WhatsApp');
    expect(only.textContent).toContain('Sent');
    expect(only.textContent).not.toMatch(/send text/i);
  });

  it('names who decided, in which voice, and quotes a reject reason', () => {
    renderView();

    const [, rejected] = screen.getAllByTestId('ledger-row');
    expect(rejected.textContent).toContain('Anna Conti');
    expect(rejected.textContent).toContain('voice Seaview');
    expect(rejected.textContent).toContain('Reason: wrong customer');
    expect(rejected.textContent).toContain('stripe-production');
  });

  it('opens the conversation only on the viewer’s own rows that still exist', () => {
    renderView();

    const [own, other, gone] = screen.getAllByTestId('ledger-row');
    expect(within(own).getByTestId('ledger-open').getAttribute('href')).toBe('/c/convo-1');
    expect(within(other).queryByTestId('ledger-open')).toBeNull();
    expect(other.textContent).toContain('Only the person who decided can open it');
    expect(within(gone).queryByTestId('ledger-open')).toBeNull();
    expect(gone.textContent).toContain('Conversation deleted');
  });

  it('says when the ledger starts, through Intl', () => {
    renderView('en-US');

    expect(screen.getByRole('note').textContent).toBe(
      `The ledger starts on ${localDate('2026-10-04T09:00:00.000Z', 'en-US')}: approvals before that day were not recorded.`,
    );
  });

  it('speaks Italian with every string a key: no key name reaches the page', () => {
    const { container } = renderView('it-IT');

    expect(
      within(screen.getByTestId('ledger-table'))
        .getAllByRole('columnheader')
        .map((th) => th.textContent),
    ).toEqual(['Quando', 'Cosa', 'Decisione', 'Chi', 'Conversazione']);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      'Registro delle approvazioni',
    );
    expect(screen.getByRole('note').textContent).toBe(
      `Il registro parte dal ${localDate('2026-10-04T09:00:00.000Z', 'it-IT')}: le approvazioni precedenti non sono state registrate.`,
    );
    expect(container.textContent).toContain('Modificata');
    expect(container.textContent).toContain('Azione non eseguita: rifiutata');
    expect(container.textContent).not.toMatch(/com_ledger_/);
  });

  it('asks for the state a chip names, and clears back to all', () => {
    renderView();

    fireEvent.click(screen.getByTestId('ledger-filter-rejected'));
    expect(mockUseApprovalLedger).toHaveBeenLastCalledWith({ state: 'rejected', q: '' });
    expect(screen.getByTestId('ledger-filter-rejected').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('ledger-filter-all'));
    expect(mockUseApprovalLedger).toHaveBeenLastCalledWith({ state: null, q: '' });
  });

  it('shows the counts of every state on its chip', () => {
    renderView();

    expect(screen.getByTestId('ledger-filter-all').textContent).toBe('All3');
    expect(screen.getByTestId('ledger-filter-rejected').textContent).toBe('Rejected1');
    expect(screen.getByTestId('ledger-filter-pending').textContent).toBe('No result yet0');
  });

  it('guides an empty ledger instead of drawing an empty table', () => {
    mockUseApprovalLedger.mockReturnValue(
      query({
        data: {
          pages: [
            page({
              rows: [],
              startedAt: null,
              counts: { all: 0, approved: 0, edited: 0, rejected: 0, answered: 0, pending: 0 },
            }),
          ],
        },
      }),
    );
    renderView();

    expect(screen.getByText('No approvals recorded yet')).toBeTruthy();
    expect(screen.queryByTestId('ledger-table')).toBeNull();
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('says a filter matched nothing and clears it', () => {
    mockUseApprovalLedger.mockReturnValue(query({ data: { pages: [page({ rows: [] })] } }));
    renderView();

    expect(screen.getByText(/No decision matches/)).toBeTruthy();
    fireEvent.click(screen.getByText('Clear filters'));
    expect(mockUseApprovalLedger).toHaveBeenLastCalledWith({ state: null, q: '' });
  });

  it('says it could not load and offers the retry', () => {
    const refetch = jest.fn();
    mockUseApprovalLedger.mockReturnValue(query({ data: undefined, isError: true, refetch }));
    renderView();

    expect(screen.getByRole('alert').textContent).toContain('could not be loaded');
    fireEvent.click(screen.getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
  });

  it('shows the shared loader while loading', () => {
    mockUseApprovalLedger.mockReturnValue(query({ data: undefined, isLoading: true }));
    renderView();

    expect(screen.getByRole('status').getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('loading').textContent).toBe('Loading the ledger');
  });

  it('loads older decisions on request', () => {
    const fetchNextPage = jest.fn();
    mockUseApprovalLedger.mockReturnValue(query({ hasNextPage: true, fetchNextPage }));
    renderView();

    fireEvent.click(screen.getByText('Show older decisions'));
    expect(fetchNextPage).toHaveBeenCalled();
  });

  it('says whose decisions the page lists', () => {
    renderView();
    expect(screen.getByText(/Everything Vera asked first/)).toBeTruthy();

    mockUseApprovalLedger.mockReturnValue(query({ data: { pages: [page({ scope: 'own' })] } }));
    renderView();
    expect(screen.getByText(/What you decided when Vera asked first/)).toBeTruthy();
  });
});
