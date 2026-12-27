import type { Document, Types } from 'mongoose';

/** What the person chose on the approval card. Stored as the code, never a label. */
export const APPROVAL_DECISIONS = ['approve', 'reject', 'edit', 'respond'] as const;
export type ApprovalDecisionCode = (typeof APPROVAL_DECISIONS)[number];

/**
 * What the server answered once an approved call ran. The same three words as the third-party
 * write receipts (`api/server/services/mcpWriteReceipts.js`): `done`, `failed` (the server said
 * nothing was done) and `unknown` (it may or may not have gone through).
 */
export const APPROVAL_OUTCOMES = ['done', 'failed', 'unknown'] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

/** An approved call the receipts did not run: the recorded outcome was replayed, or it was refused. */
export const APPROVAL_WITHHELD = ['replay', 'refused'] as const;
export type ApprovalWithheld = (typeof APPROVAL_WITHHELD)[number];

/**
 * What the call did, drawn by code from the facts band at decision time (`buildApprovalSummary`). Only these closed fields exist:
 * a count and the domains of the recipients (never an address's local part), an amount, the host of a page, a file's name and size.
 * No message, no document text. Stored as data and worded by the page in the person's language.
 */
export type ApprovalSummary = {
  recipients?: { count: number; domains: string[] };
  amount?: string;
  host?: string;
  file?: { name: string; sizeBytes?: number };
};

/** A message the call sends, as a list says it: the channel and the recipient's name, never an address, an id or a word of it. */
export type ApprovalSentTo = { channel?: string; count: number; to?: string; self?: boolean };

/** A question of Vera Code the person answered: what was asked, about which card, and the answer chosen. Never typed words. */
export type ApprovalQuestion = { title: string; card?: string; answer?: string };

/**
 * One decision on one paused tool call, or one answered question of Vera Code, which has `question` and, in the place of the
 * conversation, action and call, the id of the gate it was asked through. Never holds the arguments, the edited arguments or a
 * `respond` text: the conversation has the arguments, and this row says who decided what, when, and in which words.
 */
export type ApprovalDecision = {
  user: Types.ObjectId;
  conversationId: string;
  /** The pending action the card belonged to. */
  actionId: string;
  toolCallId: string;
  /** The tool as the agent holds it (`send_gmail_message_mcp_gws-personal`). */
  name: string;
  /** The tool without its server, and the server, when `name` is an MCP key. */
  tool: string;
  server?: string;
  agentId?: string;
  messageId?: string;
  decision: ApprovalDecisionCode;
  /** The reason typed with a reject, cut to 500 characters. */
  reason?: string;
  /** Absent on rows recorded before summaries existed, and on calls whose arguments carry no fact. */
  summary?: ApprovalSummary;
  /** The sentence the person said yes or no to, and the line a done call keeps: names and amounts, never a message or a document. */
  asked?: { ask: string; done: string };
  question?: ApprovalQuestion;
  /** Present on a call that sends a message. */
  message?: ApprovalSentTo;
  decidedAt: Date;
  outcome?: ApprovalOutcome;
  outcomeAt?: Date;
  withheld?: ApprovalWithheld;
  tenantId?: string;
};

export type IApprovalDecision = ApprovalDecision & Document & { _id: Types.ObjectId };

export type RecordApprovalDecisionInput = Omit<
  ApprovalDecision,
  'user' | 'outcome' | 'outcomeAt' | 'withheld' | 'decidedAt'
> & {
  user: string | Types.ObjectId;
  decidedAt?: Date;
};

export type SettleApprovalOutcomeInput = {
  user: string | Types.ObjectId;
  conversationId: string;
  toolCallId: string;
  outcome?: ApprovalOutcome;
  withheld?: ApprovalWithheld;
};

/**
 * What the ledger page shows in its decision column. Derived from the stored code, outcome and
 * decision time, never stored: `approved` and `edited` are an approve or an edit whose call has
 * settled (or has no outcome to wait for: a call that is not an MCP call, or that is too old for
 * one to arrive, which the row then shows as `unknown`), `pending` is an approve or an edit of an
 * MCP call with no outcome yet that can still arrive (`LEDGER_PENDING_MAX_AGE_MS`), `rejected`
 * and `answered` are a reject and a respond, neither of which ran anything.
 */
export const APPROVAL_LEDGER_STATES = [
  'approved',
  'edited',
  'rejected',
  'answered',
  'pending',
] as const;
export type ApprovalLedgerState = (typeof APPROVAL_LEDGER_STATES)[number];

export type ApprovalLedgerRow = ApprovalDecision & {
  _id: Types.ObjectId;
  state: ApprovalLedgerState;
};

export type ListApprovalLedgerInput = {
  /** Only this person's decisions. Omitted: every decision the tenant context lets through. */
  user?: string | Types.ObjectId;
  state?: ApprovalLedgerState;
  /** Matches the tool, the server and the tool name as the agent holds it. */
  q?: string;
  /** From a previous page's `nextCursor`. */
  cursor?: string;
  limit?: number;
  /** The clock, for a test; the time of the call when omitted. */
  now?: Date;
};

export type ApprovalLedgerPage = {
  rows: ApprovalLedgerRow[];
  nextCursor: string | null;
  /** Rows per state under the same person and search, ignoring `state`, and their sum. */
  counts: Record<ApprovalLedgerState | 'all', number>;
  /** The time of the first decision the tenant ever recorded: the day the ledger starts. */
  startedAt: Date | null;
};
