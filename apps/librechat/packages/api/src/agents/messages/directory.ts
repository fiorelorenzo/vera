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
import { normalizeServerName } from 'librechat-data-provider';
import { splitToolName } from '../hitl/toolWords';

export interface DirectoryServer {
  messageTools?: Record<string, MessageTool>;
  messageDirectory?: MessageDirectory;
}

export interface Directory {
  /** The servers the person can reach, by the name the configuration gives them. */
  servers: () => Promise<Record<string, DirectoryServer | undefined>>;
  /** The text a tool answers with, as the person; nothing when the call did not answer. */
  call: (server: string, tool: string, args: Record<string, string>) => Promise<string | undefined>;
}

export type MessageNames = Pick<ApprovalMessage, 'names' | 'self' | 'strangers' | 'account'>;

/** A call of an answer as far as reading names out of it goes. */
export interface AnswerCall {
  name?: string;
  output?: unknown;
}

/** A result this long is a file or a page, not a list of chats. */
const MAX_READ = 200_000;
const NAME_KEYS = ['name', 'pushName', 'displayName'];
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

/** A number written where a name goes is no name: a chat nobody saved is titled by it. */
function nameIn(
  record: Record<string, unknown>,
  keys: readonly string[],
  address: string,
): string | undefined {
  return keys
    .map((key) => record[key])
    .find(
      (entry): entry is string =>
        typeof entry === 'string' &&
        entry.trim() !== '' &&
        entry !== address &&
        !/^\+?[\d\s().-]+$/.test(entry),
    );
}

function collectNames(value: unknown, wanted: Set<string>, names: Record<string, string>): void {
  for (const record of recordsOf(value)) {
    const address = Object.entries(record).find(
      ([key, entry]) =>
        ADDRESS_KEYS.has(key.toLowerCase()) && typeof entry === 'string' && wanted.has(entry),
    )?.[1] as string | undefined;
    const name = address == null ? undefined : nameIn(record, NAME_KEYS, address);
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

/** The names of what this answer's own reads of the same connector say. */
function namesRead(
  toolName: string,
  wanted: Set<string>,
  calls: readonly AnswerCall[],
): Record<string, string> {
  const server = splitToolName(toolName).slice(-1)[0]?.server;
  const names: Record<string, string> = {};
  if (wanted.size === 0 || server == null) {
    return names;
  }
  for (const { output, name } of calls) {
    if (
      typeof output === 'string' &&
      output.length <= MAX_READ &&
      splitToolName(name ?? '').some((split) => split.server === server)
    ) {
      collectNames(jsonIn(output), wanted, names);
    }
  }
  return names;
}

/**
 * @param read the lookups of this turn already made, so a second card of the same person asks nothing
 */
export async function namesOf({
  toolName,
  message,
  args,
  calls,
  directory,
  read,
}: {
  toolName: string;
  message: ApprovalMessage;
  args: Record<string, unknown>;
  calls: readonly AnswerCall[];
  directory?: Directory;
  read: Map<string, Promise<string | undefined>>;
}): Promise<MessageNames> {
  const { to, cc, bcc, from } = message.fields;
  const wanted = strings(
    [...to, cc, bcc].map((field) => (field == null ? undefined : args[field])),
  );
  const names = namesRead(toolName, new Set(wanted), calls);
  const account = from == null ? undefined : strings([args[from]])[0];
  /** An address the person reads is the account's name where no read says more: a mail's. */
  const address = account?.includes('@') ? account : undefined;
  const result: MessageNames = {};
  const servers = directory == null ? {} : await directory.servers();
  const server = serverOf(toolName, servers);
  const channel = channelOf(server?.config);
  const several = Object.values(servers).filter((each) => channelOf(each) === channel).length > 1;

  const ask = async (lookup: MessageLookup, to?: string): Promise<unknown> => {
    const sent = argumentsOf(lookup, { $to: to, $from: account });
    if (directory == null || server == null || sent == null) {
      return undefined;
    }
    const key = JSON.stringify([server.name, lookup.tool, sent]);
    let answer = read.get(key);
    if (answer == null) {
      answer = directory.call(server.name, lookup.tool, sent).catch(() => undefined);
      read.set(key, answer);
    }
    const text = await answer;
    return text == null || text.length > MAX_READ ? undefined : jsonIn(text);
  };

  const lookups = server?.config.messageDirectory;
  const accounts = lookups?.accounts;
  const listed = accounts == null ? [] : recordsOf(await ask(accounts));
  const own =
    listed.find((record) => record.id === account) ?? (listed.length === 1 ? listed[0] : undefined);
  const phone = typeof own?.phone === 'string' ? own.phone.replace(/\D/g, '') : '';
  const self = wanted.filter((value) => phone !== '' && PHONE_CHAT.exec(value)?.[1] === phone);

  const strangers: string[] = [];
  await Promise.all(
    wanted
      .filter((value) => names[value] == null && !self.includes(value))
      .map(async (value) => {
        const lookup = lookups?.people?.find(
          ({ ending }) => ending == null || value.endsWith(ending),
        );
        const answer = lookup == null ? undefined : await ask(lookup, value);
        if (lookup == null || answer == null) {
          return;
        }
        const [record] = recordsOf(answer);
        const name = record == null ? undefined : nameIn(record, lookup.name, value);
        if (name != null) {
          names[value] = name;
        } else if (PHONE_CHAT.test(value)) {
          strangers.push(value);
        }
      }),
  );

  if (several || listed.length > 1) {
    const name = own == null || accounts == null ? undefined : nameIn(own, accounts.name, '');
    const said = [name, phone === '' ? undefined : `+${phone}`].filter(Boolean).join(' \u00b7 ');
    result.account = said || address;
  }
  if (Object.keys(names).length > 0) {
    result.names = names;
  }
  if (self.length > 0) {
    result.self = self;
  }
  if (strangers.length > 0) {
    result.strangers = strangers;
  }
  return result;
}
