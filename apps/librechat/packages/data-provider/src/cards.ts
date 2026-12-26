/**
 * What an `open` effect may open, and the tools that pause a run to ask the person: the rules the server and the head share for a card
 * a model writes (docs/develop/write-approval-gate.md, "Surfaces a voice presents").
 */
import { PRESENT_TOOL_NAME } from './a2ui/present';

/**
 * The two tools that pause a run on the `ask_user_question` interrupt: the question a voice asks and the surface it presents. Everything
 * that keys on that interrupt's tool call (stamping the answer on the stored part, its provenance, the abort filter, the live fold of a
 * thread) treats them alike.
 */
export function isAskToolName(name: unknown): boolean {
  return name === 'ask_user_question' || name === PRESENT_TOOL_NAME;
}

const MAX_TARGET_CHARS = 2000;

/** One in-app place a card may send the person to, by its whole path. */
const APP_PATHS: readonly RegExp[] = [
  /^\/c\/[A-Za-z0-9_-]{1,64}$/,
  /^\/approvals$/,
  /^\/artifacts(\/[A-Za-z0-9_-]{1,100})?$/,
  /**
   * The Files page: a folder, and the open file (`?open=`), each name URL encoded and none of them `.` or `..`. A dot or a slash
   * is never encoded in a name, so an encoded one in the path is refused.
   */
  /^\/files(\/(?!\.{1,2}(\/|\?|$))([A-Za-z0-9._~!'()*-]|%(?!2[EeFf])[0-9A-Fa-f]{2})+)*(\?open=[A-Za-z0-9._~%!'()*-]+)?$/,
  /^\/schedules$/,
  /^\/skills$/,
  /^\/memory$/,
  /^\/connections$/,
  /^\/search$/,
];

export type OpenTarget =
  | { kind: 'path'; href: string }
  | { kind: 'link'; href: string; host: string };

// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0020\u007F\\]/;

/**
 * What an `open` effect may open: one of the head's own paths from a fixed table, or an `https` link with no credentials in it.
 * `javascript:`, `data:`, `file:`, `http:`, a protocol-relative address, a relative path outside the table and anything with a
 * space, a control character or a backslash is refused (null).
 */
export function resolveOpenTarget(raw: unknown): OpenTarget | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TARGET_CHARS) {
    return null;
  }
  if (UNSAFE_CHARS.test(raw)) {
    return null;
  }
  if (raw.startsWith('/')) {
    return APP_PATHS.some((pattern) => pattern.test(raw)) ? { kind: 'path', href: raw } : null;
  }
  if (!/^https:\/\//i.test(raw)) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.hostname === ''
    ) {
      return null;
    }
    return { kind: 'link', href: url.href, host: url.hostname };
  } catch {
    return null;
  }
}
