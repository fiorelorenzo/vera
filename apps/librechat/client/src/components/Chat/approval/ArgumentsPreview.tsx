import { memo, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, EyeOff, TriangleAlert } from 'lucide-react';
import type { Agents } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { ApprovalPreview, MessageToolKind } from '@librechat/chat';
import {
  boundApprovalLabel,
  buildApprovalPreview,
  parseArguments,
  resolveEffectiveArguments,
  revealControlCharacters,
} from '@librechat/chat';
import { useApprovalContext } from '~/components/Chat/Messages/Content/ApprovalContext';
import { ChatContext } from '~/Providers/ChatContext';
import { useLocalize } from '~/hooks';

/**
 * The body of one approval card in the composer panel.
 *
 * For the send tools (Gmail, WhatsApp text and media, Telegram, Slack) it draws the message that is about to
 * leave, from the exact object that will run: the arguments of the interrupt, or the parsed Edit
 * text while Edit is the active decision. Everything is a React text node built from that object.
 * Nothing is fetched, nothing is rendered as HTML, and anything the server adds at send time is
 * listed as such rather than guessed at. Every other tool, and every message whose arguments
 * cannot be read, keeps the JSON block. Where the policy allows an edit, the subject and the text are changed in place in the
 * preview: that writes the call's Edit draft, so what is sent is the arguments with those two fields changed, which the server
 * checks like any edit.
 *
 * What it draws by default is bounded, because a model carrying injected text can send thousands
 * of recipients or a subject of tens of thousands of characters, and the decision buttons sit
 * under the preview: a recipient list shows its first few with the total beside them, a long
 * text shows its first characters, and each has one tap to the whole, which then scrolls inside
 * a box of its own height instead of pushing the buttons away.
 */

const MAX_BODY_CHARS = 100_000;
/** Addresses drawn per recipient row before "Show all". */
const COLLAPSED_ADDRESSES = 3;
const COLLAPSED_ATTACHMENTS = 3;
const COLLAPSED_OTHERS = 5;
/** Characters of one text value drawn before "Show all". */
const COLLAPSED_ADDRESS_CHARS = 120;
const COLLAPSED_SUBJECT_CHARS = 200;
const COLLAPSED_VALUE_CHARS = 300;
/** A list or text opened in full scrolls inside this height. */
const OPENED_BOX = 'max-h-56 overflow-y-auto';
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

type Localize = (
  key: TranslationKeys,
  options?: Record<string | number, string | number>,
) => string;

/**
 * Format and filler characters that draw nothing: a zero-width space in an address looks like the
 * address without it. Revealed in every field that identifies something. Free message text keeps
 * U+200D, which joins emoji sequences.
 */
