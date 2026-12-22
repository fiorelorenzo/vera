/**
 * Product patch: the reason of the approval a write to a shared project's page asks with. The server writes it in the reason the
 * model is told (`api/server/services/projectPageApproval.js`) and the card reads it back to say, in the person's language, who
 * would read what they approve.
 */
export const APPROVAL_SHARED_PAGE =
  'this project is shared: what is written is read by everyone it is shared with';
