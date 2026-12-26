/** TENANT-ONLY. The messages a person has not decided yet, and what they may write to send them (`./order.ts`). */

import { MESSAGE_HELD_MARK } from 'librechat-data-provider';

/** A call left out of a partial decision: it comes back on a new pause, and the model is not asked in between. */
export const HELD_REASON: string = `${MESSAGE_HELD_MARK}] Not sent: it waits for the person on its card.`;

/** A call waiting while the voice answers what the person wrote instead of deciding. */
export const ANSWER_FIRST_REASON: string =
  `${MESSAGE_HELD_MARK}, answer first] The person wrote something else while this message waited for them. It was not sent ` +
  'and it still waits on its card: answer them. Send nothing unless they ask for other messages; then call the sending tool ' +
  'with the new text. A message to the same people replaces the waiting one. To add one instead, call the waiting one again ' +
  'with its text, then the new one.';

/** A go-ahead is the whole message and one of these, in the product's languages. Anything else is an ordinary message. */
const GO_AHEAD = new Set(
  [
    'send, send it, send them, send all, go, go ahead, ok send, ok send it, ok send them, yes send, yes send it',
    'manda, mandalo, mandala, mandali, mandale, mandali tutti, manda pure, ok manda, ok mandalo, ok mandali, si manda, sì manda',
    'invia, invialo, inviala, inviali, inviale, inviali tutti, invia pure, ok invia, ok invialo, ok inviali, si invia, sì invia',
    'vai, vai manda, ok vai',
  ]
    .join(', ')
    .split(', '),
);

export function isGoAhead(text: string): boolean {
  /** A question is not a yes. */
  if (text.includes('?')) {
    return false;
  }
  /** Only punctuation and spacing are set aside: a symbol or a picture ("manda ❌") changes what was said. */
  const words = text
    .toLowerCase()
    .replace(/[\p{P}\s]+/gu, ' ')
    .trim();
  return GO_AHEAD.has(words);
}
