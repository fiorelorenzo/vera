import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import UsageAlerts from '../usage/UsageAlerts';
import UsagePanel from '../usage/UsagePanel';
import UsageWindows from '../usage/UsageWindows';
import { EMPTY_STAGED } from '../ops';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { firstAgentName: 'Vera' } }),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const table = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const mockGet = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  apiBaseUrl: () => '',
  request: { get: (...args: unknown[]) => mockGet(...args) },
}));

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } }, logger: quiet })}
    >
      {ui}
    </QueryClientProvider>,
  );

const sums = (over = {}) => ({
  tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10 },
  costUsd: 1.5,
  subscriptionCostUsd: 0,
  billableCostUsd: 1.5,
  agentCostUsd: 0,
  agentSubscriptionCostUsd: 0,
  subscription: false,
  rows: 4,
  ...over,
});

const report = (over = {}) => ({
  from: '2026-09-23T00:00:00.000Z',
  to: '2026-10-23T00:00:00.000Z',
  groupBy: 'provider',
  scope: 'all',
  currency: 'USD',
  groups: [
    { key: 'anthropic', ...sums() },
    {
      key: 'plan',
      label: 'The plan',
      ...sums({ costUsd: 0.5, subscriptionCostUsd: 0.5, billableCostUsd: 0, subscription: true }),
    },
    { key: null, ...sums({ costUsd: 0.1, billableCostUsd: 0.1 }) },
  ],
  totals: sums({ costUsd: 2.1, subscriptionCostUsd: 0.5, billableCostUsd: 1.6 }),
  ...over,
});

