/**
 * TENANT-ONLY. Which arguments of a call are text that leaves in the person's name, and what of it the person has already seen
 * (docs/develop/head/approvals.md, "Text in your name"). Pure: it reads a call's arguments and a conversation's stored messages, and changes neither.
 */
import {
  APPROVED_IN_CHAT_MARK,
  Constants,
  isBinding,
  isObject,
  readApprovalDecline,
  resolveValue,
  writePointer,
} from 'librechat-data-provider';
import type { ApprovalMessage } from 'librechat-data-provider';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { PRESENT_TOOL_NAME } from '../hitl/present';

/** One piece of text in a call's arguments: where it is, what it says, and the arguments with it replaced. */
export interface TextSlot {
  key: string;
  text: string;
  put: (args: Record<string, unknown>, text: string) => Record<string, unknown>;
}

/**
 * The text arguments of the writing tools, by the tool's name as the head mounts it (without `_mcp_<server>`, and without the server's
 * own prefix where the head drops it, so `slack_send_message` of a server `slack` is `send_message`). A tool that is not here keeps
 * the voice's text.
 */
const TEXT_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  send_gmail_message: ['subject', 'body'],
  draft_gmail_message: ['subject', 'body'],
  MessageSendText: ['text'],
  MessageReply: ['text'],
  MessageSendImage: ['caption'],
  MessageSendDocument: ['caption'],
  send_message: ['message', 'text', 'message_text'],
  schedule_message: ['message', 'text'],
  reply_to_message: ['text', 'message'],
  slack_send_message: ['message', 'text'],
  slack_send_message_draft: ['message', 'text'],
  slack_schedule_message: ['message', 'text'],
  send_message_draft: ['message', 'text'],
  conversations_add_message: ['payload', 'text'],
  create_post: ['text', 'content', 'body', 'commentary'],
  manage_event: ['description'],
  create_doc: ['content'],
  save_comment: ['body'],
  create_comment: ['body'],
  add_comment: ['body', 'comment'],
  add_issue_comment: ['body'],
  addCommentToJiraIssue: ['commentBody', 'body'],
  save_issue: ['description'],
  create_issue: ['description', 'body'],
  createJiraIssue: ['description'],
  create_pull_request: ['body'],
};

/**
 * The arguments by which a tool that also edits names an item that exists. Its text may be somebody else's (an update resends a
 * description as it stood), so a call with one of these keeps the voice's words: only a new item is written.
 */
const EXISTING_ITEM: Readonly<Record<string, readonly string[]>> = {
  draft_gmail_message: ['draft_id', 'draftId'],
  save_issue: ['id', 'issueId'],
  save_comment: ['id', 'commentId'],
  addCommentToJiraIssue: ['commentId'],
  create_post: ['id', 'post_id', 'postId'],
};

/** Whether the call changes something that exists, rather than writing something new. */
const editsExisting = (tool: string, args: Record<string, unknown>): boolean =>
  (tool === 'manage_event' && args.action !== 'create') ||
  (EXISTING_ITEM[tool] ?? []).some((key) => args[key] != null && args[key] !== '');

/** A browser mount is an MCP server named `browser` or `browser-<profile>` (`guard/gated-tools.mjs`). */
const BROWSER_SERVER = /^browser(?:-[A-Za-z0-9_-]{1,40})?$/;
/** A field typed into a page is writing from this many words on: below it is a name, an address or a search. */
const PROSE_WORDS = 12;

const DRAFT = 'vera.MessageDraft';
const DRAFT_FIELDS = ['subject', 'body'] as const;

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';
const isProse = (value: unknown): value is string =>
  isText(value) && value.trim().split(/\s+/).length >= PROSE_WORDS;

const argumentSlot = (key: string, text: string): TextSlot => ({
  key,
  text,
  put: (args, next) => ({ ...args, [key]: next }),
});

/** The text a page is filled with: `type_text.text`, `fill.value`, each `fill_form.elements[].value`, prose only. */
function browserSlots(tool: string, args: Record<string, unknown>): TextSlot[] {
  if (tool === 'type_text') {
    return isProse(args.text) ? [argumentSlot('text', args.text)] : [];
  }
  if (tool === 'fill') {
    return isProse(args.value) ? [argumentSlot('value', args.value)] : [];
  }
  if (tool !== 'fill_form' || !Array.isArray(args.elements)) {
    return [];
  }
  return args.elements.flatMap((element: unknown, index: number) =>
    isObject(element) && isProse(element.value)
      ? [
          {
            key: `elements.${index}.value`,
            text: element.value,
            put: (current: Record<string, unknown>, next: string) => ({
              ...current,
              elements: (current.elements as unknown[]).map((entry, at) =>
                at === index ? { ...(entry as object), value: next } : entry,
              ),
            }),
          },
        ]
      : [],
  );
}

