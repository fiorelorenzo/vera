import type { TranslationKeys } from '~/hooks';
import type { LedgerFacts, LedgerRow } from './types';
import { formatFileSize } from '~/utils/files';

export type LedgerSummary = {
  main: TranslationKeys;
  note?: { key: TranslationKeys; values?: Record<string, string> };
};

export type FactLine = { key: TranslationKeys; values: Record<string, string | number> };

/** The tool's name as a title: `send_gmail_message` and `createJiraIssue` read `Send gmail message` and `Create jira issue`. */
export function toolTitle(tool: string): string {
  const words = tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .toLowerCase();
  return words === '' ? tool : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What the call did, one line per fact the ledger kept (`approvalSummary.ts` in the api package): never a message or document text. */
export function factLines(facts: LedgerFacts | null | undefined): FactLine[] {
  const lines: FactLine[] = [];
  if (facts == null) {
    return lines;
  }
  const { recipients, amount, host, file } = facts;
  if (recipients != null && recipients.count > 0) {
    const domains = recipients.domains.join(', ');
    const one = recipients.count === 1;
    lines.push({
      key:
        domains === ''
          ? one
            ? 'com_ledger_fact_recipients_one'
            : 'com_ledger_fact_recipients_other'
          : one
            ? 'com_ledger_fact_recipients_at_one'
            : 'com_ledger_fact_recipients_at_other',
      values: { count: recipients.count, domains },
    });
  }
  if (amount) {
    lines.push({ key: 'com_ledger_fact_amount', values: { amount } });
  }
  if (host) {
    lines.push({ key: 'com_ledger_fact_page', values: { host } });
  }
  if (file) {
    lines.push(
      file.sizeBytes == null
        ? { key: 'com_ledger_fact_file', values: { name: file.name } }
        : {
            key: 'com_ledger_fact_file_sized',
            values: { name: file.name, size: formatFileSize(file.sizeBytes) },
          },
    );
  }
  return lines;
}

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
