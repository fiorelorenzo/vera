/**
 * TENANT-ONLY. What a message card draws, read from a call and the description the head put on it (`ApprovalMessage`: which
 * argument is the recipient, the text, the subject, the files). Nothing here knows a channel: a server nobody has heard of draws
 * the same card from the same description.
 */
import { Constants, ContentTypes, editedFields, messageState } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import type {
  Agents,
  ApprovalMessage,
  MessageIdKind,
  TMessageContentParts,
} from 'librechat-data-provider';
import { holdsInvisible, mailboxNamed, parseRecipients, visible } from './addresses';
import type { Mailbox } from './addresses';

export interface SendCall {
  id: string;
  /** The mounted name, `<tool>_mcp_<server>`: the server gives the card its logo. */
  name: string;
  args: Record<string, unknown>;
  message: ApprovalMessage;
  output?: string;
  closedAt?: number;
  files?: Agents.ToolApprovalFile[];
}

/** What the person changed on a card before it left, kept by call id: a message held back returns with its first arguments. */
export interface Draft {
  edits: Record<string, string>;
  removed?: boolean;
}

export type SendStatus =
  | 'waiting'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'not_sent'
  | 'dropped'
  | 'unknown';

export interface SendItem extends SendCall {
  status: SendStatus;
  /** Whether the card may still be answered for it. */
  answerable: boolean;
  draft?: Draft;
  /** This device answered for it: only then are its changes what ran. */
  mine?: boolean;
  /** The head said the question was already closed: whether it left is for the chat to say. */
  closed?: boolean;
  /** The decisions the policy takes for it, while a pause holds it. */
  allowed?: readonly Agents.ToolApprovalDecisionType[];
}

/**
 * What became of one message. The pause is the truth while it holds the call and that pause was not answered for it; then the
 * call's own result; a call with neither is on its way while the run lives.
 */