/* eslint-disable no-misleading-character-class -- the list is the characters themselves */
const INVISIBLE_IN_FIELD =
  /[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200d\u2060-\u2065\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
const INVISIBLE_IN_TEXT =
  /[\u00ad\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200c\u2060-\u2065\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;
/* eslint-enable no-misleading-character-class */

function revealInvisible(value: string, pattern: RegExp): string {
  return value.replace(pattern, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return `\\u${codePoint.toString(16).padStart(4, '0')}`;
  });
}

/** A header or argument value with control, bidi and invisible characters made visible. */
const visible = (value: string): string =>
  revealInvisible(boundApprovalLabel(value, NO_LIMIT).label, INVISIBLE_IN_FIELD);

/** Message text: control and bidi characters revealed, emoji joiners left alone. */
const visibleText = (value: string): string =>
  revealInvisible(revealControlCharacters(value), INVISIBLE_IN_TEXT);

class Unreadable extends Error {}

export interface Notice {
  key: TranslationKeys;
  values?: Record<number, string>;
}

export interface Mailbox {
  /** The addr-spec as written. For an unreadable entry, the whole entry. */
  address: string;
  name?: string;
  valid: boolean;
  nameHasAt: boolean;
  nameOtherDomain: boolean;
  nonAscii: boolean;
}

export interface AttachmentRow {
  label: string;
  /** `conversation`: `{ "file_id": ... }`, a file of this conversation the head attaches. */
  source: 'path' | 'url' | 'content' | 'conversation' | 'none';
  detail?: string;
  kb?: number;
  mimeType?: string;
  contentId?: string;
  extra?: string;
  /** Keys the server ignores because the URL wins (it fetches the URL and drops these). */
  ignoredKeys?: string[];
  /** Inline content with no filename: the server skips such an entry. */
  skipped?: boolean;
}

export interface OtherParam {
  key: string;
  value: string;
}

export interface EmailModel {
  kind: 'email';
  from?: Mailbox;
  /** Gmail account the call runs as, when it differs from the From address shown. */
  account?: string;
  to: Mailbox[];
  cc: Mailbox[];
  bcc: Mailbox[];
  /** reply_all with no explicit To: the server fills the recipients in. */
  toFromServer: boolean;
  recipientCount: number;
  subject: string;
  /** The subject as the argument holds it, for its input. */
  rawSubject: string;
  attachments: AttachmentRow[];
  body: string;
  bodyFormat: 'plain' | 'html';
  subjectKey: string;
  bodyKey: string;
  notices: Notice[];
  others: OtherParam[];
  /** Keys the server ignores because the message is a forward. */
  ignoredWhenForwarding: OtherParam[];
}

/** A message to one chat: WhatsApp, Telegram or Slack. */
export interface ChatModel {
  kind: 'whatsapp' | 'telegram' | 'slack';
  chatId: string;
  chatType: 'contact' | 'group' | 'other';
  /** Digits of a contact JID's user part. */
  number?: string;
  quotedMessageId?: string;
  body: string;
  /** The argument the text is in, when it can be changed; a forwarded message has none. */
  bodyKey?: string;
  attachments: AttachmentRow[];
  notices: Notice[];
  others: OtherParam[];
}

export type MessageModel = EmailModel | ChatModel;

/* ----------------------------------------------------------------------------------------- *
 * Header strings: split into mailboxes, keep the real address, flag a misleading name.
 * ----------------------------------------------------------------------------------------- */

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
export function parseRecipients(value: unknown): Mailbox[] {
  if (value === undefined || value === null) return [];
  const strings = Array.isArray(value) ? value : [value];
  const mailboxes: Mailbox[] = [];
  for (const item of strings) {
    if (typeof item !== 'string') throw new Unreadable('recipients');
    for (const segment of splitTopLevel(item)) {
      const mailbox = parseMailbox(segment);
      if (mailbox) mailboxes.push(mailbox);
    }
  }
  return mailboxes;
}

/* ----------------------------------------------------------------------------------------- *
 * HTML body: an inert text rendition, never markup.
 * ----------------------------------------------------------------------------------------- */

const SKIPPED_TAGS: Record<string, true> = {
  SCRIPT: true,
  STYLE: true,
  HEAD: true,
  TEMPLATE: true,
};
/** Blocks that sit apart from their neighbours by a blank line. */
const PARAGRAPH_TAGS: Record<string, true> = {
  P: true,
  H1: true,
  H2: true,
  H3: true,
  H4: true,
  H5: true,
  H6: true,
  BLOCKQUOTE: true,
  PRE: true,
  UL: true,
  OL: true,
  TABLE: true,
  HR: true,
};
/** Blocks that start on their own line. */
const LINE_TAGS: Record<string, true> = {
  ADDRESS: true,
  ARTICLE: true,
  ASIDE: true,
  DD: true,
  DETAILS: true,
  DIV: true,
  DL: true,
  DT: true,
  FIELDSET: true,
  FIGCAPTION: true,
  FIGURE: true,
  FOOTER: true,
  FORM: true,
  HEADER: true,
  LI: true,
  MAIN: true,
  NAV: true,
  SECTION: true,
  TR: true,
  TBODY: true,
  THEAD: true,
  TFOOT: true,
};

/**
 * Turn an HTML body into plain text with link targets written out (`text [https://href]`).
 * `DOMParser` builds a document with no browsing context: scripts do not run and nothing is
 * requested. The tree is only read, never inserted into the page. Returns null when the
 * document cannot be walked, so the caller can show the source instead.
 */
export function htmlToText(html: string, imageLabel: string): string | null {
  try {
    const TARGET_ATTRIBUTES = [
      'src',
      'srcset',
      'action',
      'formaction',
      'poster',
      'data',
      'background',
    ];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let out = '';
    const endLine = () => {
      if (out !== '' && !out.endsWith('\n')) out += '\n';
    };
    const endParagraph = () => {
      endLine();
      if (out !== '' && !out.endsWith('\n\n')) out += '\n';
    };
    const walk = (node: Node, pre: boolean): void => {
      if (node.nodeType === 3) {
        const text = node.nodeValue ?? '';
        let collapsed = pre ? text : text.replace(/[ \t\r\n\f]+/g, ' ');
        if (!pre && (out === '' || out.endsWith('\n') || out.endsWith(' '))) {
          collapsed = collapsed.replace(/^ /, '');
        }
        out += collapsed;
        return;
      }
      if (node.nodeType === 8) {
        /* Outlook conditional comments are markup some clients render: write them out. */
        const data = node.nodeValue ?? '';
        if (/^\s*\[if\b/i.test(data)) out += `[<!--${data.replace(/\s+/g, ' ')}-->]`;
        return;
      }
      if (node.nodeType !== 1) return;
      const writeTargets = (element: Element, names: string[]) => {
        for (const name of names) {
          const value = element.getAttribute(name)?.trim();
          if (value) out += ` [${name} ${value}]`;
        }
      };
      const element = node as Element;
      const tag = element.tagName.toUpperCase();
      if (SKIPPED_TAGS[tag] === true) return;
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      if (tag === 'IMG') {
        const alt = element.getAttribute('alt')?.trim();
        const src = element.getAttribute('src')?.trim();
        out += `[${imageLabel}${alt ? ` ${alt}` : ''}${src ? ` ${src}` : ''}]`;
        writeTargets(element, ['srcset', 'background']);
        return;
      }
      if (tag === 'A') {
        const href = element.getAttribute('href')?.trim();
        const start = out.length;
        element.childNodes.forEach((child) => walk(child, pre));
        if (href) {
          const text = out.slice(start).trim();
          if (text === '') out = `${out.slice(0, start)}[${href}]`;
          else if (text !== href) out += ` [${href}]`;
        }
        return;
      }
      const paragraph = PARAGRAPH_TAGS[tag] === true;
      const line = paragraph || LINE_TAGS[tag] === true;
      if (paragraph) endParagraph();
      else if (line) endLine();
      if (tag === 'LI') out += '- ';
      if (tag === 'HR') out += '---';
      if ((tag === 'TD' || tag === 'TH') && out !== '' && !out.endsWith('\n')) out += ' | ';
      const childPre = pre || tag === 'PRE';
      element.childNodes.forEach((child) => walk(child, childPre));
      writeTargets(element, ['href', ...TARGET_ATTRIBUTES]);
      if (paragraph) endParagraph();
      else if (line) endLine();
    };
    walk(doc.documentElement, false);
    return out
      .split('\n')
      .map((row) => row.trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------------------------------- *
 * The model: only what the arguments say, plus a labelled list of what the server adds.
 * ----------------------------------------------------------------------------------------- */

function readString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Unreadable(key);
  return value;
}

function readFlag(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new Unreadable(key);
  return value;
}

/** Longest argument value drawn in full; the raw arguments hold the rest. */
const MAX_VALUE_CHARS = 4000;

function formatValue(value: unknown): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  return visible(
    text.length > MAX_VALUE_CHARS
      ? `${text.slice(0, MAX_VALUE_CHARS)}…(+${text.length - MAX_VALUE_CHARS})`
      : text,
  );
}

/** `intent` is Vera's own field, said in words above the card: the raw arguments keep it, no list of what a tool receives. */
function otherParams(args: Record<string, unknown>, drawn: Set<string>): OtherParam[] {
  return Object.keys(args)
    .filter((key) => key !== 'intent' && !drawn.has(key))
    .map((key) => ({ key: visible(key), value: formatValue(args[key]) }));
}

function cutBody(body: string): { text: string; cut: boolean } {
  return body.length > MAX_BODY_CHARS
    ? { text: body.slice(0, MAX_BODY_CHARS), cut: true }
    : { text: body, cut: false };
}

const ATTACHMENT_KEYS: Record<string, true> = {
  filename: true,
  name: true,
  path: true,
  url: true,
  content: true,
  mime_type: true,
  mimetype: true,
  content_id: true,
  file_id: true,
};

/**
 * One attachment, read the way workspace-mcp reads it (gmail_tools.py): a `url` key wins and the
 * server fetches it, dropping `path` and `content`; otherwise `path` wins over `content`; inline
 * `content` without a filename is skipped.
 */
function parseAttachment(entry: unknown): AttachmentRow {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return { label: formatValue(entry), source: 'none' };
  }
  const record = entry as Record<string, unknown>;
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);
  const text = (key: string): string | undefined =>
    typeof record[key] === 'string' && record[key] !== '' ? (record[key] as string) : undefined;
  const filename = text('filename') ?? text('name');
  const path = text('path');
  const content = text('content');
  const mimeType = text('mime_type') ?? text('mimetype');
  const contentId = text('content_id');
  const extraKeys = Object.keys(record).filter((key) => ATTACHMENT_KEYS[key] !== true);
  const extra =
    extraKeys.length > 0
      ? formatValue(Object.fromEntries(extraKeys.map((key) => [key, record[key]])))
      : undefined;
  const base = {
    mimeType: mimeType === undefined ? undefined : visible(mimeType),
    contentId: contentId === undefined ? undefined : visible(contentId),
    extra,
  };
  if (has('file_id') && !has('url') && path === undefined && content === undefined) {
    return {
      label: visible(filename ?? ''),
      source: 'conversation',
      detail: visible(text('file_id') ?? formatValue(record.file_id)),
      ...base,
    };
  }
  if (has('url')) {
    const url = typeof record.url === 'string' ? record.url : undefined;
    return {
      label: visible(filename ?? url ?? ''),
      source: 'url',
      detail: formatValue(record.url),
      ignoredKeys: ['path', 'content'].filter(has),
      ...base,
    };
  }
  if (path !== undefined) {
    const basename = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    return {
      label: visible(filename ?? basename),
      source: 'path',
      detail: visible(path),
      ignoredKeys: ['content'].filter(has),
      ...base,
    };
  }
  if (content !== undefined) {
    return {
      label: visible(filename ?? ''),
      source: 'content',
      kb: Math.max(1, Math.round((content.length * 3) / 4 / 1024)),
      skipped: filename === undefined,
      ...base,
    };
  }
  return { label: visible(filename ?? ''), source: 'none', ...base };
}

function parseEmail(args: Record<string, unknown>): EmailModel {
  const drawn = new Set([
    'to',
    'cc',
    'bcc',
    'subject',
    'body',
    'body_format',
    'from_name',
    'from_email',
    'user_google_email',
    'attachments',
  ]);
  const to = parseRecipients(args.to);
  const cc = parseRecipients(args.cc);
  const bcc = parseRecipients(args.bcc);
  const subject = readString(args, 'subject') ?? '';
  const rawBody = readString(args, 'body') ?? '';
  const format = readString(args, 'body_format');
  if (format !== undefined && format !== 'plain' && format !== 'html') throw new Unreadable('fmt');
  const fromEmail = readString(args, 'from_email')?.trim();
  const fromName = readString(args, 'from_name');
  const account = readString(args, 'user_google_email')?.trim();
  const fromAddress = fromEmail || account;
  const attachmentsValue = args.attachments;
  if (attachmentsValue !== undefined && attachmentsValue !== null) {
    if (!Array.isArray(attachmentsValue)) throw new Unreadable('attachments');
  }
  const attachments = (Array.isArray(attachmentsValue) ? attachmentsValue : []).map(
    parseAttachment,
  );

  const replyAll = readFlag(args, 'reply_all');
  const signature = readFlag(args, 'include_signature');
  const quote = readFlag(args, 'quote_original');
  const forwardId = readString(args, 'forward_message_id');
  const inReplyTo = readString(args, 'in_reply_to');
  const threadId = readString(args, 'thread_id') ?? '';
  const withForwardedAttachments = readFlag(args, 'include_forwarded_attachments');

  const notices: Notice[] = [];
  const ignoredWhenForwarding: OtherParam[] = [];
  const forwarding = forwardId !== undefined && forwardId !== '';
  let toFromServer = false;
  if (forwarding) {
    /* The server takes a separate path: only to, cc, bcc, subject, body and the sender apply. */
    notices.push({
      key:
        withForwardedAttachments === false
          ? 'com_ui_message_notice_forward_no_attachments'
          : 'com_ui_message_notice_forward',
      values: { 0: visible(forwardId) },
    });
    if (subject.trim() === '') notices.push({ key: 'com_ui_message_notice_forward_subject' });
    drawn.add('forward_message_id');
    if (withForwardedAttachments !== undefined) drawn.add('include_forwarded_attachments');
    for (const key of [
      'attachments',
      'include_signature',
      'thread_id',
      'in_reply_to',
      'references',
      'quote_original',
      'reply_all',
    ]) {
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        ignoredWhenForwarding.push({ key, value: formatValue(args[key]) });
        drawn.add(key);
      }
    }
    attachments.length = 0;
  } else {
    if (replyAll === true && threadId !== '') {
      notices.push({ key: 'com_ui_message_notice_reply_all' });
      drawn.add('reply_all');
      toFromServer = to.length === 0;
    }
    if (signature !== false) {
      notices.push({ key: 'com_ui_message_notice_signature' });
      if (signature !== undefined) drawn.add('include_signature');
    }
    if (quote === true && threadId !== '') {
      notices.push({ key: 'com_ui_message_notice_quote' });
      drawn.add('quote_original');
    }
    const isReply = (inReplyTo !== undefined && inReplyTo !== '') || threadId !== '';
    if (isReply && !subject.toLowerCase().startsWith('re:')) {
      notices.push({ key: 'com_ui_message_notice_re_prefix' });
    }
  }
  const bodyFormat = format === 'html' ? 'html' : 'plain';
  if (bodyFormat === 'html') {
    notices.push({ key: 'com_ui_message_notice_html' });
  }

  const fromMailbox =
    fromAddress === undefined || fromAddress === ''
      ? undefined
      : makeMailbox(fromAddress, fromName);
  return {
    kind: 'email',
    from: fromMailbox,
    account:
      fromEmail && account && fromEmail.toLowerCase() !== account.toLowerCase()
        ? account
        : undefined,
    to,
    cc,
    bcc,
    toFromServer,
    recipientCount: to.length + cc.length + bcc.length,
    subject: visible(subject),
    rawSubject: subject,
    attachments,
    body: rawBody,
    bodyFormat,
    subjectKey: 'subject',
    bodyKey: 'body',
    notices,
    others: otherParams(args, drawn),
    ignoredWhenForwarding,
  };
}

