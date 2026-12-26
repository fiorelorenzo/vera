import { ContentTypes, isCodeReaderCall } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';

/** What the people a chat is shared with will see of it, counted from the messages as they are now. */
export type ChatSharePreview = {
  /** Questions and answers. */
  messages: number;
  /** Tool calls whose result is part of the copy. */
  toolResults: number;
  /** Whether the chat read a project's code, a subagent's calls included: those calls go without what they read. */
  code: boolean;
  /** The names of the tools those calls used, each once, in the order they first appear. */
  tools: string[];
  /** Files attached to the messages (they travel only when the person ticks them). */
  files: number;
  /** The last few messages, shortened, oldest first. */
  lines: Array<{ mine: boolean; text: string }>;
};

const LINES_SHOWN = 4;
const LINE_CHARS = 140;

type Part = {
  type?: string;
  text?: unknown;
  tool_call?: { name?: unknown; output?: unknown; subagent_content?: unknown };
};

/** Whether `content`, or what a subagent in it did, called the code reader. */
const readCode = (content: unknown): boolean =>
  Array.isArray(content) &&
  (content as Part[]).some(
    (part) =>
      part?.tool_call != null &&
      (isCodeReaderCall(part.tool_call.name) || readCode(part.tool_call.subagent_content)),
  );

const textOf = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (value != null && typeof value === 'object' && 'value' in value) {
    return typeof value.value === 'string' ? value.value : '';
  }
  return '';
};

/** The words of a message: its text, else the text parts of its content. */
function wordsOf(message: TMessage): string {
  const direct = textOf(message.text).trim();
  if (direct !== '') {
    return direct;
  }
  const parts = Array.isArray(message.content) ? (message.content as Part[]) : [];
  return parts
    .filter((part) => part?.type === ContentTypes.TEXT)
    .map((part) => textOf(part.text))
    .join(' ')
    .trim();
}

const shorten = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > LINE_CHARS ? `${flat.slice(0, LINE_CHARS - 1)}…` : flat;
};

/** Counts and excerpts of `messages` (the chat's messages in order) for the line that says what a share will show. */
export function previewChatShare(messages: TMessage[]): ChatSharePreview {
  const tools: string[] = [];
  let toolResults = 0;
  let files = 0;
  let code = false;
  const lines: ChatSharePreview['lines'] = [];
  for (const message of messages) {
    files += Array.isArray(message.files) ? message.files.length : 0;
    const parts = Array.isArray(message.content) ? (message.content as Part[]) : [];
    code ||= readCode(parts);
    for (const part of parts) {
      if (
        part?.type !== ContentTypes.TOOL_CALL ||
        part.tool_call == null ||
        isCodeReaderCall(part.tool_call.name)
      ) {
        continue;
      }
      const output = part.tool_call.output;
      if (typeof output === 'string' && output !== '') {
        toolResults += 1;
      }
      const name = part.tool_call.name;
      if (typeof name === 'string' && name !== '' && !tools.includes(name)) {
        tools.push(name);
      }
    }
    const words = wordsOf(message);
    if (words !== '') {
      lines.push({ mine: message.isCreatedByUser === true, text: shorten(words) });
    }
  }
  return {
    messages: lines.length,
    toolResults,
    tools,
    code,
    files,
    lines: lines.slice(-LINES_SHOWN),
  };
}
