/** What `GET /api/approvals/ledger` answers (`api/server/routes/approvals.js`). */
export type LedgerState = 'approved' | 'edited' | 'rejected' | 'answered' | 'pending';

export const LEDGER_STATES: readonly LedgerState[] = [
  'approved',
  'edited',
  'rejected',
  'answered',
  'pending',
];

export type LedgerFacts = {
  recipients?: { count: number; domains: string[] };
  amount?: string;
  host?: string;
  file?: { name: string; sizeBytes?: number };
};

export type LedgerRow = {
  id: string;
  decidedAt: string;
  tool: string;
  server: string | null;
  /** What the person chose on the card, as a code; null for a call still waiting for an answer. */
  decision: 'approve' | 'reject' | 'edit' | 'respond' | null;
  state: LedgerState;
  /** The call is paused and nobody has answered yet: `decidedAt` is when it began to wait. Only on the viewer's own, `pending` rows. */
  waiting?: true;
  /** What the server answered once the approved call ran. */
  outcome: 'done' | 'failed' | 'unknown' | null;
  /** The call was approved but the receipts did not run it. */
  withheld: 'replay' | 'refused' | null;
  /** The reason typed with a reject. */
  reason: string | null;
  /** What the call did, from its facts; null on rows recorded before summaries and on calls with no fact. Never a message or document text. */
  summary?: LedgerFacts | null;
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
