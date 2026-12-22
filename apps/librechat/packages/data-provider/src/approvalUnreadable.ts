/**
 * How the reason of an approval says that the call asks because its arguments could not be read, not because they
 * are shown to change something. The server writes it in the reason the model is told
 * (`packages/api/src/agents/hitl/readCalls.ts`) and the card reads it back, so the person is not told that a call
 * nobody could read is a change. They share the words here because the two disagreeing would bring that sentence back.
 */
export const APPROVAL_UNREADABLE_CALL =
  'this call could not be read to tell whether it is one of them';

/** Whether an approval's reason says its call could not be read. The reason quotes the call's arguments in brackets, which the model wrote: only what comes before them counts. */
export function isUnreadableApproval(reason?: string | null): boolean {
  return typeof reason === 'string' && reason.split(' (')[0].includes(APPROVAL_UNREADABLE_CALL);
}