export function statusOf({
  output,
  pendingActionId,
  posted,
  asked,
  live,
}: {
  output?: string;
  /** The id of the pause that holds this call now. */
  pendingActionId?: string;
  /** The id of the last pause answered for this call. */
  posted?: string;
  /** A pause held it at some point in this session. */
  asked: boolean;
  live: boolean;
}): SendStatus {
  if (pendingActionId != null && posted !== pendingActionId) {
    return 'waiting';
  }
  if (output != null && output !== '') {
    const state = messageState(output);
    /* A call a pause held may still carry what became of the last try while the run goes on. */
    const older = live && (posted != null || asked) && state !== 'sent' && state !== 'dropped';
    if (!older) {
      return state;
    }
  }
  if (posted != null) {
    return live ? 'sending' : 'unknown';
  }
  /* No result proves nothing: the head says "not sent" itself where it knows nothing left (a question expired or stopped). */
  if (!live) {
    return 'unknown';
  }
  return asked ? 'waiting' : 'sending';
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function parseArgs(args: unknown): Record<string, unknown> {
  if (typeof args !== 'string') {
    return asRecord(args);
  }
  try {
    return asRecord(JSON.parse(args));
  } catch {
    return {};
  }
}

interface ToolCallShape {
  id?: string;
  name?: string;
  args?: unknown;
  output?: string;
  message?: ApprovalMessage;
  runStepClosedAt?: number;
  subagent_content?: Array<TMessageContentParts | undefined>;
}

const toolCallOf = (part: TMessageContentParts | undefined): ToolCallShape | undefined =>
  part?.type === ContentTypes.TOOL_CALL
    ? (part[ContentTypes.TOOL_CALL] as ToolCallShape | undefined)
    : undefined;

/** The messages a part holds: the call itself, and every one a subagent's run made under it. */
export function sendCallsIn(part: TMessageContentParts | undefined): SendCall[] {
  const call = toolCallOf(part);
  if (call == null) {
    return [];
  }
  const own: SendCall[] =
    call.message != null && call.id != null
      ? [
          {
            id: call.id,
            name: call.name ?? '',
            args: parseArgs(call.args),
            message: call.message,
            output: call.output,
            closedAt: call.runStepClosedAt,
          },
        ]
      : [];
  return call.subagent_content == null
    ? own
    : own.concat(call.subagent_content.flatMap(sendCallsIn));
}

/** Whether a part is a message of its own, drawn by the card in place of a step. */
export const isSendPart = (part: TMessageContentParts | undefined): boolean =>
  toolCallOf(part)?.message != null;

export const serverOf = (name: string): string => name.split(Constants.mcp_delimiter)[1] ?? '';

/** The argument the card shows as the text, when the call has one. */
const textArg = (message: ApprovalMessage): string | undefined => message.fields.text;

export const canEdit = (item: SendItem, arg: string | undefined): boolean =>
  item.answerable &&
  arg != null &&
  item.message.editable.includes(arg) &&
  (item.allowed == null || item.allowed.includes('edit'));

/** The arguments as the card shows them: the person's changes, and after it left the ones the head ran. */
export function shownArgs(item: SendItem): Record<string, unknown> {
  const ran = item.output != null ? editedFields(item.output) : undefined;
  /* What another device sent is not what was written here. */
  const edits = item.status === 'waiting' || item.mine === true ? item.draft?.edits : undefined;
  return { ...item.args, ...edits, ...ran };
}

const asText = (value: unknown): string => {
  if (typeof value === 'number') {
    return String(value);
  }
  return typeof value === 'string' ? value : '';
};

export const textOf = (item: SendItem): string => {
  const arg = textArg(item.message);
  return arg == null ? '' : asText(shownArgs(item)[arg]);
};

export const subjectOf = (item: SendItem): string | undefined => {
  const arg = item.message.fields.subject;
  return arg == null ? undefined : asText(shownArgs(item)[arg]);
};

export const isHtml = (item: SendItem): boolean => {
  const arg = item.message.fields.format;
  return arg != null && /^html?$/i.test(asText(item.args[arg]).trim());
};

export interface Person {
  /** Who, as the person knows them. */
  name?: string;
  /** Where it really goes. */
  address: string;
  mailbox?: Mailbox;
  /** The person's own account: said as "You". */
  self?: boolean;
  /** The person has no name for this number. */
  stranger?: boolean;
  /** What its owner calls themselves: under the number, never a title. */
  alias?: string;
  /** The value of the call, where `address` is not it. */
  raw?: string;
  /** An id nobody reads: `personWords` says words in its place. */
  id?: { kind: MessageIdKind; members?: number; label: string };
}

/** WhatsApp's two ids that carry no number, for a part saved before the head said what its ids are. */
const UNSAID_ID = /@(lid|g\.us)$/;

function addressOf(raw: string, message: ApprovalMessage): Pick<Person, 'address' | 'id'> {
  const known = message.addresses?.[raw];
  const phone = PHONE_ID.exec(raw.trim())?.[1] ?? /^\+(\d{5,15})$/.exec(known ?? '')?.[1];
  if (phone != null) {
    return { address: spacedPhone(phone) };
  }
  if (known != null) {
    return { address: visible(known) };
  }
  const suffix = UNSAID_ID.exec(raw)?.[1];
  const unsaid = suffix == null ? undefined : ({ lid: 'hidden', 'g.us': 'group' } as const)[suffix];
  const id = message.ids?.[raw] ?? (unsaid && { kind: unsaid });
  return id == null
    ? { address: visible(raw) }
    : { address: '', id: { ...id, label: message.label } };
}

/** The words a person reads where the channel has only an id. */
export function personWords(person: Person, localize: LocalizeFunction): Person {
  const name = person.self ? localize('com_ui_you') : person.name;
  if (person.id == null) {
    return { ...person, name };
  }
  const { kind, members, label } = person.id;
  if (kind === 'hidden') {
    return { ...person, name, address: localize('com_ui_send_card_hidden_number', { 0: label }) };
  }
  if (kind === 'group') {
    const counted = members != null && members > 1;
    return {
      ...person,
      name,
      address: counted
        ? localize('com_ui_send_card_group_of', { 0: members })
        : localize('com_ui_send_card_group'),
    };
  }
  return {
    ...person,
    name: name ?? localize('com_ui_send_card_contact', { 0: label }),
    address: label,
  };
}

/** A direct chat's id is its phone number with a suffix nobody reads. */
const PHONE_ID = /^(\d{5,15})@(c\.us|s\.whatsapp\.net)$/;

/** Country codes of one and two digits; any other has three. */
const SHORT_CODE = /^(1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58])(\d+)$/;

