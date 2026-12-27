/**
 * TENANT-ONLY. What a list or a notification says of messages: the channel, how many, and who when they all go to one person or
 * chat the card could name. A name only: never an address, a number, an id or a word of the message.
 */
import type { ApprovalMessage } from 'librechat-data-provider';
import { argumentsObject } from '../hitl/args';

export interface MessagesSaid {
  /** The channel's label; absent when the messages go on more than one. */
  channel?: string;
  count: number;
  to?: string;
  /** They all go to the person's own account. */
  self?: boolean;
}

const MAX_NAME = 80;
/** A mail's display name, quoted or not, before its address. */
const MAILBOX = /^\s*"?([^"<>@]+?)"?\s*<[^<>]+>\s*$/;

interface Request {
  message?: ApprovalMessage;
  arguments?: unknown;
}

const recipientsIn = (message: ApprovalMessage, args: Record<string, unknown>): string[] =>
  message.fields.to
    .flatMap((field) => [args[field]].flat())
    .filter((value): value is string => typeof value === 'string' && value !== '');

function nameOf(message: ApprovalMessage, value: string): string | undefined {
  const name =
    message.names?.[value] ??
    (message.fields.subject == null ? undefined : MAILBOX.exec(value)?.[1]);
  return name?.slice(0, MAX_NAME);
}

/** Nothing where no request is a message. */
export function messagesSaid(requests: readonly Request[]): MessagesSaid | undefined {
  const sends = requests.flatMap(({ message, arguments: held }) =>
    message == null
      ? []
      : [{ message, to: recipientsIn(message, argumentsObject(held as string)) }],
  );
  if (sends.length === 0) {
    return undefined;
  }
  const [{ message, to }] = sends;
  const oneChannel = sends.every((each) => each.message.channel === message.channel);
  const said: MessagesSaid = {
    ...(oneChannel && { channel: message.label }),
    count: sends.length,
  };
  const key = JSON.stringify(to);
  if (!oneChannel || sends.some((each) => JSON.stringify(each.to) !== key)) {
    return said;
  }
  if (to.length > 0 && to.every((value) => message.self?.includes(value))) {
    return { ...said, self: true };
  }
  const names = to.map((value) => nameOf(message, value));
  if (names.length > 0 && names.every((name) => name != null)) {
    said.to = names.join(', ').slice(0, MAX_NAME);
  }
  return said;
}

const WORDS = {
  en: {
    one: (on: string) => `Message${on}`,
    oneTo: (to: string, on: string) => `Message to ${to}${on}`,
    many: (count: number, on: string) => `${count} messages${on}`,
    manyTo: (count: number, to: string, on: string) => `${count} messages to ${to}${on}`,
    on: ' on ',
    you: 'you',
  },
  it: {
    one: (on: string) => `Messaggio${on}`,
    oneTo: (to: string, on: string) => `Messaggio a ${to}${on}`,
    many: (count: number, on: string) => `${count} messaggi${on}`,
    manyTo: (count: number, to: string, on: string) => `${count} messaggi a ${to}${on}`,
    on: ' su ',
    you: 'te',
  },
};

/** The line a notification says, where no client words it. */
export function messagesLine(said: MessagesSaid, language: string | undefined): string {
  const words = language?.startsWith('it') ? WORDS.it : WORDS.en;
  const on = said.channel == null ? '' : `${words.on}${said.channel}`;
  const to = said.self ? words.you : said.to;
  if (said.count > 1) {
    return to == null ? words.many(said.count, on) : words.manyTo(said.count, to, on);
  }
  return to == null ? words.one(on) : words.oneTo(to, on);
}
