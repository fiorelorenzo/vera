/**
 * TENANT-ONLY. Which arguments of a call are text that leaves in the person's name, and what of it the person has already seen
 * (docs/head/approvals.md, "Text in your name"). Pure: it reads a call's arguments and a conversation's stored messages, and changes neither.
 */
import {
  Constants,
  isBinding,
  isObject,
  resolveValue,
  writePointer,
} from 'librechat-data-provider';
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
  modify_doc_text: ['text'],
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

/** The pieces of a call's arguments that are text leaving in the person's name; none for a call that writes nothing. */
export function textSlots(toolName: string, args: Record<string, unknown>): TextSlot[] {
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
  return (TEXT_ARGUMENTS[named.tool] ?? []).flatMap((key) => {
    const value = args[key];
    return isText(value) ? [argumentSlot(key, value)] : [];
  });
}

/** Two texts the person would read as the same one: quotes and spacing aside. */
export const sameAs = (text: string): string =>
  text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

/** What the person has read or said in a conversation. */
export interface ConversationTexts {
  /** Their own messages and answers, newest last. */
  person: string[];
  /** What the assistant answered in prose. */
  answers: string[];
  /** Drafts shown on a surface or a card, exactly as they stood (with the person's edits). */
  drafts: string[];
}

export interface StoredMessage {
  isCreatedByUser?: boolean;
  text?: string;
  content?: unknown[];
}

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

/** The drafts a `present` call left in the chat: what its answer says was approved, else what it drew. */
function presentedDrafts(call: Record<string, unknown>): string[] {
  const { drafts } = parsed(call.output);
  if (Array.isArray(drafts)) {
    return drafts.flatMap((draft: unknown) =>
      isObject(draft) ? DRAFT_FIELDS.map((field) => draft[field]).filter(isText) : [],
    );
  }
  return draftSlots(parsed(call.args)).map((slot) => slot.text);
}

/**
 * The person's words, the prose answers and the drafts shown, in the order of the conversation. `current` is the call being written:
 * the answer in progress already records it, and the person has not read it yet.
 */
export function conversationTexts(
  messages: readonly StoredMessage[],
  current?: string,
): ConversationTexts {
  const texts: ConversationTexts = { person: [], answers: [], drafts: [] };
  for (const message of messages) {
    const own = message.isCreatedByUser === true;
    if (isText(message.text)) {
      (own ? texts.person : texts.answers).push(message.text);
    }
    for (const part of message.content ?? []) {
      if (!isObject(part)) {
        continue;
      }
      if (part.type === 'text') {
        const text = textOfPart(part);
        if (isText(text)) {
          (own ? texts.person : texts.answers).push(text);
        }
        continue;
      }
      const call = part.type === 'tool_call' && isObject(part.tool_call) ? part.tool_call : null;
      if (call == null || typeof call.name !== 'string' || (current && call.id === current)) {
        continue;
      }
      if (call.name === PRESENT_TOOL_NAME) {
        texts.drafts.push(...presentedDrafts(call));
      } else if (call.name === ASK_USER_QUESTION_TOOL_NAME && isText(call.output)) {
        texts.person.push(call.output);
      } else if (isText(call.output)) {
        /** A call that ran, or was declined on its card: the person has read its text. */
        texts.drafts.push(...textSlots(call.name, parsed(call.args)).map((slot) => slot.text));
      }
    }
  }
  return texts;
}
