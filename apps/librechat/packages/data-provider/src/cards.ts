/**
 * The card a voice puts in the chat on purpose (`present_card`, LOR-995; docs/write-approval-gate.md, "Cards a model composes"):
 * the limits of what the model may write, the effects a button may carry and the one rule for what an `open` effect may open. The
 * server validates a card with these before it is drawn and the client checks the same rules before it acts, because a card that
 * does not wait is the model's own arguments and nothing else vouches for them.
 */

export const PRESENT_CARD_TOOL_NAME = 'present_card';

/**
 * The two tools that pause a run on the `ask_user_question` interrupt: the question a voice asks and the card it presents. Everything
 * that keys on that interrupt's tool call (stamping the answer on the stored part, its provenance, the abort filter, the live fold of a
 * thread) treats them alike.
 */
export function isAskToolName(name: unknown): boolean {
  return name === 'ask_user_question' || name === PRESENT_CARD_TOOL_NAME;
}

/** The id of the choice question a presented card rides in, as an `ask_user_question` batch. */
export const PRESENT_CARD_QUESTION_ID = 'card';

/** What a field the person left empty is sent as: the ask route refuses an empty answer. */
export const PRESENT_CARD_EMPTY_FIELD = '-';

export const PRESENT_CARD_LIMITS = {
  title: 80,
  body: 2000,
  label: 32,
  buttons: 4,
  fields: 3,
  fieldLabel: 80,
  replyText: 280,
  toolName: 200,
  argsJson: 4000,
  target: 2000,
} as const;

/**
 * The effects a voice's own card may carry: nothing here decides a paused call. `approve`, `decline` and `approve_edit` do not
 * exist on this card, so it can never approve its own action or anyone else's.
 */
export const PRESENT_CARD_EFFECTS = ['reply', 'call_tool', 'open', 'dismiss'] as const;
export type PresentCardEffect = (typeof PRESENT_CARD_EFFECTS)[number];

/** A button of a card as stored and drawn. `target` is the tool name (`call_tool`) or the path or link (`open`). */
export interface PresentedCardButton {
  id: string;
  effect: PresentCardEffect;
  label: string;
  target?: string;
  args?: Record<string, unknown>;
}

export interface PresentedCardField {
  id: string;
  label: string;
}

/** A card a voice presented, in the shape every reader of it uses. */
export interface PresentedCard {
  title: string;
  body: string;
  buttons: PresentedCardButton[];
  fields: PresentedCardField[];
  /** The run stops until the person presses a button. */
  wait: boolean;
}

/** One in-app place a card may send the person to, by its whole path. */
const APP_PATHS: readonly RegExp[] = [
  /^\/c\/[A-Za-z0-9_-]{1,64}$/,
  /^\/approvals$/,
  /^\/artifacts(\/[A-Za-z0-9_-]{1,100})?$/,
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
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > PRESENT_CARD_LIMITS.target) {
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

/** Whether a stored button can be acted on: its effect is on the list and its target passes its own rule. */
export function isActionableCardButton(button: PresentedCardButton): boolean {
  if (button.effect === 'open') {
    return resolveOpenTarget(button.target) != null;
  }
  if (button.effect === 'call_tool') {
    return typeof button.target === 'string' && button.target.length > 0;
  }
  return PRESENT_CARD_EFFECTS.includes(button.effect);
}
