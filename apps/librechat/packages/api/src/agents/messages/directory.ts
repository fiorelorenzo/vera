/**
 * TENANT-ONLY. Who is on a message's card: the names a read of the same connector gave in this answer, what its directory says
 * now (`messageDirectory`), and the account it goes from when the person has more than one (docs/develop/head/approvals.md,
 * "Messages leave first"). No model is asked, and a name no channel gave is never written.
 */
import type {
  ApprovalMessage,
  MessageDirectory,
  MessageLookup,
  MessageTool,
} from 'librechat-data-provider';
import { Constants, normalizeServerName } from 'librechat-data-provider';
import { splitToolName } from '../hitl/toolWords';

export interface DirectoryServer {
  messageTools?: Record<string, MessageTool>;
  messageDirectory?: MessageDirectory;
}

export interface Directory {
  /** The servers the person can reach, by the name the configuration gives them. */
  servers: () => Promise<Record<string, DirectoryServer | undefined>>;
  /** The text a tool answers with, as the person; nothing when the call did not answer or may not be made. */
  call: (
    server: string,
    tool: string,
    args: Record<string, string>,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
}

export type MessageNames = Pick<
  ApprovalMessage,
  'names' | 'self' | 'strangers' | 'aliases' | 'account' | 'addresses' | 'ids'
>;

/** A call of an answer as far as reading names out of it goes. */
export interface AnswerCall {
  name?: string;
  output?: unknown;
}

/** A result this long is a file or a page, not a list of chats. */
const MAX_READ = 200_000;
const NAME_KEYS = ['name', 'displayName'];
const MAX_NAME = 80;
/** Words a card says itself, and what a connector writes where there is no name. */
const NOT_NAMES = /^(you|tu|\[empty\])$/i;
/** Only a record that is the recipient's own lends it a name: an event's organizer is not the event. */
const ADDRESS_KEYS = new Set(['id', 'chatid', 'email', 'phone', 'jid']);
const PHONE_CHAT = /^(\d{5,15})@(c\.us|s\.whatsapp\.net)$/;

/** The JSON a result holds, whatever words a connector puts around it. */
function jsonIn(output: string): unknown {
  const start = output.search(/[[{]/);
  const end = Math.max(output.lastIndexOf(']'), output.lastIndexOf('}'));
  if (start < 0 || end < start) {
    return undefined;
  }
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  if (value == null || typeof value !== 'object') {
    return [];
  }
  const inside = Object.values(value).flatMap(recordsOf);
  return Array.isArray(value) ? inside : [value as Record<string, unknown>, ...inside];
}

/**
 * A number written where a name goes is no name: a chat nobody saved is titled by it. A name made to read as the card's own
 * words or as a name with its number is none either.
 */
function nameIn(
  record: Record<string, unknown>,
  keys: readonly string[],
  address: string,
): string | undefined {
  for (const key of keys) {
    const entry = record[key];
    if (typeof entry !== 'string') {
      continue;
    }
    const name = entry.trim();
    if (
      name !== '' &&
      name !== address &&
      !/^\+?[\d\s().-]+$/.test(name) &&
      !NOT_NAMES.test(name) &&
      !/\u00b7\s*\+?\d/.test(name)
    ) {
      return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME)}\u2026` : name;
    }
  }
  return undefined;
}

function collectNames(value: unknown, wanted: Set<string>, names: Record<string, string>): void {
  for (const record of recordsOf(value)) {
    const address = Object.entries(record).find(
      ([key, entry]) =>
        ADDRESS_KEYS.has(key.toLowerCase()) && typeof entry === 'string' && wanted.has(entry),
    )?.[1] as string | undefined;
    const name =
      address == null || record.isMyContact === false
        ? undefined
        : nameIn(record, NAME_KEYS, address);
    if (address != null && name != null) {
      names[address] ??= name;
    }
  }
}

const strings = (values: unknown[]): string[] =>
  values.flat().filter((value): value is string => typeof value === 'string' && value !== '');

/** The arguments of a lookup for this call, or nothing when one it needs is not there. */
function argumentsOf(
  lookup: MessageLookup,
  values: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const args: Record<string, string> = {};
  for (const [key, written] of Object.entries(lookup.arguments)) {
    const value = written.startsWith('$') ? values[written] : written;
    /** An account is left out where the server holds one; a recipient is not. */
    if (value == null && written !== '$from') {
      return undefined;
    }
    if (value != null) {
      args[key] = value;
    }
  }
  return args;
}

function serverOf(
  toolName: string,
  servers: Record<string, DirectoryServer | undefined>,
): { name: string; config: DirectoryServer } | undefined {
  const mounts = Object.entries(servers).map(
    ([name, config]) => [normalizeServerName(name), name, config] as const,
  );
  for (const split of splitToolName(toolName)) {
    const found = mounts.find(([mount]) => mount === split.server);
    if (found?.[2] != null) {
      return { name: found[1], config: found[2] };
    }
  }
  return undefined;
}

const channelOf = (server: DirectoryServer | undefined): string | undefined =>
  Object.values(server?.messageTools ?? {})[0]?.channel;

/** The words of a result: the strings inside it when it is wrapped in JSON. */
function proseIn(output: string): string[] {
  const value = jsonIn(output);
  const inside = recordsOf(value).flatMap((record) =>
    Object.values(record).filter((entry): entry is string => typeof entry === 'string'),
  );
  return inside.length > 0 ? inside : [output];
}

/** Names a prose read writes beside an exact id; an id it calls two things is called neither. */
function collectLines(
  output: string,
  tool: string,
  lines: NonNullable<MessageDirectory['lines']>,
  wanted: Set<string>,
  said: Map<string, Set<string>>,
): void {
  const trusted = lines.filter(({ tools }) => tools.some((each) => tool.endsWith(each)));
  if (trusted.length === 0) {
    return;
  }
  for (const text of proseIn(output)) {
    for (const { pattern } of trusted) {
      for (const { groups } of text.matchAll(new RegExp(pattern, 'gm'))) {
        const { id = '', name = '' } = groups ?? {};
        const read = wanted.has(id) ? nameIn({ name }, ['name'], id) : undefined;
        if (read != null) {
          said.set(id, (said.get(id) ?? new Set<string>()).add(read));
        }
      }
    }
  }
}

/** The names of what this answer's own reads of the same connector say. */
function namesRead(
  toolName: string,
  wanted: Set<string>,
  calls: readonly AnswerCall[],
  lines: NonNullable<MessageDirectory['lines']>,
): Record<string, string> {
  const server = splitToolName(toolName).slice(-1)[0]?.server;
  const names: Record<string, string> = {};
  if (wanted.size === 0 || server == null) {
    return names;
  }
  const said = new Map<string, Set<string>>();
  for (const { output, name } of calls) {
    const read = splitToolName(name ?? '').find((split) => split.server === server);
    if (typeof output === 'string' && output.length <= MAX_READ && read != null) {
      collectNames(jsonIn(output), wanted, names);
      collectLines(output, read.tool, lines, wanted, said);
    }
  }
  for (const [id, found] of said) {
    if (found.size === 1) {
      names[id] ??= [...found][0];
    }
  }
  return names;
}

/** What a promise answers, or nothing once the deadline passed or it failed. */
function within<T>(promise: Promise<T>, deadline: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const late = () => resolve(undefined);
    if (deadline.aborted) {
      late();
    } else {
      deadline.addEventListener('abort', late, { once: true });
    }
    promise.then(resolve, late).finally(() => deadline.removeEventListener('abort', late));
  });
}

/** A number as a lookup writes it, in digits. */
function numberIn(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  const said = keys.map((key) => record[key]).find((entry) => typeof entry === 'string');
  const digits = typeof said === 'string' ? said.replace(/\D/g, '') : '';
  return /^\d{5,15}$/.test(digits) ? digits : undefined;
}

function membersIn(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  const said = keys.map((key) => record[key]).find((entry) => entry != null);
  const count = Array.isArray(said) ? said.length : said;
  return typeof count === 'number' && count > 0 ? count : undefined;
}

/**
 * @param read the lookups of this turn already made, so a second card of the same person asks nothing
 * @param holds whether the run's voices have a tool: a lookup is never a tool they were not given
 * @param deadline one for every read a pause waits on
 */
export async function namesOf({
  toolName,
  message,
  args,
  calls,
  directory,
  read,
  holds,
  deadline,
}: {
  toolName: string;
  message: ApprovalMessage;
  args: Record<string, unknown>;
  calls: readonly AnswerCall[];
  directory?: Directory;
  read: Map<string, Promise<string | undefined>>;
  holds: (toolName: string) => boolean;
  deadline: AbortSignal;
}): Promise<MessageNames> {
  const { to, cc, bcc, from } = message.fields;
  const recipients = strings(
    [...to, cc, bcc].map((field) => (field == null ? undefined : args[field])),
  );
  /** What else the card shows may name people too: a forward's source, the mentioned. */
  const others = strings((message.fields.details ?? []).map((field) => args[field]));
  const account = from == null ? undefined : strings([args[from]])[0];
  /** An address the person reads is the account's name where no read says more: a mail's. */
  const address = account?.includes('@') ? account : undefined;
  const result: MessageNames = {};
  const servers = directory == null ? {} : ((await within(directory.servers(), deadline)) ?? {});
  const server = serverOf(toolName, servers);
  const channel = channelOf(server?.config);
  const several = Object.values(servers).filter((each) => channelOf(each) === channel).length > 1;
  const lookups = server?.config.messageDirectory;
  const shapes = (lookups?.ids ?? []).map(
    ({ pattern, kind }) => [new RegExp(pattern), kind] as const,
  );
  const kindOf = (value: string) => shapes.find(([shape]) => shape.test(value))?.[1];
  const wanted = [
    ...new Set([
      ...recipients,
      ...others.filter((value) => kindOf(value) != null || PHONE_CHAT.test(value)),
    ]),
  ];
  const fromReads = namesRead(toolName, new Set(wanted), calls, lookups?.lines ?? []);
  const mount = toolName.slice(toolName.lastIndexOf(Constants.mcp_delimiter));

  const ask = async (lookup: MessageLookup, to?: string): Promise<unknown> => {
    const sent = argumentsOf(lookup, { $to: to, $from: account });
    if (directory == null || server == null || sent == null || !holds(`${lookup.tool}${mount}`)) {
      return undefined;
    }
    const key = JSON.stringify([server.name, lookup.tool, sent]);
    let answer = read.get(key);
    if (answer == null) {
      answer = within(directory.call(server.name, lookup.tool, sent, deadline), deadline);
      read.set(key, answer);
    }
    const text = await answer;
    if (text == null) {
      read.delete(key);
      return undefined;
    }
    return text.length > MAX_READ ? undefined : jsonIn(text);
  };

  const accounts = lookups?.accounts;
  const names: Record<string, string> = {};
  const aliases: Record<string, string> = {};
  const strangers = new Set<string>();
  const addresses: Record<string, string> = {};
  const ids: NonNullable<MessageNames['ids']> = {};
  const fits = ({ ending }: MessageLookup, value: string) =>
    ending == null || value.endsWith(ending);
  const phoneOf = async (value: string) => {
    const lookup = lookups?.numbers;
    if (lookup == null || !fits(lookup, value)) {
      return;
    }
    const [record] = recordsOf(await ask(lookup, value));
    const digits = record == null ? undefined : numberIn(record, lookup.number ?? []);
    if (digits != null) {
      addresses[value] = `+${digits}`;
    }
  };
  /** A connector's own answer outranks what this answer read earlier, which may be old or another account's. */
  const person = async (value: string) => {
    const lookup = lookups?.people?.find((each) => fits(each, value));
    const [answer] = await Promise.all([
      lookup == null ? undefined : ask(lookup, value),
      phoneOf(value),
    ]);
    const [record] = recordsOf(answer);
    const kind = kindOf(value);
    if (kind != null) {
      const members = record == null ? undefined : membersIn(record, lookup?.members ?? []);
      ids[value] = { kind, ...(members != null && { members }) };
    }
    if (record != null && lookup != null) {
      const number = numberIn(record, lookup.number ?? []);
      const handle = nameIn(record, lookup.handle ?? [], value);
      if (number != null) {
        addresses[value] = `+${number}`;
      } else if (handle != null) {
        addresses[value] = `@${handle}`;
      }
    }
    if (lookup == null || record == null) {
      if (fromReads[value] != null) {
        names[value] = fromReads[value];
      }
      return;
    }
    const name = record.isMyContact === false ? undefined : nameIn(record, lookup.name, value);
    const alias = nameIn(record, lookup.alias ?? [], value);
    /** With no number to read, what they call themselves is what tells two saved names apart. */
    if (
      alias != null &&
      alias !== name &&
      (name == null || (ids[value]?.kind === 'hidden' && addresses[value] == null))
    ) {
      aliases[value] = alias;
    }
    if (name != null) {
      names[value] = name;
      return;
    }
    if (PHONE_CHAT.test(value) || addresses[value]?.startsWith('+')) {
      strangers.add(value);
    }
  };
  const [listed] = await Promise.all([
    accounts == null ? [] : ask(accounts).then(recordsOf),
    ...wanted.map(person),
  ]);
  const own =
    listed.find((record) => record.id === account) ?? (listed.length === 1 ? listed[0] : undefined);
  const phone = typeof own?.phone === 'string' ? own.phone.replace(/\D/g, '') : '';
  const self = wanted.filter(
    (value) =>
      phone !== '' && (PHONE_CHAT.exec(value)?.[1] === phone || addresses[value] === `+${phone}`),
  );
  for (const value of self) {
    delete names[value];
    delete aliases[value];
    strangers.delete(value);
  }

  if (several || listed.length > 1) {
    const name = own == null || accounts == null ? undefined : nameIn(own, accounts.name, '');
    const said = [name, phone === '' ? undefined : `+${phone}`].filter(Boolean).join(' \u00b7 ');
    result.account = said || address;
  }
  if (Object.keys(names).length > 0) {
    result.names = names;
  }
  if (Object.keys(aliases).length > 0) {
    result.aliases = aliases;
  }
  if (self.length > 0) {
    result.self = self;
  }
  if (Object.keys(addresses).length > 0) {
    result.addresses = addresses;
  }
  if (Object.keys(ids).length > 0) {
    result.ids = ids;
  }
  if (strangers.size > 0) {
    result.strangers = [...strangers];
  }
  return result;
}