/** The subject and body of every message draft a `present` surface shows: written in place, or in the data the draft is bound to. */
function draftSlots(args: Record<string, unknown>): TextSlot[] {
  if (!Array.isArray(args.components)) {
    return [];
  }
  return args.components.flatMap((component: unknown, index: number) => {
    if (!isObject(component) || component.component !== DRAFT) {
      return [];
    }
    return DRAFT_FIELDS.flatMap((field): TextSlot[] => {
      const value = component[field];
      const bound = isBinding(value) && value['@path'].startsWith('/') ? value['@path'] : null;
      const text = bound == null ? value : resolveValue(value, args.data);
      if (!isText(text)) {
        return [];
      }
      return [
        {
          key: `components.${index}.${field}`,
          text,
          put: (current, next) =>
            bound == null
              ? {
                  ...current,
                  components: (current.components as unknown[]).map((entry, at) =>
                    at === index ? { ...(entry as object), [field]: next } : entry,
                  ),
                }
              : { ...current, data: writePointer(current.data, bound, next) },
        },
      ];
    });
  });
}

/** `{ tool, server }` of a mounted MCP tool's name, or null for any other. */
function splitName(name: string): { tool: string; server: string } | null {
  const at = name.indexOf(Constants.mcp_delimiter);
  return at <= 0
    ? null
    : { tool: name.slice(0, at), server: name.slice(at + Constants.mcp_delimiter.length) };
}

/**
 * The pieces of a call's arguments that are text leaving in the person's name; none for a call that writes nothing. A message
 * says which of its arguments are its text (`../messages`); the table serves what writes without being one.
 */
export function textSlots(
  toolName: string,
  args: Record<string, unknown>,
  message?: Pick<ApprovalMessage, 'fields'>,
): TextSlot[] {
  if (toolName === PRESENT_TOOL_NAME) {
    return draftSlots(args);
  }
  const named = splitName(toolName);
  if (named == null) {
    return [];
  }
  if (BROWSER_SERVER.test(named.server)) {
    return browserSlots(named.tool, args);
  }
  if (editsExisting(named.tool, args)) {
    return [];
  }
  const keys =
    message == null
      ? (TEXT_ARGUMENTS[named.tool] ?? [])
      : [message.fields.subject, message.fields.text].filter((key): key is string => key != null);
  return keys.flatMap((key) => {
    const value = args[key];
    return isText(value) ? [argumentSlot(key, value)] : [];
  });
}

const plainQuotes = (text: string): string =>
  text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');

/** Two texts laid out alike that the person would read as the same one: quotes and the spacing within a line aside. */
export const sameAs = (text: string): string =>
  plainQuotes(text)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

/**
 * The words of a text, whatever carries them: markup (HTML or Markdown), layout, quote shapes and punctuation aside, each between
 * single spaces, so one text is inside another exactly when its words are.
 */
