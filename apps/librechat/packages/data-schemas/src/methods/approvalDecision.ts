import type { FilterQuery, Model } from 'mongoose';
import type * as t from '~/types';
import logger from '~/config/winston';
import { APPROVAL_LEDGER_STATES } from '~/types/approvalDecision';
import { installationWork } from '~/tenant/door';

const DUPLICATE_KEY_ERROR = 11000;

export const LEDGER_PAGE_SIZE = 50;
export const LEDGER_MAX_PAGE_SIZE = 100;
const MAX_SEARCH_CHARS = 100;
const CURSOR_PATTERN = /^(\d{1,16})\.([0-9a-f]{24})$/;

/**
 * How long the ledger still waits for an approved call's outcome. The outcome is written when
 * the call ends, which is seconds after the decision (a long browser step can take minutes); a
 * row with none after this long never gets one: the api restarted between the decision and the
 * call, the process died mid-call, or the write failed. Past it the page shows the
 * outcome as unknown instead of pending forever. Derived when read, from the decision time:
 * the stored row is never rewritten, so a late outcome that does arrive still settles it.
 */
export const LEDGER_PENDING_MAX_AGE_MS: number = 24 * 60 * 60 * 1000;

/** An approve or an edit of a gated MCP call that has no outcome and no withheld note, however old. */
const AWAITS_OUTCOME: FilterQuery<t.IApprovalDecision> = {
  decision: { $in: ['approve', 'edit'] },
  server: { $exists: true },
  outcome: { $exists: false },
  withheld: { $exists: false },
};

/** The same, and recent enough that its outcome can still arrive: what the page shows as pending. */
const pendingFilter = (since: Date): FilterQuery<t.IApprovalDecision> => ({
  ...AWAITS_OUTCOME,
  decidedAt: { $gte: since },
});

const stateFilters = (
  since: Date,
): Record<t.ApprovalLedgerState, FilterQuery<t.IApprovalDecision>> => ({
  pending: pendingFilter(since),
  approved: { decision: 'approve', $nor: [pendingFilter(since)] },
  edited: { decision: 'edit', $nor: [pendingFilter(since)] },
  rejected: { decision: 'reject' },
  answered: { decision: 'respond' },
});

type LedgerStateInput = Pick<
  t.ApprovalDecision,
  'decision' | 'server' | 'outcome' | 'withheld' | 'decidedAt'
>;

/** The call was approved, ran or was meant to, and nothing has been recorded about it. */
function awaitsOutcome(row: LedgerStateInput): boolean {
  return (
    (row.decision === 'approve' || row.decision === 'edit') &&
    row.server != null &&
    row.outcome == null &&
    row.withheld == null
  );
}

/** The row's outcome is still worth waiting for, at `now` (milliseconds). */
function isFresh(row: LedgerStateInput, now: number): boolean {
  return now - row.decidedAt.getTime() <= LEDGER_PENDING_MAX_AGE_MS;
}

/** The same rule as `stateFilters`, for one row already read. */
export function approvalLedgerState(
  row: LedgerStateInput,
  now: number = Date.now(),
): t.ApprovalLedgerState {
  if (row.decision === 'reject') {
    return 'rejected';
  }
  if (row.decision === 'respond') {
    return 'answered';
  }
  if (awaitsOutcome(row) && isFresh(row, now)) {
    return 'pending';
  }
  return row.decision === 'edit' ? 'edited' : 'approved';
}

/**
 * The outcome the page shows: the stored one, or `unknown` for a row that awaits an outcome that
 * can no longer arrive. Never stored.
 */
export function approvalLedgerOutcome(
  row: LedgerStateInput,
  now: number = Date.now(),
): t.ApprovalOutcome | undefined {
  if (row.outcome != null) {
    return row.outcome;
  }
  return awaitsOutcome(row) && !isFresh(row, now) ? 'unknown' : undefined;
}

export class LedgerCursorError extends Error {
  constructor() {
    super('invalid ledger cursor');
    this.name = 'LedgerCursorError';
  }
}

const MAX_CONVERSATION_DECISIONS = 500;

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type ApprovalDecisionMethods = {
  /** Records each decision once; a decision already recorded for its action and call is kept as it was. */
  recordApprovalDecisions: (inputs: t.RecordApprovalDecisionInput[]) => Promise<number>;
  /**
   * Writes what became of the newest decision of a call, once: a row that already has an
   * outcome or a note keeps it. Returns whether a row exists for the call.
   */
  settleApprovalOutcome: (input: t.SettleApprovalOutcomeInput) => Promise<boolean>;
  /** One page of the ledger, newest first, with the counts the filter chips show. */
  listApprovalLedger: (input: t.ListApprovalLedgerInput) => Promise<t.ApprovalLedgerPage>;
  /** One person's decisions in one chat, for the line each decided call keeps in the thread. */
  listConversationDecisions: (input: {
    user: string;
    conversationId: string;
  }) => Promise<t.ApprovalDecision[]>;
};

