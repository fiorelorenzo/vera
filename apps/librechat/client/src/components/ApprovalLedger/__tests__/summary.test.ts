import { summarize } from '../summary';
import type { LedgerRow } from '../types';

const row = (over: Partial<LedgerRow>): LedgerRow => ({
  id: 'r1',
  decidedAt: '2026-10-06T12:32:00.000Z',
  tool: 'send_gmail_message',
  server: 'gws-personal',
  decision: 'approve',
  state: 'approved',
  outcome: null,
  withheld: null,
  reason: null,
  who: { name: 'Luca', own: true },
  voice: null,
  conversation: null,
  ...over,
});

describe('summarize', () => {
  it.each([
    ['done', 'com_ledger_summary_done'],
    ['failed', 'com_ledger_summary_failed'],
    ['unknown', 'com_ledger_summary_unknown'],
  ] as const)('says what an approved call became: %s', (outcome, key) => {
    expect(summarize(row({ outcome }))).toEqual({ main: key });
  });

  it('says a call the receipts did not run was not repeated, whichever the reason', () => {
    expect(summarize(row({ withheld: 'replay' })).main).toBe('com_ledger_summary_replay');
    expect(summarize(row({ withheld: 'refused' })).main).toBe('com_ledger_summary_refused');
  });

  it('notes an edit beside the outcome', () => {
    expect(summarize(row({ decision: 'edit', state: 'edited', outcome: 'done' }))).toEqual({
      main: 'com_ledger_summary_done',
      note: { key: 'com_ledger_edited_note' },
    });
  });

  it('says an approved call with no server has no outcome to wait for', () => {
    expect(summarize(row({ server: null })).main).toBe('com_ledger_summary_no_outcome');
  });

  it('shows a pending call as not settled yet', () => {
    expect(summarize(row({ state: 'pending' })).main).toBe('com_ledger_summary_pending');
  });

  it('says a call nobody has answered yet is waiting for the person, not that it was approved', () => {
    expect(summarize(row({ state: 'pending', decision: null, waiting: true }))).toEqual({
      main: 'com_ledger_summary_waiting',
    });
  });

  it('quotes the reason of a reject and nothing else', () => {
    expect(
      summarize(row({ decision: 'reject', state: 'rejected', reason: 'wrong client' })),
    ).toEqual({
      main: 'com_ledger_summary_rejected',
      note: { key: 'com_ledger_reason', values: { reason: 'wrong client' } },
    });
    expect(summarize(row({ decision: 'reject', state: 'rejected' }))).toEqual({
      main: 'com_ledger_summary_rejected',
    });
  });

  it('says a reply stood in for the call', () => {
    expect(summarize(row({ decision: 'respond', state: 'answered' })).main).toBe(
      'com_ledger_summary_answered',
    );
  });
});