describe('the ledger panel', () => {
  afterEach(() => jest.clearAllMocks());

  it("says how much of a conversation's cost its agents spent, as money and as what a plan would have cost", async () => {
    mockGet.mockResolvedValue(
      report({
        groupBy: 'conversation',
        groups: [
          {
            key: 'c-mixed',
            ...sums({
              costUsd: 1.5,
              subscriptionCostUsd: 0.4,
              billableCostUsd: 1.1,
              agentCostUsd: 0.9,
              agentSubscriptionCostUsd: 0.4,
            }),
          },
          {
            key: 'c-plan',
            ...sums({
              costUsd: 0.5,
              subscriptionCostUsd: 0.5,
              billableCostUsd: 0,
              subscription: true,
              agentCostUsd: 0.2,
              agentSubscriptionCostUsd: 0.2,
            }),
          },
          { key: 'c-none', ...sums() },
        ],
      }),
    );
    wrap(<UsagePanel scope="own" lang="en" defaultGroupBy="conversation" />);
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row');
    const agents = (name: string) =>
      within(
        rows.find((row) => within(row).queryByText(name) != null) as HTMLElement,
      ).queryByTestId('usage-agents');
    expect(agents('c-mixed')).toHaveTextContent('of which agents $0.50 + $0.40 would have cost');
    expect(agents('c-plan')).toHaveTextContent('of which agents $0.20 would have cost');
    expect(agents('c-none')).toBeNull();
  });

  it('asks the head for the chosen period, grouping and scope, and draws a grid with totals', async () => {
    mockGet.mockResolvedValue(report());
    wrap(<UsagePanel scope="all" lang="en" defaultGroupBy="provider" />);
    const table = await screen.findByRole('table');
    expect(mockGet.mock.calls[0][0]).toMatch(/\/api\/tenant\/usage\?.*groupBy=provider.*scope=all/);
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    // A plan's row says what it would have cost; a pay-per-use row says what it cost.
    const plan = within(table).getByRole('row', { name: /The plan/ });
    expect(plan).toHaveTextContent('would have cost');
    expect(plan).toHaveTextContent('$0.50');
    expect(within(table).getByRole('row', { name: /anthropic/ })).toHaveTextContent('$1.50');
    // A row the ledger could not tag is named, not blank.
    expect(within(table).getByRole('row', { name: /Not recorded/ })).toBeInTheDocument();
    const totals = screen.getByTestId('usage-totals');
    expect(totals).toHaveTextContent('$1.60');
    expect(totals).toHaveTextContent('1,560');
  });

  it('refetches for a period and a grouping, and offers the person grouping only to an administrator', async () => {
    mockGet.mockResolvedValue(report());
    const { unmount } = wrap(<UsagePanel scope="all" lang="en" defaultGroupBy="person" />);
    await screen.findByRole('table');
    fireEvent.click(screen.getByLabelText('7 days'));
    fireEvent.click(screen.getByLabelText('Model'));
    await waitFor(() => expect(mockGet.mock.calls.at(-1)?.[0]).toMatch(/groupBy=model/));
    expect(mockGet.mock.calls.at(-1)?.[0]).toMatch(/from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}/);
    expect(screen.getByLabelText('Person')).toBeInTheDocument();
    unmount();
    wrap(<UsagePanel scope="own" lang="en" defaultGroupBy="day" />);
    await screen.findByLabelText('Day');
    expect(screen.queryByLabelText('Person')).toBeNull();
  });

  it('reads nothing for a custom period that is not a range yet, and says so for a backwards one', async () => {
    mockGet.mockResolvedValue(report());
    wrap(<UsagePanel scope="all" lang="en" defaultGroupBy="day" />);
    await screen.findByRole('table');
    mockGet.mockClear();
    fireEvent.click(screen.getByLabelText('Custom'));
    expect(screen.getByText(/Pick the first and the last day/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-10-10' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-10-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('must not be after');
    expect(mockGet).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-10-12' } });
    await waitFor(() => expect(mockGet.mock.calls[0][0]).toMatch(/from=2026-10-10&to=2026-10-12/));
  });

  it('guides an empty period, and an error has a retry that asks again', async () => {
    mockGet.mockResolvedValueOnce(report({ groups: [] }));
    const { unmount } = wrap(<UsagePanel scope="own" lang="en" defaultGroupBy="day" />);
    expect(await screen.findByText('Nothing recorded in this period')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open a chat' })).toHaveAttribute('href', '/c/new');
    unmount();
    mockGet.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(report());
    wrap(<UsagePanel scope="own" lang="en" defaultGroupBy="day" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });
});

describe('the limit windows', () => {
  afterEach(() => jest.clearAllMocks());
  const reading = (used: number, id = '5h') => ({
    providerId: 'chatgpt',
    kind: 'subscription',
    service: 'codex',
    accountId: 'codex-ada.json',
    accountLabel: 'Ada work',
    who: 'ada@example.com',
    userId: 'u1',
    limits: [{ id, usedFraction: used, resetsAt: null }],
  });

  it('draws one bar per window with a colour, an icon and words: ok, warning at the first threshold, error at the second', async () => {
    mockGet.mockResolvedValue({
      at: '2026-10-22T10:00:00.000Z',
      alerts: [0.8, 0.95],
      scope: 'all',
      readings: [reading(0.5), reading(0.82, '7d'), reading(0.97, 'budget')],
    });
    wrap(<UsageWindows scope="all" lang="en" />);
    const meters = await screen.findAllByRole('meter');
    expect(meters.map((m) => m.getAttribute('aria-valuenow'))).toEqual(['50', '82', '97']);
    expect(meters[0]).toHaveAccessibleName('5-hour window');
    expect(meters[0].getAttribute('aria-valuetext')).toContain('Within limits');
    expect(meters[1].getAttribute('aria-valuetext')).toContain('Getting close');
    expect(meters[2].getAttribute('aria-valuetext')).toContain('Almost out');
    expect(screen.getAllByText(/Weekly window|Allowance/)).toHaveLength(2);
  });

  it('names each plan account by its plan, its label and its owner, and keeps two accounts of one person apart', async () => {
    mockGet.mockResolvedValue({
      at: null,
      alerts: [0.8, 0.95],
      scope: 'all',
      readings: [
        reading(0.2),
        { ...reading(0.4), accountId: 'codex-ada2.json', accountLabel: 'Ada spare' },
        {
          ...reading(0.1),
          service: 'claude',
          accountId: 'claude-bo.json',
          accountLabel: 'Bo',
          who: 'bo@example.com',
          userId: 'u2',
        },
      ],
    });
    wrap(<UsageWindows scope="all" lang="en" />);
    const rows = await screen.findAllByTestId('account-reading');
    expect(rows.map((row) => row.querySelector('p')?.textContent)).toEqual([
      'ChatGPT plan · Ada work · ada@example.com',
      'ChatGPT plan · Ada spare · ada@example.com',
      'Claude plan · Bo · bo@example.com',
    ]);
    expect(screen.getAllByRole('meter')).toHaveLength(3);
  });

  it('guides an empty list and names a plan that reported no limit', async () => {
    mockGet.mockResolvedValueOnce({ at: null, alerts: [0.8, 0.95], scope: 'own', readings: [] });
    const { unmount } = wrap(<UsageWindows scope="own" lang="en" />);
    expect(await screen.findByText('No limit has been read yet')).toBeInTheDocument();
    unmount();
    mockGet.mockResolvedValueOnce({
      at: null,
      alerts: [0.8, 0.95],
      scope: 'own',
      readings: [{ ...reading(0), limits: [] }],
    });
    wrap(<UsageWindows scope="own" lang="en" />);
    expect(await screen.findByText(/no limit yet/)).toBeInTheDocument();
  });
});

describe('the alert thresholds', () => {
  it('stages a valid list as fractions, and a bad one is explained and never staged', () => {
    const onChange = jest.fn();
    render(<UsageAlerts config={{}} staged={EMPTY_STAGED} canWrite onChange={onChange} />);
    const [first, second] = screen.getAllByRole('spinbutton');
    expect(first).toHaveValue(80);
    expect(second).toHaveValue(95);
    fireEvent.change(first, { target: { value: '70' } });
    expect(onChange).toHaveBeenLastCalledWith(['spend', 'alerts'], [0.7, 0.95]);
    onChange.mockClear();
    fireEvent.change(first, { target: { value: '96' } });
    expect(screen.getByRole('alert')).toHaveTextContent('higher than the one before');
    fireEvent.change(first, { target: { value: '0' } });
    expect(screen.getByRole('alert')).toHaveTextContent('1 to 100');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps at least one threshold and at most four', () => {
    const onChange = jest.fn();
    render(
      <UsageAlerts
        config={{ spend: { alerts: [0.5] } }}
        staged={EMPTY_STAGED}
        canWrite
        onChange={onChange}
      />,
    );
    expect(screen.queryByRole('button', { name: /Remove the alert/ })).toBeNull();
    for (let n = 0; n < 3; n += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Add a threshold' }));
    }
    expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Add a threshold' })).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(['spend', 'alerts'], [0.5, 0.55, 0.6, 0.65]);
  });

  it('is read-only without permission to change settings', () => {
    render(<UsageAlerts config={{}} staged={EMPTY_STAGED} canWrite={false} onChange={jest.fn()} />);
    expect(screen.getAllByRole('spinbutton').every((el) => (el as HTMLInputElement).disabled)).toBe(
      true,
    );
    expect(screen.getByText(/needs permission/)).toBeInTheDocument();
  });
});
