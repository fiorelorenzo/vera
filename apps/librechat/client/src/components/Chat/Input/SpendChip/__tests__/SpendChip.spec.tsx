import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import SpendChip from '../SpendChip';
import { conversationSpend } from '../spendModel';
import type { ConversationCostAnswer, NextAccount } from '../spendModel';

const CONV = '11111111-1111-4111-8111-111111111111';

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ''),
      ),
  };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));

let mockInUse: { ref: string | null } | null = { ref: 'plan/sonnet' };
let mockChoices: Array<{ ref: string; providerKind: string; providerService?: string }> = [];
jest.mock('../../ModelChoice/useModelChoice', () => ({
  __esModule: true,
  default: () => ({ inUse: mockInUse }),
  useModelGroups: () => ({ choices: mockChoices }),
}));

let mockLedger: ConversationCostAnswer | undefined;
let mockRuns: Array<Record<string, unknown>> = [];
let mockNext: { account: NextAccount | null; none: boolean; isLoading?: boolean };
jest.mock('../useSpend', () => ({
  useConversationSpend: () => ({
    spend: jest.requireActual('../spendModel').conversationSpend(mockLedger, mockRuns),
    isError: false,
    loaded: mockLedger != null,
  }),
  useNextAccount: () => {
    const { tightestWindow } = jest.requireActual('../spendModel');
    const alerts = [0.8, 0.95];
    return {
      ...mockNext,
      isError: false,
      isLoading: mockNext.isLoading ?? false,
      alerts,
      tightest: tightestWindow(mockNext.account?.windows, alerts),
    };
  },
}));

const ledger = (overrides: Partial<ConversationCostAnswer> = {}): ConversationCostAnswer => ({
  conversationId: CONV,
  currency: 'USD',
  costUsd: 0.0127,
  subscriptionCostUsd: 0.0047,
  billableCostUsd: 0.008,
  agentCostUsd: 0.006,
  agentSubscriptionCostUsd: 0.004,
  subscription: false,
  rows: 8,
  ...overrides,
});

const account: NextAccount = {
  service: 'claude',
  accountId: 'claude-ada@example.com.json',
  accountLabel: 'ada@example.com',
  reason: 'least-used',
  windows: [
    { id: '5h', utilization: 0.42, resetsAt: null },
    { id: '7d', utilization: 0.82, resetsAt: null },
  ],
};

const conversation = { conversationId: CONV, endpoint: 'agents', agent_id: 'a1' } as TConversation;
const mount = (value: TConversation | null = conversation) =>
  render(<SpendChip conversation={value} isSubmitting={false} />);