/** `393330000000` as a person reads it: `+39 333 000 0000`. */
function spacedPhone(digits: string): string {
  const short = SHORT_CODE.exec(digits);
  const code = short?.[1] ?? digits.slice(0, 3);
  let rest = short?.[2] ?? digits.slice(3);
  const groups: string[] = [];
  while (rest.length > 4) {
    groups.push(rest.slice(0, 3));
    rest = rest.slice(3);
  }
  return [`+${code}`, ...groups, rest].join(' ');
}

function personOf(raw: string, message: ApprovalMessage): Person {
  const known = message.names?.[raw];
  return {
    name: known == null ? undefined : visible(known),
    ...addressOf(raw, message),
    raw,
    ...(message.self?.includes(raw) && { self: true }),
    ...(message.strangers?.includes(raw) && { stranger: true }),
    ...(message.aliases?.[raw] != null && { alias: visible(message.aliases[raw]) }),
  };
}

/** The people an argument names. A mail's address list splits and keeps each display name; any other value is one recipient. */
export function peopleOf(value: unknown, message: ApprovalMessage): Person[] {
  if (value == null || value === '') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((each) => peopleOf(each, message));
  }
  const raw = asText(value);
  if (raw === '') {
    return [{ address: visible(JSON.stringify(value)) }];
  }
  if (message.fields.subject == null) {
    return [personOf(raw, message)];
  }
  return parseRecipients(raw).map((mailbox) => {
    const known = message.names?.[mailbox.address] ?? message.names?.[raw];
    const checked =
      mailbox.name == null && known != null ? mailboxNamed(mailbox.address, known) : mailbox;
    return {
      name: checked.name == null ? undefined : visible(checked.name),
      address: visible(checked.address),
      mailbox: checked,
    };
  });
}

export interface Recipients {
  to: Person[];
  cc: Person[];
  bcc: Person[];
  from?: string;
}

export function recipientsOf(item: SendItem): Recipients {
  const { message } = item;
  const args = shownArgs(item);
  const at = (arg: string | undefined) => (arg == null ? [] : peopleOf(args[arg], message));
  return {
    to: message.fields.to.flatMap(at),
    cc: at(message.fields.cc),
    bcc: at(message.fields.bcc),
    from:
      message.account == null
        ? undefined
        : visible(message.account).replace(/\+(\d{5,15})\b/, (_, digits) => spacedPhone(digits)),
  };
}

export interface Detail {
  name: string;
  /** A yes or no is said in the person's words, so it stays a boolean here. */
  value: string | boolean;
}

/** `reply_all` and `replyAll` read as words, for an argument nobody gave words to. */
const words = (arg: string): string => {
  const spaced = arg.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_+/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
};

function detailOf(
  arg: string,
  value: unknown,
  labels: ApprovalMessage['labels'],
  say: (raw: unknown) => string = String,
): Detail[] {
  const name = labels?.[arg] ?? words(arg);
  if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) {
    return [];
  }
  if (typeof value === 'boolean') {
    return [{ name, value }];
  }
  const flat = Array.isArray(value) && value.every((each) => typeof each !== 'object');
  const said = flat ? value.map(say).join(', ') : say(asText(value) || JSON.stringify(value));
  return [{ name, value: visible(said) }];
}

/** A person or a chat named among the details is said as a recipient is, never by its id. */
const sayer =
  (message: ApprovalMessage, localize: LocalizeFunction) =>
  (value: unknown): string => {
    const raw = String(value);
    const person = personWords(personOf(raw, message), localize);
    if (person.id == null && person.name == null && !PHONE_ID.test(raw)) {
      return raw;
    }
    return [person.name, person.address].filter(Boolean).join(' \u00b7 ');
  };

