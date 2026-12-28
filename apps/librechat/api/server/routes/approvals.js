const express = require('express');
const { personLanguage } = require('@librechat/api');
const { logger, SystemCapabilities, APPROVAL_LEDGER_STATES } = require('@librechat/data-schemas');
const { hasCapability } = require('~/server/middleware/roles/capabilities');
const { listApprovalLedger, listWaitingChats } = require('~/server/services/approvalLedger');
const { requireJwtAuth } = require('~/server/middleware');
const { requireSection } = require('~/server/services/tenantAccess');
const db = require('~/models');

/**
 * Product patch: the approval ledger page's data (docs/develop/head/approval-ledger.md, "The approval ledger page").
 * Read-only: nothing is approved, rejected or retried from here. `/waiting` names what still waits.
 */
const router = express.Router();

const MAX_SEARCH_CHARS = 100;

/** One query value as a trimmed string, or `undefined` when absent, or `null` when it is not text. */
const text = (value) => {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value : null;
};

/** The viewer's own chats paused on an approval or a question, for the page's list of what waits. Own, whoever asks. */
router.get('/waiting', requireJwtAuth, requireSection('approvals'), async (req, res) => {
  try {
    res.json({
      chats: await listWaitingChats({ viewerId: req.user.id, tenantId: req.user.tenantId }),
    });
  } catch (error) {
    logger.error('[approvals/waiting] could not list the waiting chats', error);
    res.status(500).json({ code: 'WAITING_UNAVAILABLE' });
  }
});

/** The viewer's own decisions in one chat: what keeps a decided call's line in the thread after a reload. */
router.get('/decisions', requireJwtAuth, async (req, res) => {
  const conversationId = text(req.query.conversationId);
  if (!conversationId || conversationId.length > MAX_SEARCH_CHARS) {
    return res.status(400).json({ code: 'INVALID_LEDGER_QUERY' });
  }
  try {
    const rows = await db.listConversationDecisions({ user: req.user.id, conversationId });
    res.json({
      decisions: rows.map((row) => ({
        toolCallId: row.toolCallId,
        name: row.name,
        decision: row.decision,
        reason: row.reason ?? null,
        outcome: row.outcome ?? null,
        withheld: row.withheld ?? null,
        messageId: row.messageId ?? null,
        decidedAt: row.decidedAt.toISOString(),
        ...(row.asked && { asked: row.asked }),
      })),
    });
  } catch (error) {
    logger.error('[approvals/decisions] could not list the decisions', error);
    res.status(500).json({ code: 'LEDGER_UNAVAILABLE' });
  }
});

router.get('/ledger', requireJwtAuth, requireSection('approvals'), async (req, res) => {
  const state = text(req.query.state);
  const q = text(req.query.q);
  const cursor = text(req.query.cursor);
  const rawLimit = text(req.query.limit);
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (
    state === null ||
    q === null ||
    cursor === null ||
    rawLimit === null ||
    (state !== undefined && !APPROVAL_LEDGER_STATES.includes(state)) ||
    (q !== undefined && q.length > MAX_SEARCH_CHARS) ||
    (limit !== undefined && !Number.isInteger(limit))
  ) {
    return res.status(400).json({ code: 'INVALID_LEDGER_QUERY' });
  }

  /** Everyone's decisions need what the audit log itself needs, the admin surface and the audit
   * log capability (`routes/admin/audit.js`: the two are independent, so a role delegated only
   * the second must not slip past the first); anyone else reads their own. A failed check is a
   * "no", never a widening. */
  let canReadAll = false;
  try {
    canReadAll =
      (await hasCapability(req.user, SystemCapabilities.ACCESS_ADMIN)) &&
      (await hasCapability(req.user, SystemCapabilities.READ_AUDIT_LOG));
  } catch (error) {
    logger.warn(
      `[approvals/ledger] capability check failed, listing own rows only: ${error.message}`,
    );
  }

  try {
    res.json(
      await listApprovalLedger({
        viewerId: req.user.id,
        canReadAll,
        state,
        q,
        cursor,
        limit,
        servers: req.config?.mcpConfig,
        language: personLanguage(req.headers),
      }),
    );
  } catch (error) {
    if (error?.name === 'LedgerCursorError') {
      return res.status(400).json({ code: 'INVALID_LEDGER_QUERY' });
    }
    logger.error('[approvals/ledger] could not list the ledger', error);
    res.status(500).json({ code: 'LEDGER_UNAVAILABLE' });
  }
});

module.exports = router;