/*
 * Which argument is the recipient, the text and the message replied to is read from the TOOL'S name, never from which arguments
 * happen to be there: a server ignores the ones it does not know, so a model could add another server's and have the preview name a
 * recipient, or show a text, that is not what is sent.
 */

/** The argument a WhatsApp send carries its file in, when exactly one of the two is there. */
function chatFile(args: Record<string, unknown>): { key: string; row: AttachmentRow } {
  const url = readString(args, 'url');
  const content = readString(args, 'base64');
  const filename = readString(args, 'filename');
  const mimeType = readString(args, 'mimetype');
  const shared = { mimeType: mimeType === undefined ? undefined : visible(mimeType) };
  /** With both, which one the server sends is not ours to guess. */
  if (url && !content) {
    const row = { label: visible(filename ?? url), source: 'url' as const, detail: visible(url) };
    return { key: 'url', row: { ...row, ...shared } };
  }
  if (content && !url) {
    const kb = Math.max(1, Math.round((content.length * 3) / 4 / 1024));
    const row = { label: visible(filename ?? ''), source: 'content' as const, kb };
    return { key: 'base64', row: { ...row, ...shared } };
  }
  throw new Unreadable('file');
}

/** The id a send answers or a forward names: a text or a number, and anything else is left to the list of other parameters. */
function readId(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function parseWhatsApp(args: Record<string, unknown>, toolName: string): ChatModel {
  const media = /^MessageSend(Image|Document)_/.test(toolName);
  const chatId = readString(args, 'chatId');
  const file = media ? chatFile(args) : undefined;
  const bodyKey = media ? 'caption' : 'text';
  const text = readString(args, bodyKey) ?? (media ? '' : undefined);
  if (chatId === undefined || chatId.trim() === '' || text === undefined) {
    throw new Unreadable('whatsapp');
  }
  const drawn = new Set(['chatId', bodyKey]);
  if (file !== undefined) {
    for (const key of [file.key, 'filename', 'mimetype']) drawn.add(key);
  }
  const quoted = readId(args, 'quotedMessageId');
  const notices: Notice[] = [];
  if (quoted !== undefined) {
    notices.push({ key: 'com_ui_message_notice_quoted' });
    drawn.add('quotedMessageId');
  }
  const jid = /^([^@]*)@(c\.us|s\.whatsapp\.net|g\.us)$/.exec(chatId.trim());
  let chatType: ChatModel['chatType'] = 'other';
  if (jid !== null) chatType = jid[2] === 'g.us' ? 'group' : 'contact';
  return {
    kind: 'whatsapp',
    chatId: visible(chatId),
    chatType,
    number: chatType === 'contact' && jid !== null && /^\d+$/.test(jid[1]) ? jid[1] : undefined,
    quotedMessageId: quoted === undefined ? undefined : visible(quoted),
    body: text,
    bodyKey,
    attachments: file === undefined ? [] : [file.row],
    notices,
    others: otherParams(args, drawn),
  };
}

interface ChatShape {
  kind: 'telegram' | 'slack';
  to: string;
  /** Where the text is; a forward has none. */
  text?: string;
  /** The message it answers. */
  reply?: string;
  /** A forward's source chat and message. */
  from?: string;
  forwarded?: string;
}

const SLACK: ChatShape = { kind: 'slack', to: 'channel_id', text: 'message', reply: 'thread_ts' };
const TELEGRAM_SEND: ChatShape = {
  kind: 'telegram',
  to: 'chat_id',
  text: 'message',
  reply: 'reply_to',
};
const TELEGRAM_REPLY: ChatShape = {
  kind: 'telegram',
  to: 'chat_id',
  text: 'text',
  reply: 'message_id',
};
const TELEGRAM_FORWARD: ChatShape = {
  kind: 'telegram',
  to: 'to_chat_id',
  from: 'from_chat_id',
  forwarded: 'message_id',
};

/** Every argument that names a recipient, a text or an answered message for some server. */
const SHAPE_KEYS = [
  'channel_id',
  'thread_ts',
  'chat_id',
  'from_chat_id',
  'to_chat_id',
  'message',
  'text',
  'reply_to',
  'message_id',
];

/**
 * The shape of a tool's send. The head drops a server's name from the front of its tool's, so `send_message` is Telegram's or
 * Slack's: only one naming a `channel_id` is read as Slack, and then one that also names Telegram's `chat_id` is read as neither.
 */
function chatShape(toolName: string, args: Record<string, unknown>): ChatShape {
  if (/^(slack_(send|schedule)_message|schedule_message)_mcp_/.test(toolName)) return SLACK;
  if (toolName.startsWith('reply_to_message_mcp_')) return TELEGRAM_REPLY;
  if (toolName.startsWith('forward_message_mcp_')) return TELEGRAM_FORWARD;
  return Object.prototype.hasOwnProperty.call(args, 'channel_id') ? SLACK : TELEGRAM_SEND;
}

function parseChatMessage(args: Record<string, unknown>, toolName: string): ChatModel {
  const shape = chatShape(toolName, args);
  const own = [shape.to, shape.text, shape.reply, shape.from, shape.forwarded];
  if (
    SHAPE_KEYS.some((key) => !own.includes(key) && Object.prototype.hasOwnProperty.call(args, key))
  ) {
    throw new Unreadable('shape');
  }
  const to = readId(args, shape.to);
  if (to === undefined) throw new Unreadable(shape.to);
  const drawn = new Set([shape.to]);
  const notices: Notice[] = [];
  let body = '';
  if (shape.text !== undefined) {
    const text = readString(args, shape.text);
    if (text === undefined) throw new Unreadable(shape.text);
    body = text;
    drawn.add(shape.text);
  }
  if (shape.from !== undefined && shape.forwarded !== undefined) {
    const source = readId(args, shape.from);
    const forwarded = args[shape.forwarded];
    if (source === undefined || forwarded === undefined) throw new Unreadable(shape.from);
    notices.push({
      key: 'com_ui_message_notice_forwarded',
      values: { 0: formatValue(forwarded), 1: visible(source) },
    });
    drawn.add(shape.from).add(shape.forwarded);
  }
  const reply = shape.reply === undefined ? undefined : readId(args, shape.reply);
  if (reply !== undefined) drawn.add(shape.reply as string);
  return {
    kind: shape.kind,
    chatId: visible(to),
    chatType: 'other',
    quotedMessageId: reply === undefined ? undefined : visible(reply),
    body,
    bodyKey: shape.text,
    attachments: [],
    notices,
    others: otherParams(args, drawn),
  };
}

const PARSERS: Record<
  MessageToolKind,
  (args: Record<string, unknown>, toolName: string) => MessageModel
> = {
  email: parseEmail,
  whatsapp: parseWhatsApp,
  message: parseChatMessage,
};

/** Null when the arguments are not the shape the preview knows: the caller shows the JSON. */
export function parseMessagePreview(
  kind: MessageToolKind,
  args: Record<string, unknown> | undefined,
  toolName: string,
): MessageModel | null {
  if (args === undefined) return null;
  try {
    return PARSERS[kind](args, toolName);
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
}

/* ----------------------------------------------------------------------------------------- *
 * Rendering
 * ----------------------------------------------------------------------------------------- */

const BUTTON_CLASS =
  'inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary hover:text-text-primary aria-pressed:bg-surface-tertiary aria-pressed:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-primary';

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** The first `limit` characters, never ending on half of a surrogate pair. */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, isHighSurrogate(text.charCodeAt(limit - 1)) ? limit - 1 : limit);
}