/** Everything else that leaves or changes who gets it, as the call holds it: shown, never changed here. */
export function detailsOf(item: SendItem, localize?: LocalizeFunction): Detail[] {
  const args = shownArgs(item);
  const say = localize == null ? undefined : sayer(item.message, localize);
  return (item.message.fields.details ?? []).flatMap((arg) =>
    detailOf(arg, args[arg], item.message.labels, say),
  );
}

export interface Attachment {
  name: string;
  bytes?: number;
  /** Where the connector takes it from, when that is an address or a path of its own machine. */
  from?: string;
  /** The name the call gives a file of this conversation, when it is not the file's own. */
  as?: string;
  /** It cannot be read or named: the send may not carry what it seems to. */
  missing?: boolean;
  /** What else the entry says: a caption of its own. */
  more?: Detail[];
}

const baseName = (path: string): string => {
  const clean = path.split(/[?#]/)[0] ?? path;
  return clean.split(/[\\/]/).filter(Boolean).pop() ?? path;
};

/** Inline bytes: long, and nothing a person would read as a name. */
const INLINE_BYTES = /^(data:|[A-Za-z0-9+/=\r\n]{200,}$)/;

const asLocation = (value: string, name?: string): Attachment =>
  INLINE_BYTES.test(value)
    ? { name: name ?? '' }
    : { name: name ?? baseName(value), from: /[\\/]/.test(value) ? value : undefined };

/** The entries of one attachment argument: a path, an address, inline bytes, a file of the conversation by id, or a list. */
function entriesOf(
  value: unknown,
  known: ReadonlyMap<string, string>,
  labels: ApprovalMessage['labels'],
): Attachment[] {
  if (value == null || value === '' || value === false) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((each) => entriesOf(each, known, labels));
  }
  if (typeof value === 'string') {
    return [asLocation(value)];
  }
  const record = asRecord(value);
  const more = Object.keys(record)
    .filter((key) => !ENTRY_KEYS.has(key))
    .flatMap((key) => detailOf(key, record[key], labels));
  return entryOf(record, known).map((entry) => (more.length > 0 ? { ...entry, more } : entry));
}

/** The keys of an attachment's entry that name the file or hold its bytes. */
const ENTRY_KEYS = new Set([
  'filename',
  'name',
  'url',
  'path',
  'file_id',
  'content',
  'base64',
  'data',
]);

function entryOf(
  record: Record<string, unknown>,
  known: ReadonlyMap<string, string>,
): Attachment[] {
  const named = asText(record.filename) || asText(record.name) || undefined;
  /* The address wins over a path and inline bytes, as the servers that take both read them. */
  const location = asText(record.url) || asText(record.path);
  if (location !== '') {
    return [asLocation(location, named)];
  }
  const id = asText(record.file_id);
  if (id !== '') {
    const stored = known.get(id);
    return stored == null
      ? [{ name: named ?? id, missing: true }]
      : [{ name: stored, as: named === stored ? undefined : named }];
  }
  return [{ name: named ?? '' }];
}

/**
 * The files a message carries, by name: what the head read of the workspace wins over the path the argument holds, and a file of
 * the conversation is named by what will be sent, never only by the name the model wrote.
 */
export function attachmentsOf(
  item: SendItem,
  unnamed: string,
  known: ReadonlyMap<string, string> = new Map(),
): Attachment[] {
  const files = item.files ?? [];
  const read = new Set(files.map((file) => file.argument));
  const fallback = asText(item.args.filename) || unnamed;
  const written = (item.message.fields.attachments ?? [])
    .filter((arg) => !read.has(arg))
    .flatMap((arg) => entriesOf(item.args[arg], known, item.message.labels));
  return files
    .map(
      (file): Attachment => ({
        name: file.name ?? baseName(file.path),
        bytes: file.sizeBytes,
        missing: file.error != null || file.unverified === true,
      }),
    )
    .concat(written)
    .map((file) => ({
      ...file,
      name: visible(file.name || fallback),
      from: file.from == null ? undefined : visible(file.from),
      as: file.as == null ? undefined : visible(file.as),
    }));
}

/** When a scheduled message leaves; the argument's own words where they are no time this can read. */
export function scheduledAt(item: SendItem): Date | string | undefined {
  const arg = item.message.fields.at;
  const raw = arg == null ? '' : asText(shownArgs(item)[arg]);
  if (raw === '') {
    return undefined;
  }
  const seconds = Number(raw);
  const date = new Date(Number.isFinite(seconds) ? seconds * 1000 : raw);
  return Number.isNaN(date.getTime()) ? visible(raw) : date;
}

/** One recipient or conversation's messages, in the order they leave. */
export interface SendGroup {
  key: string;
  recipients: Recipients;
  items: SendItem[];
}

/** Messages next to each other that go to the same place share one header; the order is never changed. */
export function groupSends(items: SendItem[]): SendGroup[] {
  const groups: SendGroup[] = [];
  for (const item of items) {
    const recipients = recipientsOf(item);
    const key = JSON.stringify([
      serverOf(item.name),
      recipients.to.map((each) => each.raw ?? each.address),
      recipients.cc.map((each) => each.raw ?? each.address),
      recipients.bcc.map((each) => each.raw ?? each.address),
      item.message.fields.from == null ? undefined : item.args[item.message.fields.from],
    ]);
    const last = groups[groups.length - 1];
    if (last?.key === key) {
      last.items.push(item);
    } else {
      groups.push({ key, recipients, items: [item] });
    }
  }
  return groups;
}

export type Warning =
  | { kind: 'mismatch'; value: string }
  | { kind: 'characters'; value: string }
  | { kind: 'hidden' }
  | { kind: 'chosen' }
  /** Nothing names where it goes: the id is shown after all, so a yes is never blind. */
  | { kind: 'unnamed_chat'; value: string }
  | { kind: 'unnamed_person'; value: string };

/** What is unusual about a group, said in a line each: the card is what protects the person. */
export function warningsOf(group: SendGroup): Warning[] {
  const { to, cc, bcc } = group.recipients;
  const warnings: Warning[] = [];
  for (const { id, name, self, raw } of to) {
    if (id != null && name == null && !self && raw != null) {
      const kind = id.kind === 'group' ? 'unnamed_chat' : 'unnamed_person';
      warnings.push({ kind, value: visible(raw) });
    }
  }
  if (to.length === 0) {
    warnings.push({ kind: 'chosen' });
  }
  for (const person of [...to, ...cc, ...bcc]) {
    const box = person.mailbox;
    if (box == null) {
      continue;
    }
    const otherAddress = box.nameHasAt && box.name?.toLowerCase() !== box.address.toLowerCase();
    if (box.nameOtherDomain || otherAddress) {
      warnings.push({ kind: 'mismatch', value: `${person.name} · ${person.address}` });
    } else if (box.nonAscii || !box.valid) {
      warnings.push({ kind: 'characters', value: person.address });
    }
  }
  if (group.items.some((item) => holdsInvisible(`${textOf(item)}${subjectOf(item) ?? ''}`))) {
    warnings.push({ kind: 'hidden' });
  }
  return warnings;
}

/** Whether emptying the text takes the message out: not one that still carries a file or forwards another. */
export const emptiable = (item: SendItem): boolean => {
  const arg = textArg(item.message);
  return (
    arg != null &&
    attachmentsOf(item, '-').length === 0 &&
    detailsOf(item).length === 0 &&
    item.message.fields.reply !== arg
  );
};

/** Whether a waiting message has nothing to send. */
export const isBlank = (item: SendItem): boolean =>
  textArg(item.message) != null && textOf(item).trim() === '' && emptiable(item);

/** The answer for one call: what the card shows of it now. */
export function decisionFor(item: SendItem): Agents.ToolApprovalResolution {
  if (item.draft?.removed === true || isBlank(item)) {
    return { tool_call_id: item.id, decision: 'reject' };
  }
  const edits = item.draft?.edits ?? {};
  const changed = Object.keys(edits).some((arg) => edits[arg] !== item.args[arg]);
  return changed
    ? { tool_call_id: item.id, decision: 'edit', editedArguments: { ...item.args, ...edits } }
    : { tool_call_id: item.id, decision: 'approve' };
}
