import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { AccessTab } from '../access/AccessTab';
import type { AccessAnswer, AccessRow, LeaseRow } from '../access/api';

let mockAccess: { isLoading: boolean; isError: boolean; data?: AccessAnswer };
jest.mock('../access/api', () => ({
  ...jest.requireActual('../access/api'),
  useAccess: () => mockAccess,
  useApprovals: () => ({ isLoading: false, isError: false, data: { approvals: [] } }),
}));
jest.mock('~/components/TenantSettings/usePeople', () => ({
  usePeopleProfiles: () => ({ 'giulia@example.com': { name: 'Giulia Bianchi', avatar: null } }),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? ''),
      ),
  };
});

const NOW = new Date().toISOString();
const lease = (over: Partial<LeaseRow> = {}): LeaseRow => ({
  id: 'ls_a',
  secret: 'team-ssh',
  holder: { kind: 'run', person: 'ada@example.com', run: 'LOR-1149', runId: 'run_1' },
  issuedAt: NOW,
  endedAt: NOW,
  endReason: 'released',
  endedBy: null,
  uses: 3,
  lastUsedAt: NOW,
  state: 'released',
  ...over,
});

const answer = (rows: AccessRow[]): AccessAnswer => ({
  rows,
  keys: {
    'team-ssh': { type: 'ssh-key', class: 'shared', asks: true },
    'deploy-token': { type: 'token', class: 'personal', asks: false },
  },
  summary: {
    secrets: [
      {
        secret: 'team-ssh',
        leases: 2,
        uses: 4,
        refused: 1,
        last: NOW,
        people: ['ada@example.com', 'giulia@example.com'],
      },
      {
        secret: 'deploy-token',
        leases: 1,
        uses: 1,
        refused: 0,
        last: NOW,
        people: ['ada@example.com'],
      },
    ],
    people: [
      {
        person: 'ada@example.com',
        leases: 2,
        uses: 4,
        refused: 0,
        last: NOW,
        secrets: ['team-ssh', 'deploy-token'],
      },
      {
        person: 'giulia@example.com',
        leases: 1,
        uses: 1,
        refused: 1,
        last: NOW,
        secrets: ['team-ssh'],
      },
    ],
  },
  truncated: false,
});

const ROWS: AccessRow[] = [
  lease(),
  lease({
    id: 'ls_b',
    holder: { kind: 'job', person: 'giulia@example.com', job: 'nightly' },
    uses: 1,
    scope: 'host:prod.example.com',
  }),
  lease({
    id: 'ls_c',
    secret: 'deploy-token',
    holder: { kind: 'machine', person: 'ada@example.com', machine: 'desktop-2' },
    state: 'revoked',
    endReason: 'revoked',
    endedBy: 'settings',
    uses: 1,
  }),
  {
    id: null,
    refused: true,
    secret: 'team-ssh',
    holder: { kind: 'job', person: 'giulia@example.com', job: 'nightly' },
    at: NOW,
    action: 'lease.issue',
    reason: 'asks first',
  },
];

describe('the Access views', () => {
  beforeEach(() => {
    mockAccess = { isLoading: false, isError: false, data: answer(ROWS) };
  });

  it('shows each key with what it is, who used it and whether it asks first, and opens to the leases behind it', () => {
    render(<AccessTab mine={false} lang="en" />);
    const [ssh, token] = screen.getAllByTestId('access-key-row');
    expect(within(ssh).getByText('team-ssh')).toBeTruthy();
    expect(within(ssh).getByText('ssh-key · shared')).toBeTruthy();
    expect(within(ssh).getByText('Asks first')).toBeTruthy();
    expect(within(ssh).getByText('2 leases')).toBeTruthy();
    expect(within(ssh).getByText('1 refusal')).toBeTruthy();
    expect(within(token).getByText('Lends at once')).toBeTruthy();
    expect(within(ssh).queryAllByTestId('access-detail')).toHaveLength(0);
    fireEvent.click(within(ssh).getByRole('button', { name: /team-ssh/ }));
    const details = within(ssh).getAllByTestId('access-detail');
    expect(details).toHaveLength(3);
    expect(within(ssh).getByText('Run LOR-1149')).toBeTruthy();
    expect(within(ssh).getAllByText('Sandbox nightly')).toHaveLength(2);
    expect(within(ssh).getByText('host prod.example.com')).toBeTruthy();
    expect(within(ssh).getAllByText('Giulia Bianchi').length).toBeGreaterThan(0);
    expect(
      within(ssh).getByText('It asks the person first, and nobody had said yes.'),
    ).toBeTruthy();
    expect(within(ssh).getByText('Refused')).toBeTruthy();
  });

  it('says who revoked a lease, and says on the page that another person’s personal keys are not shown', () => {
    render(<AccessTab mine={false} lang="en" />);
    const token = screen.getAllByTestId('access-key-row')[1];
    fireEvent.click(within(token).getByRole('button', { name: /deploy-token/ }));
    expect(within(token).getByText('Revoked from Settings')).toBeTruthy();
    expect(within(token).getByText('Machine desktop-2')).toBeTruthy();
    expect(screen.getByText(/not shown here, not even to an administrator/)).toBeTruthy();
  });

  it('turns to the same record by person', () => {
    render(<AccessTab mine={false} lang="en" />);
    fireEvent.click(screen.getByRole('radio', { name: 'By person' }));
    const rows = screen.getAllByTestId('access-person-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('team-ssh, deploy-token')).toBeTruthy();
    expect(within(rows[1]).getByText('Giulia Bianchi')).toBeTruthy();
    expect(screen.queryByTestId('access-keys-grid')).toBeNull();
  });

  it('shows a person only their own rows, flat, with no lens and no note about other people', () => {
    mockAccess = {
      isLoading: false,
      isError: false,
      data: answer(ROWS.filter((row) => row.holder.person === 'ada@example.com')),
    };
    render(<AccessTab mine lang="en" />);
    expect(screen.getAllByText('What my runs used').length).toBeGreaterThan(0);
    expect(screen.queryByRole('radio', { name: 'By person' })).toBeNull();
    const rows = screen.getAllByTestId('access-mine-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Run LOR-1149')).toBeTruthy();
    expect(within(rows[1]).getByText('Revoked from Settings')).toBeTruthy();
    expect(screen.queryByText(/not even to an administrator/)).toBeNull();
  });

  it('says so in words when nothing was used and when the record cannot be read', () => {
    mockAccess = { isLoading: false, isError: false, data: answer([]) };
    const { unmount } = render(<AccessTab mine={false} lang="en" />);
    expect(screen.getByText('No key used')).toBeTruthy();
    unmount();
    mockAccess = { isLoading: false, isError: true };
    render(<AccessTab mine={false} lang="en" />);
    expect(screen.getByText(/could not be read/)).toBeTruthy();
  });
});
