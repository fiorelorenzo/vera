/** What `GET /api/approvals/ledger` answers (`api/server/routes/approvals.js`). */
export type LedgerState = 'approved' | 'edited' | 'rejected' | 'answered' | 'pending';

export const LEDGER_STATES: readonly LedgerState[] = [
  'approved',
  'edited',
  'rejected',
  'answered',
  'pending',
];

export type LedgerRow = {
  id: string;
  decidedAt: string;
  tool: string;
  server: string | null;
  /** What the person chose on the card, as a code. */
  decision: 'approve' | 'reject' | 'edit' | 'respond';
  state: LedgerState;
  /** What the server answered once the approved call ran. */
  outcome: 'done' | 'failed' | 'unknown' | null;
  /** The call was approved but the receipts did not run it. */
  withheld: 'replay' | 'refused' | null;
  /** The reason typed with a reject. */
  reason: string | null;
  who: { name: string | null; own: boolean };
  voice: string | null;
  /** Only on the viewer's own rows; `exists` is false once the conversation was deleted. */
  conversation: { id: string; exists: boolean } | null;
};

export type LedgerPage = {
  scope: 'all' | 'own';
  rows: LedgerRow[];
  counts: Record<LedgerState | 'all', number>;
  nextCursor: string | null;
  startedAt: string | null;
};