export const wordsOf = (text: string): string => {
  const plain = plainQuotes(
    text
      .replace(/<\/?[A-Za-z!][^>]*>/g, ' ')
      .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_entity, name: string) => ENTITIES[name])
      /** A list's marker, a quote's and a link's target are how a draft is shown, not what it says. */
      .replace(/^[ \t]*(?:>[ \t]*)*(?:(?:[-+]|\d+\.)[ \t]+)?/gm, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'),
  )
    .replace(/["()[\]:;,.!?…«»*_#`~|>]+|\s+/g, ' ')
    .replace(/ +/g, ' ')
    .trim();
  return plain === '' ? '' : ` ${plain} `;
};

/** One text the person read, and the argument it stood in (`subject`, `body`, ...). */
export interface ShownText {
  field: string;
  text: string;
}

/** What the person has read or said in a conversation. */
export interface ConversationTexts {
  /** Their own messages and answers, newest last. */
  person: string[];
  /** What the assistant answered in prose. */
  answers: string[];
  /** Drafts shown on a surface or a card, exactly as they stood (with the person's edits). */
  drafts: ShownText[];
  /** The prose the person was answering when they last wrote: what "ok, send it" is about. */
  replied: string;
}

/**
 * Whether an answer showed a text: the lines of it found there hold most of its words. A sign-off added at the send, or the
 * Markdown the draft was shown in, leaves it shown; a short text has to be there whole.
 */
export function showsDraft(answer: string, text: string): boolean {
  const shownWords = wordsOf(answer);
  let total = 0;
  let found = 0;
  for (const line of text.split(/\n|<br\s*\/?>|<\/(?:p|div|li|h\d)>/i)) {
    const words = wordsOf(line);
    if (words === '') {
      continue;
    }
    const count = words.trim().split(' ').length;
    total += count;
    found += shownWords.includes(words) ? count : 0;
  }
  return found * 2 > total;
}

export interface StoredMessage {
  messageId?: string;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean;
  text?: string;
  content?: unknown[];
}

/** The argument a slot key ends in: `components.1.body` is a `body`. */
export const fieldOfKey = (key: string): string => key.slice(key.lastIndexOf('.') + 1);

function parsed(value: unknown): Record<string, unknown> {
  if (isObject(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    return {};
  }
  try {
    const json: unknown = JSON.parse(value);
    return isObject(json) ? json : {};
  } catch {
    return {};
  }
}

const textOfPart = (part: Record<string, unknown>): string => {
  const value = isObject(part.text) ? part.text.value : part.text;
  return typeof value === 'string' ? value : '';
};

const shown = (slots: readonly TextSlot[]): ShownText[] =>
  slots.map((slot) => ({ field: fieldOfKey(slot.key), text: slot.text }));

/**
 * The drafts a `present` call put in front of the person: the ones its answer carries, else (a surface still waiting, or left
 * unanswered) the ones it drew. A surface that was refused has a result without them, and showed nothing.
 */
function presentedDrafts(call: Record<string, unknown>): ShownText[] {
  if (!isText(call.output)) {
    return shown(draftSlots(parsed(call.args)));
  }
  const { drafts } = parsed(call.output);
  return Array.isArray(drafts)
    ? drafts.flatMap((draft: unknown) =>
        isObject(draft)
          ? DRAFT_FIELDS.flatMap((field) =>
              isText(draft[field]) ? [{ field, text: draft[field] }] : [],
            )
          : [],
      )
    : [];
}

/**
 * Whether the person had the call in front of them: approved on its card, or declined there. A call that failed, that a policy
 * denied or that ran with no card was read by nobody.
 */
const readOnCard = (output: string): boolean =>
  output.includes(APPROVED_IN_CHAT_MARK) || readApprovalDecline(output) != null;

/**
 * The person's words, the prose answers and the drafts shown, in the order of the conversation. `current` is the call being written:
 * the answer in progress already records it, and the person has not read it yet.
 */
export function conversationTexts(
  messages: readonly StoredMessage[],
  current?: string,
): ConversationTexts {
  const texts: ConversationTexts = { person: [], answers: [], drafts: [], replied: '' };
  /** The prose since the person last wrote. */
  let since: string[] = [];
  const add = (text: string, own: boolean) => {
    if (!own) {
      since.push(text);
      texts.answers.push(text);
      return;
    }
    if (since.length > 0) {
      texts.replied = since.join('\n');
      since = [];
    }
    texts.person.push(text);
  };
  for (const message of messages) {
    const own = message.isCreatedByUser === true;
    if (isText(message.text)) {
      add(message.text, own);
    }
    for (const part of message.content ?? []) {
      if (!isObject(part)) {
        continue;
      }
      if (part.type === 'text') {
        const text = textOfPart(part);
        if (isText(text)) {
          add(text, own);
        }
        continue;
      }
      const call = part.type === 'tool_call' && isObject(part.tool_call) ? part.tool_call : null;
      if (call == null || typeof call.name !== 'string' || (current && call.id === current)) {
        continue;
      }
      if (call.name === PRESENT_TOOL_NAME) {
        texts.drafts.push(...presentedDrafts(call));
      } else if (call.name === ASK_USER_QUESTION_TOOL_NAME) {
        if (isText(call.output) && !call.output.startsWith('Error')) {
          add(call.output, true);
        }
      } else if (isText(call.output) && readOnCard(call.output)) {
        const message = call.message as ApprovalMessage | undefined;
        texts.drafts.push(...shown(textSlots(call.name, parsed(call.args), message)));
      }
    }
  }
  return texts;
}
