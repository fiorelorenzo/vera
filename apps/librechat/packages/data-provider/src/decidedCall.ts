/**
 * TENANT-ONLY. What the thread reads about a tool call a person decided on a card: the stored decision, and, for an edited one,
 * the fields the person changed, which the result of the call carries (`editedNote`).
 */

export interface StoredDecision {
  toolCallId: string;
  name: string;
  decision: 'approve' | 'reject' | 'edit' | 'respond';
  reason: string | null;
  outcome: 'done' | 'failed' | 'unknown' | null;
  decidedAt: string;
  /** The response message the call is in; a subagent's call is in its parent's. */
  messageId: string | null;
  /** The write receipts did not run the approved call: refused, or an earlier outcome replayed. */
  withheld: 'replay' | 'refused' | null;
  /** The sentence the call was asked with, and the line a done call keeps; absent on a row recorded before them. */
  asked?: { ask: string; done: string };
}

/** The words before the changed fields, in the note of an edited call that ran and of one that failed. */
export const EDITED_SENT_MARK = 'What was sent in the fields they changed: ';
export const EDITED_TRIED_MARK = 'What was tried in the fields they changed: ';
const AFTER_FIELDS = ['. That is what exists', '. Use these'];

/** The fields a person changed, read from the call's result; a removed field is `null`. None when the result does not say. */
export function editedFields(output: unknown): Record<string, unknown> | undefined {
  if (typeof output !== 'string') {
    return undefined;
  }
  for (const mark of [EDITED_SENT_MARK, EDITED_TRIED_MARK]) {
    const from = output.indexOf(mark);
    if (from < 0) {
      continue;
    }
    const rest = output.slice(from + mark.length);
    for (const after of AFTER_FIELDS) {
      /** A field's own words may hold the closing sentence: the first cut that parses is the whole object. */
      for (let at = rest.indexOf(after); at >= 0; at = rest.indexOf(after, at + 1)) {
        try {
          const parsed: unknown = JSON.parse(rest.slice(0, at));
          if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          continue;
        }
      }
    }
  }
  return undefined;
}
