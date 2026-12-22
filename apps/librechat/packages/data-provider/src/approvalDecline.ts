/**
 * What the model reads when the person says no to a tool approval card.
 *
 * The SDK stores a declined call as the tool result "Blocked: <reason>" and falls back to the
 * card's own question text when the decision carries no reason. That text says the call "has not
 * happened yet" and can still be approved, so a model that read it after a no told the person the
 * action was waiting on a card that was already answered (a mail, measured live 2026-10-28; a browser click, 2026-10-15). A no always gets a reason of its own: the server writes
 * it when it adapts the decision for the run, and the browser card reads the stored result back
 * with {@link APPROVAL_DECLINED_PREFIX} to tell a no from a call a hook denied. They share the
 * words here because the two disagreeing would silently turn a no into a failure on reload.
 *
 * Model-facing, so in the language of every other instruction the model reads, not a locale key.
 */
export const APPROVAL_DECLINED_PREFIX =
  'The person answered no to this action in the chat. It did not run.';

/** How the result of a call a person approved on its card is marked (the head appends it to the result of an MCP call). */
export const APPROVED_IN_CHAT_MARK = '[Approved in chat]';

/** A no with nothing added. */
export const APPROVAL_DECLINED_FOR_MODEL = `${APPROVAL_DECLINED_PREFIX} Do not retry it or reach the same result another way; tell them you left it and ask what they want instead.`;

/**
 * The reason a declined call carries to the model. `note` is what the person typed in the card, if
 * anything: it is added after the outcome, never in place of it, so the model still reads that the
 * call did not run, and may act on the note instead of retrying the same call.
 */
export function approvalDeclinedReason(note?: string | null): string {
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (trimmed === '') {
    return APPROVAL_DECLINED_FOR_MODEL;
  }
  // A client that already words the no itself (a tab opened before this existed) is not wrapped twice.
  if (trimmed.startsWith(APPROVAL_DECLINED_PREFIX)) {
    return trimmed;
  }
  return `${APPROVAL_DECLINED_PREFIX} They added: "${trimmed}". Do not run it again as it stands; act on what they added, or ask what they want instead.`;
}

const ADDED_NOTE = /^ They added: "([\s\S]*)"\. Do not run it again as it stands;/;

/**
 * Reads a stored tool result back: `null` unless it is the SDK's block of a call the person answered no to (`Blocked: ` +
 * {@link approvalDeclinedReason}), else what they typed in the card (`note`, `null` when they typed none). The reason
 * is the model's; the head shows the person their own line from this, in their language.
 */
export function readApprovalDecline(output: string): { note: string | null } | null {
  const text = output.trim();
  const head = `Blocked: ${APPROVAL_DECLINED_PREFIX}`;
  if (!text.startsWith(head)) {
    return null;
  }
  const rest = text.slice(head.length);
  if (`${APPROVAL_DECLINED_PREFIX}${rest}` === APPROVAL_DECLINED_FOR_MODEL) {
    return { note: null };
  }
  return { note: ADDED_NOTE.exec(rest)?.[1] ?? null };
}