export function createApprovalDecisionMethods(
  mongoose: typeof import('mongoose'),
): ApprovalDecisionMethods {
  async function recordApprovalDecisions(inputs: t.RecordApprovalDecisionInput[]): Promise<number> {
    const ApprovalDecision = mongoose.models.ApprovalDecision as Model<t.IApprovalDecision>;
    let recorded = 0;
    const decidedAt = new Date();
    await Promise.all(
      inputs.map(async (input) => {
        try {
          await ApprovalDecision.create({ ...input, decidedAt: input.decidedAt ?? decidedAt });
          recorded += 1;
        } catch (error) {
          if ((error as { code?: number })?.code !== DUPLICATE_KEY_ERROR) {
            logger.error('[approvalDecision] Could not record a decision', error);
          }
        }
      }),
    );
    return recorded;
  }

  async function settleApprovalOutcome({
    user,
    conversationId,
    toolCallId,
    outcome,
    withheld,
  }: t.SettleApprovalOutcomeInput): Promise<boolean> {
    const ApprovalDecision = mongoose.models.ApprovalDecision as Model<t.IApprovalDecision>;
    const row = await ApprovalDecision.findOne({ user, conversationId, toolCallId })
      .sort({ decidedAt: -1 })
      .select('_id')
      .lean();
    if (row == null) {
      return false;
    }
    const set: Record<string, unknown> = { outcomeAt: new Date() };
    if (outcome != null) {
      set.outcome = outcome;
    }
    if (withheld != null) {
      set.withheld = withheld;
    }
    /** Settled once: a later replay or refusal of the same call must not rewrite what ran. */
    await ApprovalDecision.updateOne(
      { _id: row._id, user, outcome: { $exists: false }, withheld: { $exists: false } },
      { $set: set },
    );
    return true;
  }

  async function listApprovalLedger({
    user,
    state,
    q,
    cursor,
    limit = LEDGER_PAGE_SIZE,
    now: at,
  }: t.ListApprovalLedgerInput): Promise<t.ApprovalLedgerPage> {
    const ApprovalDecision = mongoose.models.ApprovalDecision as Model<t.IApprovalDecision>;
    const now = (at ?? new Date()).getTime();
    const filters = stateFilters(new Date(now - LEDGER_PENDING_MAX_AGE_MS));
    const scope: FilterQuery<t.IApprovalDecision>[] = [];
    if (user != null) {
      scope.push({ user });
    }
    const search = q?.trim().slice(0, MAX_SEARCH_CHARS);
    if (search) {
      const pattern = new RegExp(escapeRegex(search), 'i');
      scope.push({ $or: [{ name: pattern }, { tool: pattern }, { server: pattern }] });
    }
    const where = (
      ...parts: FilterQuery<t.IApprovalDecision>[]
    ): FilterQuery<t.IApprovalDecision> => {
      const all = [...scope, ...parts];
      return all.length > 0 ? { $and: all } : {};
    };

    const page: FilterQuery<t.IApprovalDecision>[] = [];
    if (cursor != null) {
      const match = CURSOR_PATTERN.exec(cursor);
      if (match == null) {
        throw new LedgerCursorError();
      }
      const at = new Date(Number(match[1]));
      if (Number.isNaN(at.getTime())) {
        throw new LedgerCursorError();
      }
      page.push({
        $or: [{ decidedAt: { $lt: at } }, { decidedAt: at, _id: { $lt: match[2] } }],
      });
    }
    const size = Math.min(Math.max(Math.trunc(limit) || LEDGER_PAGE_SIZE, 1), LEDGER_MAX_PAGE_SIZE);

    const [found, first, ...counted] = await Promise.all([
      ApprovalDecision.find(where(...(state ? [filters[state]] : []), ...page))
        .sort({ decidedAt: -1, _id: -1 })
        .limit(size + 1)
        .lean(),
      /* TENANT-ONLY: the day the ledger starts, a date and nothing else of anybody's row. */
      installationWork('metrics', () =>
        ApprovalDecision.findOne({}).sort({ decidedAt: 1 }).select('decidedAt').lean(),
      ),
      ...APPROVAL_LEDGER_STATES.map((name) =>
        ApprovalDecision.countDocuments(where(filters[name])),
      ),
    ]);

    const counts = { all: 0 } as t.ApprovalLedgerPage['counts'];
    APPROVAL_LEDGER_STATES.forEach((name, index) => {
      counts[name] = counted[index];
      counts.all += counted[index];
    });
    const hasMore = found.length > size;
    const rows = found.slice(0, size).map((row) => {
      const outcome = approvalLedgerOutcome(row, now);
      return {
        ...row,
        state: approvalLedgerState(row, now),
        ...(outcome != null && { outcome }),
      };
    });
    const last = rows[rows.length - 1];
    return {
      rows,
      nextCursor:
        hasMore && last != null ? `${last.decidedAt.getTime()}.${last._id.toHexString()}` : null,
      counts,
      startedAt: first?.decidedAt ?? null,
    };
  }

  async function listConversationDecisions({
    user,
    conversationId,
  }: {
    user: string;
    conversationId: string;
  }): Promise<t.ApprovalDecision[]> {
    const ApprovalDecision = mongoose.models.ApprovalDecision as Model<t.IApprovalDecision>;
    return ApprovalDecision.find({ conversationId, user })
      .sort({ decidedAt: -1 })
      .limit(MAX_CONVERSATION_DECISIONS)
      .select('toolCallId name decision reason outcome withheld messageId decidedAt asked')
      .lean<t.ApprovalDecision[]>();
  }

  return {
    recordApprovalDecisions,
    settleApprovalOutcome,
    listApprovalLedger,
    listConversationDecisions,
  };
}
