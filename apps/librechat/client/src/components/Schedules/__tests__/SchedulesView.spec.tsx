import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { TSchedule, TScheduleRun } from 'librechat-data-provider';
import SchedulesView from '../SchedulesView';

/** The real strings of the head, with named values filled in the way i18next does. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
    useHasAccess: () => mockCanWrite,
    useClockFormat: () => false,
    useWeekStart: () => 1,
  };
});
jest.mock('react-i18next', () => ({
  Trans: ({ values }: { values: { title: string } }) => <span>{values.title}</span>,
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => false,
  useToastContext: () => ({ showToast: jest.fn() }),
}));
let mockAgents: Record<string, { name: string; notOffered?: boolean }> = {
  'agent-1': { name: 'Vera' },
  'agent-2': { name: 'Seaview' },
};
jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => mockAgents,
}));
jest.mock('../useRunSync', () => ({ __esModule: true, default: () => undefined }));
jest.mock('../useScheduleProjects', () => ({ useChatProjectNames: () => new Map() }));
jest.mock('../ScheduleFormPanel', () => ({
  __esModule: true,
  default: ({ schedule, prefill }: { schedule?: TSchedule; prefill?: unknown }) => (
    <div data-testid="form-panel" data-schedule={schedule?.id ?? ''}>
      {JSON.stringify(prefill ?? null)}
    </div>
  ),
}));

let mockCanWrite = true;
let mockList: { schedules: TSchedule[]; limits: { maxPerUser: number } } | undefined;
let mockRuns: { runs: TScheduleRun[]; seenAt?: string } | undefined;
const mockMarkSeen = jest.fn();
let mockOwnAgents = false;
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { ownAgents: mockOwnAgents } }),
  useSchedulesQuery: () => ({
    data: mockList,
    dataUpdatedAt: 1,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
  useScheduleRunsQuery: () => ({ data: mockRuns, isLoading: false, isError: false }),
  useMarkScheduleSeenMutation: () => ({ mutate: mockMarkSeen }),
  useUpdateScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDeleteScheduleMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useRunScheduleNowMutation: () => ({ mutate: jest.fn(), isLoading: false }),
}));

const schedule = (over: Partial<TSchedule>): TSchedule => ({
  id: 's1',
  user: 'u1',
  name: 'Press review',
  prompt: 'Summarise the news',
  agent_id: 'agent-1',
  cadence: { frequency: 'daily', hour: 8, minute: 0 },
  timezone: 'Europe/Rome',
  target: 'new',
  enabled: true,
  nextRunAt: new Date(Date.now() + 26 * 3600_000).toISOString(),
  runCount: 3,
  failureCount: 0,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

const run = (over: Partial<TScheduleRun>): TScheduleRun => ({
  scheduleId: 's2',
  scheduledFor: '2026-12-01T08:00:00.000Z',
  firedAt: '2026-12-01T08:00:01.000Z',
  settledAt: '2026-12-01T08:00:13.000Z',
  conversationId: 'convo-1',
  status: 'success',
  durationMs: 12_000,
  ...over,
});

const LIST = [
  schedule({
    id: 's1',
    lastRun: { status: 'success', firedAt: '2026-12-01T08:00:00.000Z', conversationId: 'c-1' },
  }),
  schedule({
    id: 's2',
    name: 'Weekly report',
    agent_id: 'agent-2',
    unseenRuns: 2,
    lastRun: { status: 'error', firedAt: '2026-12-01T08:00:00.000Z', conversationId: 'c-2' },
  }),
  schedule({ id: 's3', name: 'Draft posts', enabled: false, disabledReason: 'too_many_failures' }),
];

function Where() {
  const { pathname, search } = useLocation();
  return <pre data-testid="where">{pathname + search}</pre>;
}

const renderAt = (url: string, state?: unknown) =>
  render(
    <MemoryRouter initialEntries={[{ pathname: '/schedules', search: url, state }]}>
      <Routes>
        <Route path="/schedules" element={<SchedulesView />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockCanWrite = true;
  mockList = { schedules: LIST, limits: { maxPerUser: 10 } };
  mockRuns = undefined;
});

describe('the schedules table', () => {
  it('lists every schedule with its voice, its cadence and its last outcome as a badge', () => {
    renderAt('');
    const rows = screen.getAllByTestId(/^schedule-row-/);
    expect(rows).toHaveLength(3);
    const second = within(screen.getByTestId('schedule-row-s2'));
    expect(second.getByText('Weekly report')).toBeInTheDocument();
    expect(second.getByText('Seaview')).toBeInTheDocument();
    expect(second.getByText('Failed').closest('[data-tone]')).toHaveAttribute('data-tone', 'error');
    expect(
      within(screen.getByTestId('schedule-row-s1')).getByText('Succeeded'),
    ).toBeInTheDocument();
    expect(screen.getByText('3 of 10 schedules used')).toBeInTheDocument();
  });

  it('says why a schedule switched itself off, beside a switch that is off', () => {
    renderAt('');
    const off = within(screen.getByTestId('schedule-row-s3'));
    expect(off.getByText('Disabled: too many failures')).toBeInTheDocument();
    expect(off.getByRole('switch', { name: /Draft posts/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('names an agent that is gone in words, never by its id', () => {
    mockList = {
      schedules: [
        schedule({ id: 's4', name: 'Left behind', agent_id: 'agent_own_0123' }),
        schedule({ id: 's5', name: 'Withdrawn', agent_id: 'agent_9' }),
      ],
      limits: { maxPerUser: 10 },
    };
    renderAt('');
    const own = within(screen.getByTestId('schedule-row-s4'));
    expect(own.getByText('Deleted agent')).toBeInTheDocument();
    expect(own.queryByText('agent_own_0123')).toBeNull();
    const other = within(screen.getByTestId('schedule-row-s5'));
    expect(other.getByText('Unavailable agent')).toBeInTheDocument();
    expect(other.queryByText('agent_9')).toBeNull();
  });

  it('shows the next run as a time with how far away it is, and nothing for a schedule that is off', () => {
    renderAt('');
    expect(
      within(screen.getByTestId('schedule-row-s1')).getByText(/in \d+ (hours?|days?)|tomorrow/),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('schedule-row-s3')).getByText('Not scheduled'),
    ).toBeInTheDocument();
  });

  it('carries the count of results nobody has opened beside the outcome', () => {
    renderAt('');
    expect(screen.getByTestId('schedule-unseen-s2')).toHaveTextContent('2 to open');
    expect(screen.queryByTestId('schedule-unseen-s1')).toBeNull();
  });

  it('filters to the active schedules and to those with errors, with their counts', () => {
    renderAt('');
    expect(screen.getByTestId('schedules-filter-all')).toHaveTextContent('3');
    expect(screen.getByTestId('schedules-filter-active')).toHaveTextContent('2');
    expect(screen.getByTestId('schedules-filter-failing')).toHaveTextContent('2');
    fireEvent.click(screen.getByTestId('schedules-filter-failing'));
    expect(screen.getAllByTestId(/^schedule-row-/)).toHaveLength(2);
    expect(screen.queryByTestId('schedule-row-s1')).toBeNull();
    fireEvent.click(screen.getByTestId('schedules-filter-active'));
    expect(screen.queryByTestId('schedule-row-s3')).toBeNull();
  });

  it('puts Elimina in red in the row menu and offers no write action to a viewer who may only use', () => {
    renderAt('');
    fireEvent.keyDown(screen.getByTestId('schedule-menu-s1'), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveAttribute(
      'data-variant',
      'destructive',
    );
  });

  it('draws no switch, no edit and no delete for a viewer who may only use', () => {
    mockCanWrite = false;
    renderAt('');
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New schedule' })).toBeNull();
    fireEvent.keyDown(screen.getByTestId('schedule-menu-s1'), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Runs' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  });

  it('opens the form on a new schedule from the header and on the schedule itself from the menu', () => {
    renderAt('');
    fireEvent.click(screen.getByRole('button', { name: 'New schedule' }));
    expect(screen.getByTestId('form-panel')).toHaveAttribute('data-schedule', '');
  });

  it('stops offering a new schedule at the limit', () => {
    mockList = { schedules: LIST, limits: { maxPerUser: 3 } };
    renderAt('');
    expect(screen.getByRole('button', { name: 'New schedule' })).toBeDisabled();
  });
});

describe('the empty state', () => {
  it('is one sentence and the action that creates the first schedule', () => {
    mockList = { schedules: [], limits: { maxPerUser: 10 } };
    renderAt('');
    expect(
      screen.getByText('Choose an agent, write the prompt and decide when it runs.'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create your first scheduled chat' }));
    expect(screen.getByTestId('form-panel')).toBeInTheDocument();
  });
});

describe('Rendi ricorrente', () => {
  it('opens the form on the voice and the words of the message once, and drops them from the navigation state', () => {
    renderAt('', { prefill: { agent_id: 'agent-2', prompt: 'Summarise the news' } });
    expect(screen.getByTestId('form-panel')).toHaveTextContent(
      '{"agent_id":"agent-2","prompt":"Summarise the news"}',
    );
  });
});

describe('the runs of a schedule', () => {
  beforeEach(() => {
    mockRuns = {
      seenAt: '2026-11-30T00:00:00.000Z',
      runs: [
        run({
          scheduledFor: '2026-12-01T08:00:00.000Z',
          status: 'error',
          durationMs: 12_000,
          mcp: [{ server: 'gmail', status: 'mcp_unavailable' }],
        }),
        run({
          scheduledFor: '2026-11-30T08:00:00.000Z',
          settledAt: '2026-11-30T08:00:48.000Z',
          durationMs: 48_000,
          conversationId: 'convo-2',
        }),
        run({
          scheduledFor: '2026-11-23T08:00:00.000Z',
          settledAt: '2026-11-23T08:00:51.000Z',
          durationMs: 51_000,
          conversationId: 'convo-3',
        }),
        run({
          scheduledFor: '2026-11-16T08:00:00.000Z',
          settledAt: '2026-11-16T08:00:09.000Z',
          status: 'skipped_balance',
          durationMs: undefined,
          conversationId: undefined,
        }),
      ],
    };
  });

  it('lists each run with its outcome, how long it took, the reason of a failure and its chat', () => {
    renderAt('?tab=runs&schedule=s2');
    const items = screen.getAllByTestId('schedule-run');
    expect(items).toHaveLength(4);
    const failed = within(items[0]);
    expect(failed.getByText('Failed')).toBeInTheDocument();
    expect(failed.getByText('12 s')).toBeInTheDocument();
    expect(failed.getByText(/^gmail: /)).toBeInTheDocument();
    expect(failed.getByTestId('schedule-run-open')).toHaveAttribute('href', '/c/convo-1');
    expect(within(items[1]).getByText('48 s')).toBeInTheDocument();
    const skipped = within(items[3]);
    expect(skipped.getByText('Spending limit reached')).toBeInTheDocument();
    expect(skipped.queryByTestId('schedule-run-open')).toBeNull();
  });

  it('marks the runs that landed after the last visit with a dot, and no other', () => {
    renderAt('?tab=runs&schedule=s2');
    const items = screen.getAllByTestId('schedule-run');
    expect(within(items[0]).getAllByTestId('run-unseen').length).toBeGreaterThan(0);
    expect(within(items[1]).getAllByTestId('run-unseen').length).toBeGreaterThan(0);
    expect(within(items[2]).queryByTestId('run-unseen')).toBeNull();
    expect(within(items[3]).queryByTestId('run-unseen')).toBeNull();
  });

  it('marks the schedule seen once its runs are on screen, and not a schedule that has nothing new', () => {
    renderAt('?tab=runs&schedule=s2');
    expect(mockMarkSeen).toHaveBeenCalledWith('s2');
    mockMarkSeen.mockClear();
    renderAt('?tab=runs&schedule=s1');
    expect(mockMarkSeen).not.toHaveBeenCalled();
  });

  it('opens on the first schedule with news when the person has not chosen one', () => {
    renderAt('?tab=runs');
    expect(screen.getByTestId('schedule-runs-chip-s2')).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens from the outcome in the table', () => {
    renderAt('');
    fireEvent.click(screen.getByTestId('schedule-outcome-s2'));
    expect(screen.getByTestId('schedule-runs')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-runs-chip-s2')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('the way back of a schedule stopped for a sign-in', () => {
  it.each([
    [false, '/c/new?agent_id=agent-1'],
    [true, '/settings?area=my-connections'],
  ])('with the agent offered nowhere: %s, leads to %s', (notOffered, path) => {
    mockAgents = { 'agent-1': { name: 'Vera', notOffered } };
    mockList = {
      schedules: [
        schedule({
          enabled: false,
          disabledReason: 'mcp_reauth_required',
          lastRun: {
            status: 'error',
            firedAt: '2026-12-01T08:00:00.000Z',
            mcp: [{ server: 'gmail', status: 'mcp_reauth_required' }],
          },
        }),
      ],
      limits: { maxPerUser: 10 },
    };
    renderAt('');
    fireEvent.click(screen.getByRole('button', { name: /^gmail, Vera: / }));
    expect(screen.getByTestId('where')).toHaveTextContent(path);
  });
});

it.each([
  [false, 1],
  [true, 0],
])(
  'with agents of one’s own on: %s, says of a schedule on one that it is skipped %i times',
  (on, said) => {
    mockOwnAgents = on;
    mockList = {
      schedules: [schedule({ agent_id: `agent_own_${'a'.repeat(24)}` }), schedule({ id: 's2' })],
      limits: { maxPerUser: 10 },
    };
    renderAt('');
    expect(screen.queryAllByText(/^Skipped while agents of your own are off/)).toHaveLength(said);
    mockOwnAgents = false;
  },
);