function ShowToggle({
  expanded,
  controls,
  label,
  onToggle,
  localize,
}: {
  expanded: boolean;
  controls: string;
  label: string;
  onToggle: () => void;
  localize: Localize;
}) {
  return (
    <button
      type="button"
      className={BUTTON_CLASS}
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      {expanded ? (
        <ChevronUp className="size-3.5" aria-hidden="true" />
      ) : (
        <ChevronDown className="size-3.5" aria-hidden="true" />
      )}
      {expanded ? localize('com_ui_message_show_less') : label}
    </button>
  );
}

function LongText({
  text,
  limit,
  className,
  localize,
}: {
  text: string;
  limit: number;
  className: string;
  localize: Localize;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <span
        id={id}
        tabIndex={open ? 0 : undefined}
        data-testid="clamped-text"
        data-open={open}
        className={`${className} ${open ? `block ${OPENED_BOX}` : ''}`}
      >
        {open ? text : `${clip(text, limit)}…`}
      </span>
      <ShowToggle
        expanded={open}
        controls={id}
        label={localize('com_ui_message_show_all_characters', { 0: text.length })}
        onToggle={() => setOpen((current) => !current)}
        localize={localize}
      />
    </>
  );
}

/**
 * One text value, drawn whole when short and cut with the length beside the control when not.
 * Short text is a plain node, so a list of thousands of short values carries no per-item state.
 */
function ClampedText({
  text,
  limit,
  className,
  localize,
}: {
  text: string;
  limit: number;
  className: string;
  localize: Localize;
}) {
  if (text.length <= limit) {
    return <span className={className}>{text}</span>;
  }
  return <LongText text={text} limit={limit} className={className} localize={localize} />;
}

const isFlagged = (mailbox: Mailbox): boolean =>
  !mailbox.valid || mailbox.nameHasAt || mailbox.nameOtherDomain || mailbox.nonAscii;

