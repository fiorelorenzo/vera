/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * The turn the head starts by itself when the person hands a browser back (LOR-1154) arrives as a user message whose text the
 * model reads: one fixed English line, then one JSON line. The chat draws it as a system line, never as words the person
 * wrote, the way upstream draws a subagent wake-up (`wakeup.ts`). Header and payload must both match, so a person who quotes
 * the line mid-message still sees their own message.
 */

/** Mirrors `RETURNED_HEADER` in `api/server/services/tenantResume.js`: change both together. */
const RETURNED_HEADER =
  'The person handed a browser back to you. Take a new snapshot before you act on it, then carry on with the task.\n';

export interface BrowserReturned {
  /** The browser's name as the panel shows it. */
  browser: string;
}

export function parseBrowserReturned(text?: string | null): BrowserReturned | null {
  if (!text || !text.startsWith(RETURNED_HEADER)) {
    return null;
  }
  const line = text.slice(RETURNED_HEADER.length);
  if (line.includes('\n')) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(line);
  } catch {
    return null;
  }
  if (
    payload == null ||
    typeof payload !== 'object' ||
    !('kind' in payload) ||
    payload.kind !== 'browser_returned' ||
    !('browser' in payload) ||
    typeof payload.browser !== 'string' ||
    payload.browser.trim() === ''
  ) {
    return null;
  }
  return { browser: payload.browser.trim() };
}
