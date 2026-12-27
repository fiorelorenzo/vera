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

/** Messages as a list says them: the channel, how many, and who when one name stands for them all. */
export type LedgerMessage = { channel?: string; count: number; to?: string; self?: boolean };

export type LedgerRow = {
  id: string;
  decidedAt: string;
  tool: string;
  server: string | null;
  /** What the person chose on the card, as a code. */
  decision: 'approve' | 'reject' | 'edit' | 'respond';
  state: LedgerState;
  /** A question of Vera Code the person answered: what was asked and the answer chosen. Such a row has no conversation. */
  question?: { title: string; card?: string; answer?: string };
  /** The sentence the call was asked with; absent on rows recorded before it. */
  asked?: { ask: string; done: string } | null;
  /** Present on a call that sends a message. */
  message?: LedgerMessage | null;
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
