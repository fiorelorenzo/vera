import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ApprovalsBlock } from '../access/ApprovalsBlock';
import type { Approval } from '../access/api';

let mockApprovals: { isLoading: boolean; isError: boolean; data?: { approvals: Approval[] } };
const mockWithdraw = jest.fn();
jest.mock('../access/api', () => ({
  ...jest.requireActual('../access/api'),
  useApprovals: () => mockApprovals,
  useWithdrawApproval: () => ({ mutate: mockWithdraw, isLoading: false, error: null }),
}));
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m: string, name: string) =>
        String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ),
  };
});

const DAY = 86_400_000;
const approval = (over: Partial<Approval> = {}): Approval => ({
  id: `ap_${'a'.repeat(24)}`,
  kind: 'standing',
  secret: 'team-ssh',
  scope: 'host:prod.example.com',
  person: 'ada@example.com',
  state: 'active',
  createdAt: new Date(Date.now() - 3 * DAY).toISOString(),
  expiresAt: new Date(Date.now() + 27 * DAY - 60_000).toISOString(),
  uses: 12,
  lastUsedAt: null,
  ...over,
});

const block = (showPerson = false) =>
  render(
    <ApprovalsBlock
      profiles={{ 'ada@example.com': { name: 'Ada Admin', avatar: null } }}
      showPerson={showPerson}
    />,
  );

describe('the standing approvals', () => {
  beforeEach(() => {
    mockWithdraw.mockReset();
    mockApprovals = {
      isLoading: false,
      isError: false,
      data: {
        approvals: [
          approval(),
          approval({
            id: `ap_${'b'.repeat(24)}`,
            secret: 'deploy-token',
            scope: 'repo:acme/site',
            expiresAt: new Date(Date.now() + 4 * DAY - 60_000).toISOString(),
            uses: 1,
          }),
          approval({ id: `ap_${'c'.repeat(24)}`, kind: 'once' }),
        ],
      },
    };
  });

  it('lists only the standing ones, each with what it is for, when it ends and how often it was used, and warns on the one about to end', () => {
    block();
    const rows = screen.getAllByTestId('access-approval-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('team-ssh')).toBeTruthy();
    expect(within(rows[0]).getByText('host prod.example.com')).toBeTruthy();
    expect(within(rows[0]).getByText('in 27 days')).toBeTruthy();
    expect(within(rows[0]).getByText('12 times')).toBeTruthy();
    expect(within(rows[1]).getByText('repository acme/site')).toBeTruthy();
    expect(within(rows[1]).getByText('Ends in 4 days')).toBeTruthy();
    expect(within(rows[1]).getByText('1 time')).toBeTruthy();
  });

  it('names the person only where the viewer sees more than their own', () => {
    const { unmount } = block(false);
    expect(screen.queryByText('Ada Admin')).toBeNull();
    unmount();
    block(true);
    expect(screen.getAllByText('Ada Admin')).toHaveLength(2);
  });

  it('asks once, says what withdrawing does, and withdraws only on the confirm', () => {
    block();
    fireEvent.click(
      within(screen.getAllByTestId('access-approval-row')[0]).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Withdraw the approval for team-ssh?')).toBeTruthy();
    expect(
      dialog.getByText(/will ask again before it is lent for host prod.example.com/),
    ).toBeTruthy();
    expect(mockWithdraw).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(mockWithdraw).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getAllByTestId('access-approval-row')[0]).getByRole('button', {
        name: 'Withdraw',
      }),
    );
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Withdraw' }));
    expect(mockWithdraw).toHaveBeenCalledWith(`ap_${'a'.repeat(24)}`, expect.any(Object));
  });

  it('says so when there is none, and when they cannot be read', () => {
    mockApprovals = {
      isLoading: false,
      isError: false,
      data: { approvals: [approval({ kind: 'once' })] },
    };
    const { unmount } = block();
    expect(screen.getByText(/No standing approval/)).toBeTruthy();
    unmount();
    mockApprovals = { isLoading: false, isError: true };
    block();
    expect(screen.getByText(/could not be read/)).toBeTruthy();
  });
});
