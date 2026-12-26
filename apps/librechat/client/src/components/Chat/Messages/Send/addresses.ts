/**
 * TENANT-ONLY. What an address field of a message says: its mailboxes split, the real address kept beside the name, and a name
 * that claims another domain flagged. Invisible and bidi characters are made visible wherever a string identifies something.
 */
import { boundApprovalLabel } from '@librechat/chat';

/**
 * Format and filler characters that draw nothing: a zero-width space in an address looks like the
 * address without it. Free message text keeps U+200D, which joins emoji sequences.
 */
/* eslint-disable no-misleading-character-class -- the list is the characters themselves */
const INVISIBLE_IN_FIELD =
  /[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200d\u2060-\u2065\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
const INVISIBLE_IN_TEXT =
  /[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200c\u2060-\u2065\u2066-\u2069\u202a-\u202e\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/u;
/* eslint-enable no-misleading-character-class */

function revealInvisible(value: string, pattern: RegExp): string {
  return value.replace(pattern, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return `\\u${codePoint.toString(16).padStart(4, '0')}`;
  });
}

/** A header or argument value with control, bidi and invisible characters made visible. */
export const visible = (value: string): string =>
  revealInvisible(boundApprovalLabel(value, Number.MAX_SAFE_INTEGER).label, INVISIBLE_IN_FIELD);

/** Whether a message's text holds characters that draw nothing or turn the reading order. */
export const holdsInvisible = (value: string): boolean => INVISIBLE_IN_TEXT.test(value);

export interface Mailbox {
  /** The addr-spec as written. For an unreadable entry, the whole entry. */
  address: string;
  name?: string;
  valid: boolean;
  nameHasAt: boolean;
  nameOtherDomain: boolean;
  nonAscii: boolean;
}

/** Split at commas and semicolons that sit outside quotes, comments and angle brackets. */
function splitTopLevel(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let angle = false;
  let comment = 0;
  let escaped = false;
  for (const ch of input) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (quoted || comment > 0)) {
      current += ch;
      escaped = true;
      continue;
    }
    if (quoted) {
      if (ch === '"') quoted = false;
      current += ch;
      continue;
    }
    if (comment > 0) {
      if (ch === '(') comment++;
      else if (ch === ')') comment--;
      current += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === '(') comment = 1;
    else if (ch === '<') angle = true;
    else if (ch === '>') angle = false;
    else if (!angle && (ch === ',' || ch === ';')) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** Remove `(comments)` outside quotes and hand them back, so a comment is shown, not lost. */
function extractComments(input: string): { text: string; comments: string[] } {
  let text = '';
  const comments: string[] = [];
  let quoted = false;
  let depth = 0;
  let comment = '';
  let escaped = false;
  for (const ch of input) {
    if (depth > 0) {
      if (escaped) {
        comment += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '(') {
        depth++;
        comment += ch;
      } else if (ch === ')') {
        depth--;
        if (depth === 0) comments.push(comment.trim());
        else comment += ch;
      } else {
        comment += ch;
      }
      continue;
    }
    if (quoted) {
      if (ch === '"') quoted = false;
      text += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      text += ch;
    } else if (ch === '(') {
      depth = 1;
      comment = '';
    } else {
      text += ch;
    }
  }
  if (depth > 0) {
    /* An unterminated comment: keep it visible as written. */
    text += `(${comment}`;
  }
  return { text, comments: comments.filter((value) => value.length > 0) };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

const LOCAL_PART = /^(?:"(?:[^"\\]|\\.)+"|[^\s@<>,;:"()[\]\\]+)$/;
const DOMAIN_PART = /^[^\s@<>,;"()\\]+$/;
const DOMAIN_TOKEN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
/** A display name is scanned up to this length: the whole name is still drawn. */
const NAME_SCAN_CHARS = 1000;

/** Domain-like words in a display name, found token by token so hostile input stays linear. */
function domainsInName(name: string): string[] {
  return name
    .slice(0, NAME_SCAN_CHARS)
    .split(/[^a-z0-9.-]+/i)
    .map((token) => token.replace(/^\.+|\.+$/g, ''))
    .filter((token) => DOMAIN_TOKEN.test(token));
}

function makeMailbox(rawAddress: string, rawName: string | undefined): Mailbox {
  const address = rawAddress.trim();
  const name = rawName === undefined || rawName.trim() === '' ? undefined : rawName.trim();
  const at = address.lastIndexOf('@');
  const local = at > 0 ? address.slice(0, at) : '';
  const domain = at > 0 ? address.slice(at + 1) : '';
  const valid = at > 0 && LOCAL_PART.test(local) && DOMAIN_PART.test(domain);
  const lowerDomain = domain.toLowerCase();
  let nameOtherDomain = false;
  if (name !== undefined && valid) {
    for (const token of domainsInName(name)) {
      const lower = token.toLowerCase();
      const same =
        lower === lowerDomain ||
        lowerDomain.endsWith(`.${lower}`) ||
        lower.endsWith(`.${lowerDomain}`);
      if (!same) nameOtherDomain = true;
    }
  }
  return {
    address,
    name,
    valid,
    nameHasAt: name !== undefined && name.includes('@'),
    nameOtherDomain,
    nonAscii: /[^\u0020-\u007e]/.test(address),
  };
}

function parseMailbox(segment: string): Mailbox | undefined {
  let entry = segment.trim();
  /* `Group name: a@x.test` : the label is dropped, the member is kept. */
  const group = /^([^"<>@:]*):([\s\S]*)$/.exec(entry);
  if (group) entry = group[2].trim();
  if (entry === '') return undefined;
  const { text, comments } = extractComments(entry);
  const angled = /^([\s\S]*)<([^<>]*)>\s*$/.exec(text);
  let mailbox: Mailbox;
  if (angled) {
    const display = [unquote(angled[1]), ...comments].filter((part) => part !== '').join(' ');
    mailbox = makeMailbox(angled[2], display);
  } else {
    mailbox = makeMailbox(text.trim(), comments.length > 0 ? comments.join(' ') : undefined);
  }
  /* An unterminated quote can swallow what follows it: do not vouch for the address. */
  const quotes = text.match(/(?<!\\)"/g)?.length ?? 0;
  return quotes % 2 === 1 ? { ...mailbox, valid: false } : mailbox;
}

/** Every mailbox of a To/Cc/Bcc value; a value that is neither a string nor a list is unreadable. */
/** The mailboxes a string names; an address list splits at commas and semicolons. */
export function parseRecipients(value: string): Mailbox[] {
  return splitTopLevel(value).flatMap((segment) => parseMailbox(segment) ?? []);
}

/** A name shown beside an address, checked against it the way a header's display name is. */
export const mailboxNamed = (address: string, name: string): Mailbox => makeMailbox(address, name);