function Flag({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-text-warning flex items-start gap-1 text-xs">
      <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

function Row({
  label,
  children,
  testId,
}: {
  label: string;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="border-border-light grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 border-b py-1.5 last:border-b-0"
      data-testid={testId}
    >
      <dt className="text-text-secondary text-xs leading-5">{label}</dt>
      <dd className="min-w-0 text-sm">{children}</dd>
    </div>
  );
}

function MailboxItem({ mailbox, localize }: { mailbox: Mailbox; localize: Localize }) {
  return (
    <li className="min-w-0" data-testid="mailbox">
      <ClampedText
        text={visible(mailbox.address)}
        limit={COLLAPSED_ADDRESS_CHARS}
        localize={localize}
        className="text-text-primary block text-sm leading-5 font-medium [overflow-wrap:anywhere]"
      />
      {mailbox.name !== undefined && (
        <ClampedText
          text={visible(mailbox.name)}
          limit={COLLAPSED_ADDRESS_CHARS}
          localize={localize}
          className="text-text-secondary block text-xs leading-5 [overflow-wrap:anywhere]"
        />
      )}
      {!mailbox.valid && <Flag>{localize('com_ui_message_address_invalid')}</Flag>}
      {mailbox.nameHasAt && <Flag>{localize('com_ui_message_name_has_at')}</Flag>}
      {mailbox.nameOtherDomain && <Flag>{localize('com_ui_message_name_other_domain')}</Flag>}
      {mailbox.nonAscii && <Flag>{localize('com_ui_message_address_non_ascii')}</Flag>}
    </li>
  );
}

function MailboxRow({
  label,
  mailboxes,
  localize,
  hidden,
  fromServer,
  testId,
}: {
  label: string;
  mailboxes: Mailbox[];
  localize: Localize;
  hidden?: boolean;
  fromServer?: boolean;
  testId: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const fallback =
    fromServer === true
      ? localize('com_ui_message_to_from_server')
      : localize('com_ui_message_no_recipient');
  const clamped = mailboxes.length > COLLAPSED_ADDRESSES;
  const collapsed = clamped && !expanded;
  const shown = collapsed ? mailboxes.slice(0, COLLAPSED_ADDRESSES) : mailboxes;
  /** An address the person cannot see must not hide its warning with it. */
  const hiddenFlagged = useMemo(
    () => (collapsed ? mailboxes.slice(COLLAPSED_ADDRESSES).filter(isFlagged).length : 0),
    [collapsed, mailboxes],
  );
  return (
    <Row label={label} testId={testId}>
      {mailboxes.length > 0 ? (
        <>
          <ul
            id={listId}
            className={`space-y-1.5 ${clamped && expanded ? OPENED_BOX : ''}`}
            tabIndex={clamped && expanded ? 0 : undefined}
            aria-label={clamped && expanded ? label : undefined}
          >
            {shown.map((mailbox, index) => (
              <MailboxItem
                key={`${mailbox.address}-${index}`}
                mailbox={mailbox}
                localize={localize}
              />
            ))}
          </ul>
          {clamped && (
            <div className="mt-1 flex flex-wrap items-center gap-x-2">
              <span className="text-text-secondary text-xs" data-testid={`${testId}-shown`}>
                {localize('com_ui_message_items_shown', {
                  0: shown.length,
                  1: mailboxes.length,
                })}
              </span>
              <ShowToggle
                expanded={expanded}
                controls={listId}
                label={localize('com_ui_message_show_all_items', { 0: mailboxes.length })}
                onToggle={() => setExpanded((current) => !current)}
                localize={localize}
              />
            </div>
          )}
          {hiddenFlagged > 0 && (
            <Flag>{localize('com_ui_message_hidden_flagged', { 0: hiddenFlagged })}</Flag>
          )}
        </>
      ) : (
        <Flag>{fallback}</Flag>
      )}
      {hidden === true && (
        <span className="text-text-warning mt-1 flex items-start gap-1 text-xs">
          <EyeOff className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span>{localize('com_ui_message_bcc_hidden')}</span>
        </span>
      )}
    </Row>
  );
}

function attachmentSource(
  row: AttachmentRow,
  localize: Localize,
  fileNames: Map<string, string>,
): string | undefined {
  if (row.source === 'path')
    return localize('com_ui_message_attachment_path', { 0: row.detail ?? '' });
  if (row.source === 'url')
    return localize('com_ui_message_attachment_url', { 0: row.detail ?? '' });
  if (row.source === 'content') {
    return localize('com_ui_message_attachment_content', { 0: row.kb ?? 0 });
  }
  if (row.source === 'conversation') {
    const known = fileNames.get(row.detail ?? '');
    if (known === undefined) {
      return localize('com_ui_message_attachment_conversation_unknown', { 0: row.detail ?? '' });
    }
    return row.label && row.label !== visible(known)
      ? localize('com_ui_message_attachment_conversation_renamed', { 0: row.label })
      : localize('com_ui_message_attachment_conversation');
  }
  return undefined;
}

/**
 * The names of the files this conversation holds, by id: what the person attached and what a tool
 * brought in. An attachment written as `{ "file_id": ... }` is shown under the name the head will
 * send it with, not only the name the model wrote.
 */
function useConversationFileNames(rows: AttachmentRow[]): Map<string, string> {
  const chat = useContext(ChatContext);
  const names = new Map<string, string>();
  if (!rows.some((row) => row.source === 'conversation')) {
    return names;
  }
  for (const message of chat?.getMessages?.() ?? []) {
    for (const file of [...(message.files ?? []), ...(message.attachments ?? [])]) {
      const record = file as { file_id?: unknown; filename?: unknown };
      if (typeof record.file_id === 'string' && typeof record.filename === 'string') {
        names.set(record.file_id, record.filename);
      }
    }
  }
  return names;
}

/** The size of a file as a person reads it: 293 KB, 1.4 MB. */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The files of the person's workspace a call hands to the tool: each by its name and size, which the head read from the workspace, and
 * never its bytes. The arguments below it carry only the path the model wrote.
 */
function WorkspaceFileLine({
  file,
  localize,
}: {
  file: NonNullable<Agents.ToolApprovalRequest['files']>[number];
  localize: Localize;
}) {
  if (file.unverified === true) {
    return (
      <span className="text-text-warning">
        {localize('com_ui_workspace_file_unverified', { 0: visible(file.path) })}
      </span>
    );
  }
  if (file.error != null || file.sizeBytes == null) {
    return (
      <span className="text-text-warning">
        {localize('com_ui_workspace_file_unreadable', { 0: visible(file.path) })}
      </span>
    );
  }
  return (
    <>
      {localize('com_ui_workspace_file', {
        0: visible(file.name ?? file.path),
        1: formatFileSize(file.sizeBytes),
        2: (file.sha256 ?? '').slice(0, 12),
      })}
    </>
  );
}

function WorkspaceFileRows({
  files,
  localize,
}: {
  files: NonNullable<Agents.ToolApprovalRequest['files']>;
  localize: Localize;
}) {
  return (
    <dl className="mb-2">
      <Row label={localize('com_ui_workspace_file_label')} testId="workspace-files">
        <ul className="space-y-1">
          {files.map((file) => (
            <li key={`${file.argument}:${file.path}`} className="min-w-0 break-words">
              <WorkspaceFileLine file={file} localize={localize} />
            </li>
          ))}
        </ul>
      </Row>
    </dl>
  );
}

function AttachmentRows({ rows, localize }: { rows: AttachmentRow[]; localize: Localize }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const fileNames = useConversationFileNames(rows);
  const clamped = rows.length > COLLAPSED_ATTACHMENTS;
  const shown = clamped && !expanded ? rows.slice(0, COLLAPSED_ATTACHMENTS) : rows;
  return (
    <Row label={localize('com_ui_message_attachments')} testId="message-attachments">
      <ul
        id={listId}
        className={`space-y-1.5 ${clamped && expanded ? OPENED_BOX : ''}`}
        tabIndex={clamped && expanded ? 0 : undefined}
        aria-label={clamped && expanded ? localize('com_ui_message_attachments') : undefined}
      >
        {shown.map((row, index) => {
          const source = attachmentSource(row, localize, fileNames);
          /** A conversation file the card cannot name is flagged like a path or a URL. */
          const external =
            row.source === 'path' ||
            row.source === 'url' ||
            (row.source === 'conversation' && !fileNames.has(row.detail ?? ''));
          /** A file of the conversation is named by what the head will send, never only by the
           *  name the model wrote: a call cannot dress one file up as another. */
          const label =
            row.source === 'conversation'
              ? visible(fileNames.get(row.detail ?? '') ?? row.label)
              : row.label;
          return (
            <li key={`${row.label}-${index}`} className="min-w-0" data-testid="attachment">
              <ClampedText
                text={label || localize('com_ui_message_attachment_unnamed')}
                limit={COLLAPSED_ADDRESS_CHARS}
                localize={localize}
                className="text-text-primary block text-sm leading-5 font-medium [overflow-wrap:anywhere]"
              />
              {source !== undefined &&
                (external ? (
                  <Flag>
                    <ClampedText
                      text={source}
                      limit={COLLAPSED_VALUE_CHARS}
                      localize={localize}
                      className=""
                    />
                  </Flag>
                ) : (
                  <span className="text-text-secondary block text-xs">{source}</span>
                ))}
              {row.source === 'none' && row.extra === undefined && row.mimeType === undefined && (
                <span className="text-text-secondary block text-xs">
                  {localize('com_ui_message_attachment_empty')}
                </span>
              )}
              {(row.mimeType !== undefined || row.contentId !== undefined) && (
                <ClampedText
                  text={[row.mimeType, row.contentId].filter(Boolean).join(' · ')}
                  limit={COLLAPSED_ADDRESS_CHARS}
                  localize={localize}
                  className="text-text-secondary block text-xs [overflow-wrap:anywhere]"
                />
              )}
              {row.extra !== undefined && (
                <ClampedText
                  text={row.extra}
                  limit={COLLAPSED_VALUE_CHARS}
                  localize={localize}
                  className="text-text-secondary block font-mono text-xs [overflow-wrap:anywhere]"
                />
              )}
              {row.ignoredKeys !== undefined && row.ignoredKeys.length > 0 && (
                <span className="text-text-secondary block text-xs [overflow-wrap:anywhere]">
                  {localize('com_ui_message_attachment_ignored', {
                    0: row.ignoredKeys.join(', '),
                  })}
                </span>
              )}
              {row.skipped === true && <Flag>{localize('com_ui_message_attachment_skipped')}</Flag>}
            </li>
          );
        })}
      </ul>
      {clamped && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2">
          <span className="text-text-secondary text-xs" data-testid="attachments-shown">
            {localize('com_ui_message_items_shown', { 0: shown.length, 1: rows.length })}
          </span>
          <ShowToggle
            expanded={expanded}
            controls={listId}
            label={localize('com_ui_message_show_all_items', { 0: rows.length })}
            onToggle={() => setExpanded((current) => !current)}
            localize={localize}
          />
        </div>
      )}
    </Row>
  );
}

function Notices({ notices, localize }: { notices: Notice[]; localize: Localize }) {
  if (notices.length === 0) return null;
  return (
    <div className="border-border-light border-t px-3 py-2" data-testid="server-adds">
      <p className="text-text-warning text-xs font-medium">
        {localize('com_ui_message_server_adds')}
      </p>
      <ul className="mt-1 space-y-1">
        {notices.map((notice) => (
          <li key={notice.key}>
            <Flag>{localize(notice.key, notice.values)}</Flag>
          </li>
        ))}
      </ul>
    </div>
  );
}

const FIELD_CLASS =
  'border-border-light bg-surface-primary text-text-primary focus-visible:ring-ring-primary w-full rounded-md border p-2 text-sm focus-visible:ring-2 focus-visible:outline-none';

/** The control that turns a drawn field into its input and back. */
function EditToggle({
  editing,
  field,
  onToggle,
  localize,
}: {
  editing: boolean;
  field: string;
  onToggle: () => void;
  localize: Localize;
}) {
  const action = localize(editing ? 'com_ui_message_edit_done' : 'com_ui_message_edit');
  return (
    <button
      type="button"
      className={BUTTON_CLASS}
      aria-label={`${action}: ${field}`}
      onClick={onToggle}
    >
      {action}
    </button>
  );
}

function BodyWell({
  body,
  html,
  localize,
  onChange,
}: {
  body: string;
  html: boolean;
  localize: Localize;
  /** Given where the text can be changed before it is sent. */
  onChange?: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const { text, cut } = useMemo(() => cutBody(body), [body]);
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const wellRef = useRef<HTMLDivElement>(null);
  const wellId = useId();
  const imageLabel = localize('com_ui_message_html_image');
  const rendition = useMemo(
    () => (html ? htmlToText(text, imageLabel) : text),
    [html, text, imageLabel],
  );
  const asSource = html && (showSource || rendition === null);
  const shown = visibleText(asSource ? text : (rendition ?? ''));

  useLayoutEffect(() => {
    const element = wellRef.current;
    if (element == null) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown, expanded]);

  let content: React.ReactNode;
  if (editing && onChange != null) {
    content = (
      <textarea
        rows={8}
        className={FIELD_CLASS}
        aria-label={localize('com_ui_message_body')}
        value={body}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  } else if (shown.trim() === '') {
    content = (
      <p className="text-text-secondary text-sm italic">{localize('com_ui_message_no_text')}</p>
    );
  } else {
    content = (
      <div
        id={wellId}
        ref={wellRef}
        data-testid="message-body-text"
        className={`text-text-primary text-sm leading-6 [overflow-wrap:anywhere] whitespace-pre-wrap ${
          asSource ? 'font-mono text-xs leading-5' : ''
        } ${expanded ? '' : 'max-h-36 overflow-hidden'}`}
      >
        {shown}
      </div>
    );
  }

  return (
    <div className="border-border-light border-t px-3 py-2" data-testid="message-body">
      <div className="flex items-center justify-between gap-2">
        <p className="text-text-secondary text-xs">{localize('com_ui_message_body')}</p>
        {onChange != null && (
          <span className="ms-auto">
            <EditToggle
              editing={editing}
              field={localize('com_ui_message_body')}
              onToggle={() => setEditing((current) => !current)}
              localize={localize}
            />
          </span>
        )}
        {html && rendition !== null && (
          <button
            type="button"
            className={BUTTON_CLASS}
            aria-pressed={showSource}
            onClick={() => setShowSource((current) => !current)}
          >
            {localize('com_ui_message_html_source')}
          </button>
        )}
      </div>
      {content}
      {!editing && (overflows || expanded) && (
        <button
          type="button"
          className={BUTTON_CLASS}
          aria-expanded={expanded}
          aria-controls={wellId}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? (
            <ChevronUp className="size-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="size-3.5" aria-hidden="true" />
          )}
          {expanded ? localize('com_ui_message_show_less') : localize('com_ui_message_show_all')}
        </button>
      )}
      {cut && (
        <p className="text-text-secondary text-xs">
          {localize('com_ui_message_body_cut', { 0: MAX_BODY_CHARS })}
        </p>
      )}
    </div>
  );
}

function OtherParams({
  params,
  title,
  testId,
  localize,
  bounded = false,
}: {
  params: OtherParam[];
  title: TranslationKeys;
  testId: string;
  localize: Localize;
  /** The keys come from a fixed list (the ones a forward drops), so the list cannot grow. */
  bounded?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  if (params.length === 0) return null;
  const clamped = !bounded && params.length > COLLAPSED_OTHERS;
  const shown = clamped && !expanded ? params.slice(0, COLLAPSED_OTHERS) : params;
  return (
    <div className="border-border-light border-t px-3 py-2" data-testid={testId}>
      <p className="text-text-secondary text-xs font-medium">{localize(title)}</p>
      <dl
        id={listId}
        className={`mt-1 space-y-1 ${clamped && expanded ? OPENED_BOX : ''}`}
        tabIndex={clamped && expanded ? 0 : undefined}
        aria-label={clamped && expanded ? localize(title) : undefined}
      >
        {shown.map((param, index) => (
          <div key={`${param.key}-${index}`} className="min-w-0">
            <dt className="text-text-secondary font-mono text-xs [overflow-wrap:anywhere]">
              <ClampedText
                text={param.key}
                limit={COLLAPSED_ADDRESS_CHARS}
                localize={localize}
                className=""
              />
            </dt>
            <dd className="text-text-primary text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
              <ClampedText
                text={param.value}
                limit={COLLAPSED_VALUE_CHARS}
                localize={localize}
                className=""
              />
            </dd>
          </div>
        ))}
      </dl>
      {clamped && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2">
          <span className="text-text-secondary text-xs" data-testid={`${testId}-shown`}>
            {localize('com_ui_message_items_shown', { 0: shown.length, 1: params.length })}
          </span>
          <ShowToggle
            expanded={expanded}
            controls={listId}
            label={localize('com_ui_message_show_all_items', { 0: params.length })}
            onToggle={() => setExpanded((current) => !current)}
            localize={localize}
          />
        </div>
      )}
    </div>
  );
}

function RawArguments({
  raw,
  truncated,
  localize,
}: {
  raw: string;
  truncated: boolean;
  localize: Localize;
}) {
  const [open, setOpen] = useState(false);
  const rawId = useId();
  return (
    <div className="border-border-light border-t px-3 py-1.5">
      <button
        type="button"
        className={BUTTON_CLASS}
        aria-expanded={open}
        aria-controls={rawId}
        onClick={() => setOpen((current) => !current)}
      >
        {open ? (
          <ChevronUp className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        )}
        {localize('com_ui_message_raw_arguments')}
      </button>
      {open && (
        <div id={rawId}>
          <pre
            tabIndex={0}
            data-testid="raw-arguments"
            className="border-border-light bg-surface-secondary text-text-primary focus-visible:ring-ring-primary max-h-52 overflow-auto rounded-md border p-2 font-mono text-xs break-words whitespace-pre-wrap focus-visible:ring-2 focus-visible:outline-none"
          >
            {raw}
          </pre>
          {truncated && (
            <p className="text-text-secondary mt-1 text-xs">
              {localize('com_ui_preview_truncated')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** A string argument longer than this is drawn in full in a block of its own, not inside the JSON. */
const LONG_ARGUMENT_CHARS = 200;

/** The top-level string arguments too long to read inside the JSON block (a script, a query, a body). */
export function longStringArguments(args: Record<string, unknown> | undefined): string[] {
  if (args == null) return [];
  return Object.keys(args).filter(
    (key) => typeof args[key] === 'string' && (args[key] as string).length > LONG_ARGUMENT_CHARS,
  );
}

/**
 * Each long string argument whole, in a monospace block that scrolls inside a box of its own height,
 * with its real line breaks. It only draws: the arguments that run are the ones of the interrupt.
 */
function LongArguments({
  args,
  keys,
  localize,
}: {
  args: Record<string, unknown>;
  keys: string[];
  localize: Localize;
}) {
  return (
    <div className="mt-2 space-y-2" data-testid="long-arguments">
      {keys.map((key) => {
        const { text, cut } = cutBody(args[key] as string);
        return (
          <div key={key}>
            <p className="text-text-secondary mb-1 font-mono text-xs [overflow-wrap:anywhere]">
              {visible(key)}
            </p>
            <pre
              tabIndex={0}
              data-testid={`long-argument-${key}`}
              className="border-border-light bg-surface-tertiary text-text-primary focus-visible:ring-ring-primary max-h-72 overflow-auto rounded-lg border p-3 font-mono text-xs break-words whitespace-pre-wrap focus-visible:ring-2 focus-visible:outline-none"
            >
              {visibleText(text)}
            </pre>
            {cut && (
              <p className="text-text-secondary mt-1 text-xs">
                {localize('com_ui_message_body_cut', { 0: MAX_BODY_CHARS })}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function recipientCountLabel(count: number, localize: Localize): string {
  if (count === 0) return localize('com_ui_message_recipients_none');
  return localize('com_ui_message_recipient', { count });
}

function SubjectRow({
  model,
  localize,
  onChange,
}: {
  model: EmailModel;
  localize: Localize;
  onChange?: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const label = localize('com_ui_message_subject');
  let drawn: React.ReactNode;
  if (editing && onChange != null) {
    drawn = (
      <input
        className={FIELD_CLASS}
        aria-label={label}
        value={model.rawSubject}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  } else if (model.subject.trim() === '') {
    drawn = (
      <span className="text-text-secondary text-sm italic">
        {localize('com_ui_message_no_subject')}
      </span>
    );
  } else {
    drawn = (
      <ClampedText
        text={model.subject}
        limit={COLLAPSED_SUBJECT_CHARS}
        localize={localize}
        className="text-text-primary block leading-5 font-medium [overflow-wrap:anywhere]"
      />
    );
  }
  return (
    <Row label={label} testId="message-subject">
      {drawn}
      {onChange != null && (
        <EditToggle
          editing={editing}
          field={label}
          onToggle={() => setEditing((current) => !current)}
          localize={localize}
        />
      )}
    </Row>
  );
}

function EmailLedger({
  model,
  localize,
  onEdit,
}: {
  model: EmailModel;
  localize: Localize;
  onEdit?: (key: string, value: string) => void;
}) {
  const count = model.recipientCount;
  return (
    <>
      <dl className="px-3" data-testid="message-ledger">
        <Row label={localize('com_ui_message_from')} testId="message-from">
          {model.from !== undefined ? (
            <ul>
              <MailboxItem mailbox={model.from} localize={localize} />
              {model.account !== undefined && (
                <li className="text-text-secondary text-xs [overflow-wrap:anywhere]">
                  {localize('com_ui_message_via_account', { 0: visible(model.account) })}
                </li>
              )}
            </ul>
          ) : (
            <span className="text-text-secondary text-xs leading-5">
              {localize('com_ui_message_not_in_arguments')}
            </span>
          )}
        </Row>
        <MailboxRow
          label={localize('com_ui_message_to')}
          mailboxes={model.to}
          localize={localize}
          fromServer={model.toFromServer}
          testId="message-to"
        />
        {model.cc.length > 0 && (
          <MailboxRow
            label={localize('com_ui_message_cc')}
            mailboxes={model.cc}
            localize={localize}
            testId="message-cc"
          />
        )}
        {model.bcc.length > 0 && (
          <MailboxRow
            label={localize('com_ui_message_bcc')}
            mailboxes={model.bcc}
            localize={localize}
            hidden
            testId="message-bcc"
          />
        )}
        <SubjectRow
          model={model}
          localize={localize}
          onChange={onEdit && ((value) => onEdit(model.subjectKey, value))}
        />
        {model.attachments.length > 0 && (
          <AttachmentRows rows={model.attachments} localize={localize} />
        )}
      </dl>
      <p
        className={`px-3 py-1.5 text-xs ${
          count === 0 && !model.toFromServer ? 'text-text-warning' : 'text-text-secondary'
        }`}
        data-testid="recipient-count"
      >
        {recipientCountLabel(count, localize)}
      </p>
    </>
  );
}

function chatTypeLabel(model: ChatModel, localize: Localize): string {
  if (model.kind === 'telegram') return localize('com_ui_message_telegram_chat');
  if (model.kind === 'slack') return localize('com_ui_message_slack_channel');
  if (model.chatType === 'group') return localize('com_ui_message_wa_group');
  if (model.chatType === 'contact') {
    return model.number === undefined
      ? localize('com_ui_message_wa_contact')
      : localize('com_ui_message_wa_contact_number', { 0: model.number });
  }
  return localize('com_ui_message_wa_unknown');
}

function ChatLedger({ model, localize }: { model: ChatModel; localize: Localize }) {
  return (
    <dl className="px-3" data-testid="message-ledger">
      <Row label={localize('com_ui_message_to')} testId="message-to">
        <ClampedText
          text={model.chatId}
          limit={COLLAPSED_ADDRESS_CHARS}
          localize={localize}
          className="text-text-primary block leading-5 font-medium [overflow-wrap:anywhere]"
        />
        <span className="text-text-secondary block text-xs">{chatTypeLabel(model, localize)}</span>
        {model.kind === 'whatsapp' && (
          <span className="text-text-secondary block text-xs">
            {localize('com_ui_message_wa_no_name')}
          </span>
        )}
      </Row>
      {model.quotedMessageId !== undefined && (
        <Row label={localize('com_ui_message_replying_to')} testId="message-quoted">
          <ClampedText
            text={model.quotedMessageId}
            limit={COLLAPSED_ADDRESS_CHARS}
            localize={localize}
            className="text-text-primary block font-mono text-xs leading-5 [overflow-wrap:anywhere]"
          />
        </Row>
      )}
      {model.attachments.length > 0 && (
        <AttachmentRows rows={model.attachments} localize={localize} />
      )}
    </dl>
  );
}

export const MessagePreview = memo(function MessagePreview({
  model,
  raw,
  rawTruncated,
  onEdit,
}: {
  model: MessageModel;
  raw: string;
  rawTruncated: boolean;
  /** Changes one text argument of the call that will run; absent where nothing can be edited. */
  onEdit?: (key: string, value: string) => void;
}) {
  const localize = useLocalize();
  return (
    <div
      className="border-border-light bg-surface-primary text-text-primary rounded-lg border"
      aria-live="off"
      data-testid="message-preview"
      data-message-kind={model.kind}
    >
      {model.kind === 'email' ? (
        <EmailLedger model={model} localize={localize} onEdit={onEdit} />
      ) : (
        <ChatLedger model={model} localize={localize} />
      )}
      <Notices notices={model.notices} localize={localize} />
      <BodyWell
        body={model.body}
        html={model.kind === 'email' && model.bodyFormat === 'html'}
        localize={localize}
        onChange={
          onEdit && model.bodyKey !== undefined
            ? (value) => onEdit(model.bodyKey as string, value)
            : undefined
        }
      />
      <OtherParams
        params={model.others}
        title="com_ui_message_other_params"
        testId="other-params"
        localize={localize}
      />
      {model.kind === 'email' && (
        <OtherParams
          params={model.ignoredWhenForwarding}
          title="com_ui_message_ignored_when_forwarding"
          testId="ignored-params"
          localize={localize}
          bounded
        />
      )}
      <RawArguments raw={raw} truncated={rawTruncated} localize={localize} />
    </div>
  );
});

const isMessageKind = (kind: ApprovalPreview['kind']): kind is MessageToolKind =>
  kind === 'email' || kind === 'whatsapp' || kind === 'message';

/** Whether a call is a message the draft can show whole: what cannot be read keeps the card's own band. */
export function readsAsMessage(
  request: Agents.ToolApprovalRequest,
  preview: ApprovalPreview,
): boolean {
  return (
    isMessageKind(preview.kind) &&
    parseMessagePreview(preview.kind, parseArguments(request.arguments), request.name) !== null
  );
}

/**
 * What one approval card shows of its proposed arguments. It follows the edit text while Edit is
 * the active decision, so the block is always the object Continue would run; invalid edit JSON
 * hides it and the "invalid JSON" line under the controls stays.
 */
export const ArgumentsPreview = memo(function ArgumentsPreview({
  request,
  preview,
  actionId,
  editable = false,
}: {
  request: Agents.ToolApprovalRequest;
  preview: ApprovalPreview;
  actionId: string;
  /** The policy lets this call be sent with edited arguments. */
  editable?: boolean;
}) {
  const localize = useLocalize();
  const { getDecisionDraft, setDecisionDraft, getStatus } = useApprovalContext();
  const draft = getDecisionDraft(actionId, request.tool_call_id);
  const active = draft?.active ?? null;
  const editText = draft?.editText ?? '';
  const effective = useMemo(
    () => resolveEffectiveArguments(request.arguments, { active, editText }),
    [request.arguments, active, editText],
  );
  const shown: ApprovalPreview = useMemo(
    () =>
      effective.edited && !effective.invalid
        ? buildApprovalPreview({ ...request, arguments: effective.arguments })
        : preview,
    [effective, request, preview],
  );
  const model = useMemo(
    () =>
      !effective.invalid && isMessageKind(shown.kind)
        ? parseMessagePreview(shown.kind, parseArguments(effective.arguments), request.name)
        : null,
    [effective, shown, request.name],
  );
  const longArgs = useMemo(() => {
    if (effective.invalid || model !== null || isMessageKind(shown.kind)) {
      return null;
    }
    const args = parseArguments(effective.arguments);
    const keys = longStringArguments(args);
    return args != null && keys.length > 0 ? { args, keys } : null;
  }, [effective, model, shown.kind]);
  /** The JSON block of a call with long texts names them as drawn below instead of repeating them. */
  const jsonBody = useMemo(() => {
    if (longArgs == null) return shown;
    const placeholder = localize('com_ui_argument_shown_below');
    const stripped = { ...longArgs.args };
    for (const key of longArgs.keys) stripped[key] = placeholder;
    return buildApprovalPreview({ ...request, arguments: stripped });
  }, [longArgs, shown, request, localize]);
  const status = getStatus(actionId);
  const locked = status === 'submitting' || status === 'submitted' || status === 'expired';
  /** An edit in the preview is the card's own Edit decision, over the arguments as they stand now. */
  const onEdit = (key: string, value: string) => {
    const args = parseArguments(effective.arguments);
    if (args === undefined) return;
    setDecisionDraft(actionId, request.tool_call_id, {
      responseText: '',
      reason: '',
      ...draft,
      active: 'edit',
      editText: JSON.stringify({ ...args, [key]: value }, null, 2),
    });
  };
  if (effective.invalid) {
    return (
      <p className="text-text-secondary text-xs" data-testid="preview-hidden">
        {localize('com_ui_preview_hidden_invalid_edit')}
      </p>
    );
  }
  return (
    <>
      {effective.edited && (
        <p className="text-text-secondary mb-1 text-xs" data-testid="preview-edited">
          {localize('com_ui_preview_edited')}
        </p>
      )}
      {request.files != null && request.files.length > 0 && (
        <WorkspaceFileRows files={request.files} localize={localize} />
      )}
      {model !== null ? (
        <MessagePreview
          model={model}
          raw={shown.body}
          rawTruncated={shown.truncated}
          onEdit={editable && !locked ? onEdit : undefined}
        />
      ) : (
        <>
          {(shown.kind === 'email' || shown.kind === 'whatsapp') && (
            <p className="text-text-secondary mb-1 text-xs" data-testid="preview-unreadable">
              {localize('com_ui_message_unreadable')}
            </p>
          )}
          <pre className="border-border-light bg-surface-tertiary text-text-primary max-h-52 overflow-auto rounded-lg border p-3 font-mono text-xs break-words whitespace-pre-wrap">
            {jsonBody.body || localize('com_ui_no_arguments')}
          </pre>
          {jsonBody.truncated && (
            <p className="text-text-secondary mt-1 text-xs">
              {localize('com_ui_preview_truncated')}
            </p>
          )}
          {longArgs != null && (
            <LongArguments args={longArgs.args} keys={longArgs.keys} localize={localize} />
          )}
        </>
      )}
    </>
  );
});
