import type { TranslationKeys } from '~/hooks';
import type { LedgerRow } from './types';

export type LedgerSummary = {
  main: TranslationKeys;
  note?: { key: TranslationKeys; values?: Record<string, string> };
};

/**
 * The summary cell, from the tool and the fields the ledger holds. The arguments are not stored,
 * so it says what became of the call, not what the call was: the object that ran is in the
 * conversation the row opens.
 */
export function summarize(row: LedgerRow): LedgerSummary {
  if (row.state === 'rejected') {
    return {
      main: 'com_ledger_summary_rejected',
      ...(row.reason && { note: { key: 'com_ledger_reason', values: { reason: row.reason } } }),
    };
  }
  if (row.state === 'answered') {
    return { main: 'com_ledger_summary_answered' };
  }
  if (row.waiting === true) {
    return { main: 'com_ledger_summary_waiting' };
  }
  if (row.state === 'pending') {
    return {
      main: 'com_ledger_summary_pending',
      ...(row.decision === 'edit' && { note: { key: 'com_ledger_edited_note' } }),
    };
  }
  const note = row.decision === 'edit' ? { note: { key: 'com_ledger_edited_note' as const } } : {};
  if (row.withheld === 'replay') {
    return { main: 'com_ledger_summary_replay', ...note };
  }
  if (row.withheld === 'refused') {
    return { main: 'com_ledger_summary_refused', ...note };
  }
  if (row.outcome === 'done') {
    return { main: 'com_ledger_summary_done', ...note };
  }
  if (row.outcome === 'failed') {
    return { main: 'com_ledger_summary_failed', ...note };
  }
  if (row.outcome === 'unknown') {
    return { main: 'com_ledger_summary_unknown', ...note };
  }
  return { main: 'com_ledger_summary_no_outcome', ...note };
}
