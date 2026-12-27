/**
 * TENANT-ONLY. A message: a call that reaches a person and cannot be taken back (docs/develop/head/approvals.md, "Messages
 * leave first"). Which tools are messages, and which of their arguments are what, is data: a server's `messageTools`, which the
 * renderer writes from the connector catalog, and for a connector nobody described, what its schema proves. The head puts the
 * description on the paused call and on the call's saved part, so a client needs no list of channels of its own.
 */
import { z } from 'zod';
import { readApprovalDecline } from './approvalDecline';

const argument = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);

/** Which arguments of a sending tool are what. Every value names an argument; `to` lists the recipients, primary first. */
export const messageFieldsSchema = z
  .object({
    to: z.array(argument).min(1),
    cc: argument.optional(),
    bcc: argument.optional(),
    subject: argument.optional(),
    text: argument.optional(),
    attachments: z.array(argument).optional(),
    /** The account it goes from. */
    from: argument.optional(),
    /** The message answered or forwarded. */
    reply: argument.optional(),
    /** The argument naming the text's format. */
    format: argument.optional(),
    /** When a scheduled one leaves. */
    at: argument.optional(),
    /** Anything else that leaves or changes who gets it, shown read only. */
    details: z.array(argument).optional(),
    /** What reaches nobody: a retry key, a draft's id. */
    hidden: z.array(argument).optional(),
  })
  .strict();

/** What a card calls an argument it shows, in the product's languages. */
const detailWords = z
  .object({ en: z.string().min(1).max(80), it: z.string().min(1).max(80) })
  .strict();

export const messageToolSchema = z
  .object({
    channel: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    label: z.string().min(1).max(64),
    fields: messageFieldsSchema,
    /** By argument; one of the `details` without words is shown by its own name. */
    labels: z.record(argument, detailWords).optional(),
  })
  .strict();

/** A read of the same connector that says who an address is. `$to` and `$from` in an argument are the call's own. */
const messageLookupSchema = z
  .object({
    tool: z.string().min(1).max(128),
    arguments: z.record(argument, z.string().max(64)),
    /** Where the record says the name, most trusted first. */
    name: z.array(argument),
    /** Where it says the name the other side chose for themselves: never a title. */
    alias: z.array(argument).optional(),
    /** Where it says a phone number, a public handle, and how many are in a group. */
    number: z.array(argument).optional(),
    handle: z.array(argument).optional(),
    members: z.array(argument).optional(),
    /** Only recipients ending so: a group and a person are read by different tools. */
    ending: z.string().min(1).max(32).optional(),
  })
  .strict();

/** What kind of thing an id nobody reads stands for. */
export type MessageIdKind = 'person' | 'hidden' | 'group';

/** Where a channel says the names on its cards (`messageDirectory`, written by the renderer from the connector catalog). */
export const messageDirectorySchema = z
  .object({
    /** A recipient's name; the first lookup whose `ending` fits is the one asked. */
    people: z.array(messageLookupSchema).optional(),
    /** The accounts the server holds: the sender's name and the person's own number. */
    accounts: messageLookupSchema.optional(),
    /** Where a read that answers in prose writes a name beside its exact id: groups `name` and `id`, on one record. */
    lines: z
      .array(
        z
          .object({
            /** The reads it is trusted in, by the end of their names. */
            tools: z.array(z.string().min(1).max(64)).min(1),
            pattern: z.string().min(1).max(300),
          })
          .strict(),
      )
      .optional(),
    /** The number behind an id that hides it. */
    numbers: messageLookupSchema.optional(),
    /** The shapes of the channel's ids, which are never shown to a person; the first that fits says what one stands for. */
    ids: z
      .array(
        z
          .object({
            pattern: z.string().min(1).max(80),
            kind: z.enum(['person', 'hidden', 'group']),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export type MessageLookup = z.infer<typeof messageLookupSchema>;
export type MessageDirectory = z.infer<typeof messageDirectorySchema>;
export type MessageFields = z.infer<typeof messageFieldsSchema>;
export type MessageTool = z.infer<typeof messageToolSchema>;

/** A message as a client gets it, on a paused request and on the call's saved part. */
export interface ApprovalMessage extends Omit<MessageTool, 'labels'> {
  /** What the card calls each argument of its `details`, in the person's language. */
  labels?: Record<string, string>;
  /** The arguments a person may change: the text and the subject. */
  editable: string[];
  /** Recipient value to the name a read of the same connector gave it. */
  names?: Record<string, string>;
  /** Recipient values that are the person's own account. */
  self?: string[];
  /** Recipient values the connector was asked about and had no name of the person's for. */
  strangers?: string[];
  /** Recipient value to the name its owner chose, for one the person has not named. */
  aliases?: Record<string, string>;
  /** Recipient id to the number or `@handle` a person reads in its place. */
  addresses?: Record<string, string>;
  /** Recipient values that are ids: a card says words for them, never the id. */
  ids?: Record<string, { kind: MessageIdKind; members?: number }>;
  /** Who it goes from, in readable words; only when the person has more than one account of the channel. */
  account?: string;
  /** It was approved and did not leave: why. It waits again. */
  failed?: string;
  /** It was approved and may have left: why. It waits again, and only a press that says it may arrive twice sends it. */
  unknown?: string;
  /** It was approved and not tried, since the one before it failed. It waits again. */
  stopped?: true;
}

/** How the result of a message that was tried and did not leave opens. */
export const MESSAGE_FAILED_MARK = '[message failed]';
/** How the result of a message that was not tried opens. */
export const MESSAGE_NOT_SENT_MARK = '[message not sent]';
/** Opens the result a message has while it waits for the person: nothing was tried. */
export const MESSAGE_HELD_MARK = '[message held';
/** Opens the result of a write that may or may not have happened: a timeout, a closed connection, a stop or a restart. */
export const MESSAGE_UNKNOWN_MARK = '[may have happened]';

export type MessageState = 'sent' | 'failed' | 'not_sent' | 'unknown' | 'dropped';

/** What became of a message, from the output of its call. */
export function messageState(output: string): MessageState {
  if (readApprovalDecline(output) != null) {
    return 'dropped';
  }
  /** The mark sits near the start: the run wraps a failed call's text in its own words. */
  const head = output.slice(0, 200);
  if (head.includes(MESSAGE_NOT_SENT_MARK) || head.includes(MESSAGE_HELD_MARK)) {
    return 'not_sent';
  }
  if (head.includes(MESSAGE_UNKNOWN_MARK)) {
    return 'unknown';
  }
  if (head.includes(MESSAGE_FAILED_MARK)) {
    return 'failed';
  }
  return output.startsWith('Blocked: ') || output.startsWith('Error') ? 'failed' : 'sent';
}