describe('SpendChip', () => {
  beforeEach(() => {
    mockInUse = { ref: 'plan/sonnet' };
    mockChoices = [
      { ref: 'plan/sonnet', providerKind: 'subscription', providerService: 'claude' },
      { ref: 'key/opus', providerKind: 'anthropic' },
    ];
    mockLedger = ledger();
    mockRuns = [];
    mockNext = { account, none: false };
  });

  it('draws the weekly window outside and the 5-hour window inside, each in its own state, and says every window in words', () => {
    mount();
    const button = screen.getByTestId('spend-chip-button');
    const rings = within(button).getAllByTestId('usage-ring');
    expect(rings.map((ring) => ring.getAttribute('data-window'))).toEqual(['7d', '5h']);
    expect(rings.map((ring) => ring.getAttribute('data-state'))).toEqual(['warning', 'ok']);
    const [outer, inner] = rings.map((ring) => Number(ring.getAttribute('r')));
    expect(outer).toBeGreaterThan(inner);
    expect(rings[0]).toHaveClass('text-status-warning');
    expect(rings[1]).toHaveClass('text-status-success');
    // Words, not only colour: the accessible name says how each window stands.
    expect(button).toHaveAccessibleName(/Claude plan · ada@example\.com/);
    expect(button).toHaveAccessibleName(/Weekly window: 82% used, Getting close/);
    expect(button).toHaveAccessibleName(/5-hour window: 42% used, Within limits/);
    expect(button).toHaveAccessibleName(/This chat has cost \$0\.01/);
  });

  it('shows the tightest percentage beside the rings in a warning, and the cost as an amount with no icon', () => {
    mount();
    const button = screen.getByTestId('spend-chip-button');
    expect(screen.getByTestId('spend-chip-percent')).toHaveTextContent('82%');
    expect(screen.getByTestId('spend-chip-percent')).toHaveClass('text-status-warning');
    expect(screen.getByTestId('spend-chip-total')).toHaveTextContent('$0.01');
    // The only drawing in the chip is the rings.
    expect(button.querySelectorAll('svg')).toHaveLength(1);
  });

  it('stays silent about the number while every window is within limits', () => {
    mockNext = {
      account: {
        ...account,
        windows: [
          { id: '5h', utilization: 0.1, resetsAt: null },
          { id: '7d', utilization: 0.61, resetsAt: null },
        ],
      },
      none: false,
    };
    mount();
    expect(screen.queryByTestId('spend-chip-percent')).toBeNull();
    expect(screen.getByTestId('spend-chip-button')).not.toHaveTextContent('%');
  });

  it('shows the number in the error colour once the tightest window passes the last alert', () => {
    mockNext = {
      account: {
        ...account,
        windows: [
          { id: '5h', utilization: 0.97, resetsAt: null },
          { id: '7d', utilization: 0.3, resetsAt: null },
        ],
      },
      none: false,
    };
    mount();
    expect(screen.getByTestId('spend-chip-percent')).toHaveTextContent('97%');
    expect(screen.getByTestId('spend-chip-percent')).toHaveClass('text-status-error');
    const rings = screen.getAllByTestId('usage-ring');
    expect(rings.map((ring) => ring.getAttribute('data-state'))).toEqual(['ok', 'error']);
  });

  it('draws one ring for an account with one window', () => {
    mockNext = {
      account: { ...account, windows: [{ id: '7d', utilization: 0.5, resetsAt: null }] },
      none: false,
    };
    mount();
    const rings = screen.getAllByTestId('usage-ring');
    expect(rings).toHaveLength(1);
    expect(rings[0]).toHaveAttribute('data-window', '7d');
  });

  it('draws no ring, only the amount, when the account reports no window but something was spent', () => {
    mockNext = { account: { ...account, windows: [] }, none: false };
    mount();
    expect(screen.queryByTestId('usage-rings')).toBeNull();
    expect(screen.getByTestId('spend-chip-button')).toHaveTextContent('$0.01');
  });

  it('draws the rings alone, with no amount, before anything is spent', () => {
    mockLedger = undefined;
    mount();
    expect(screen.getAllByTestId('usage-ring')).toHaveLength(2);
    expect(screen.queryByTestId('spend-chip-total')).toBeNull();
  });

  it('keeps an empty track so the popover stays reachable when there is no window and nothing spent', () => {
    mockLedger = undefined;
    mockNext = { account: { ...account, windows: [] }, none: false };
    mount();
    expect(screen.getByTestId('usage-rings')).toBeInTheDocument();
    expect(screen.queryByTestId('usage-ring')).toBeNull();
  });

  it('shows the small V, and no ring, only while the account is being asked', () => {
    mockLedger = undefined;
    mockNext = { account: null, none: false, isLoading: true };
    mount();
    const button = screen.getByTestId('spend-chip-button');
    expect(button.querySelectorAll('svg')).toHaveLength(1);
    expect(button.querySelector('circle')).toBeNull();
    expect(screen.queryByTestId('usage-rings')).toBeNull();
  });

  it('opens the account, every window and the cost with what was spent apart from what a plan would have cost', async () => {
    mount();
    await userEvent.click(screen.getByTestId('spend-chip-button'));
    expect(screen.getByTestId('spend-account')).toHaveTextContent('Claude plan · ada@example.com');
    expect(screen.getByText('5-hour window')).toBeInTheDocument();
    expect(screen.getByText('Weekly window')).toBeInTheDocument();
    expect(
      screen.getByText('Picked for the most room left among your accounts.'),
    ).toBeInTheDocument();
    const table = screen.getByTestId('spend-table');
    expect(within(table).getByText('Spent (API key)')).toBeInTheDocument();
    expect(within(table).getByText('Would have cost (plan)')).toBeInTheDocument();
    const turns = screen.getByTestId('spend-turns');
    expect(turns).toHaveTextContent('Chat turns');
    expect(turns).toHaveTextContent('$0.0060');
    expect(turns).toHaveTextContent('$0.0007');
    const agents = screen.getByTestId('spend-agents');
    expect(agents).toHaveTextContent('$0.0020');
    expect(agents).toHaveTextContent('$0.0040');
    expect(screen.getByTestId('spend-total')).toHaveTextContent('$0.01');
  });

  it('adds an agent that is still running to the total and says it is counted when it ends', async () => {
    mockRuns = [{ status: 'running', usage: null, liveUsage: { costUsd: 0.5 } }];
    mount();
    expect(screen.getByTestId('spend-chip-total')).toHaveTextContent('$0.51');
    await userEvent.click(screen.getByTestId('spend-chip-button'));
    expect(screen.getByTestId('spend-running')).toHaveTextContent('report $0.50 so far');
  });

  it('says a running agent has reported no cost instead of counting a zero', async () => {
    mockLedger = ledger({
      costUsd: 0,
      subscriptionCostUsd: 0,
      agentCostUsd: 0,
      agentSubscriptionCostUsd: 0,
    });
    mockRuns = [{ status: 'running', usage: null, liveUsage: null }];
    mount();
    await userEvent.click(screen.getByTestId('spend-chip-button'));
    expect(screen.getByTestId('spend-running')).toHaveTextContent('have reported no cost yet');
  });

  it('shows the cost alone on a model that is not on a plan, and no account section', async () => {
    mockInUse = { ref: 'key/opus' };
    mockNext = { account: null, none: false };
    mount();
    const button = screen.getByTestId('spend-chip-button');
    expect(button).toHaveTextContent('$0.01');
    expect(button).not.toHaveTextContent('%');
    expect(screen.queryByTestId('usage-rings')).toBeNull();
    await userEvent.click(button);
    expect(screen.queryByTestId('spend-account')).toBeNull();
    expect(screen.getByTestId('spend-table')).toBeInTheDocument();
  });

  it('tells a person without an account of the plan where to add one, once there is a cost to show', async () => {
    mockNext = { account: null, none: true };
    mount();
    await userEvent.click(screen.getByTestId('spend-chip-button'));
    expect(screen.getByTestId('spend-account-none')).toHaveTextContent(
      'You have no Claude plan account to spend. Add one in Settings, under Account.',
    );
  });

  it('shows nothing when no account is read and nothing was spent', () => {
    mockLedger = undefined;
    mockNext = { account: null, none: false };
    const { container } = mount();
    expect(container).toBeEmptyDOMElement();
  });
});

describe('the chip and the usage area agree', () => {
  it("shows the figure the conversation route answers, which is the Usage area's row for the conversation", () => {
    const answer = ledger();
    expect(conversationSpend(answer, []).totalUsd).toBe(answer.costUsd);
  });
});
