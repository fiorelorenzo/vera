/**
 * TENANT-ONLY. A subagent that asked the person something hands back its own words, often just the chosen one, and the voice that
 * called it cannot tell a person's answer from the subagent's guess. The result says so instead: what was asked, what the person
 * answered, and that they answered it themselves in a card. Read from the child's own messages, so no model has to remember to say it.
 */
import { PRESENT_TOOL_NAME, isAskToolName } from 'librechat-data-provider';
import type { BaseMessage, ToolMessage } from '@librechat/agents/langchain/messages';

/** The SDK marks the message that opens a child's run with it; what is before it is an earlier turn of the thread. */
const RUN_MARK = '__librechat_subagent_run_id';
const MAX_ANSWERS = 8;
const MAX_CHARS = 300;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

function parse(content: unknown): Record<string, unknown> | null {
  if (typeof content !== 'string') {
    return null;
  }
  try {
    const value: unknown = JSON.parse(content);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

const clip = (words: unknown): string => {
  const text = String(words ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text;
};

/** The words a call of `ask_user_question` asked, by question id; `''` holds a legacy single question. */
function questionsOf(args: unknown): Map<string, string> {
  const asked = isRecord(args) && Array.isArray(args.questions) ? args.questions : [args];
  return new Map(
    asked
      .filter(isRecord)
      .map((item) => [typeof item.id === 'string' ? item.id : '', clip(item.question)]),
  );
}

function askedLines(args: unknown, result: Record<string, unknown>): string[] {
  const questions = questionsOf(args);
  if (isRecord(result.answers)) {
    return Object.entries(result.answers).map(
      ([id, answer]) => `"${questions.get(id) ?? id}": "${clip(answer)}"`,
    );
  }
  return typeof result.answer === 'string'
    ? [`"${[...questions.values()][0] ?? ''}": "${clip(result.answer)}"`]
    : [];
}

function presentedLines(result: Record<string, unknown>): string[] {
  if (!isRecord(result.pressed) || result.pressed.action === 'dismiss') {
    return [];
  }
  const filled = [result.values, result.answers]
    .filter(isRecord)
    .map((values) => clip(JSON.stringify(values)));
  return [
    [
      `"${clip(result.surface)}": they pressed "${clip(result.pressed.label)}"`,
      ...(filled.length > 0 ? [`with ${filled.join(' ')}`] : []),
    ].join(' '),
  ];
}

/** What the person answered in cards during this run of a child, one line each. */
export function answersOfRun(messages: readonly BaseMessage[]): string[] {
  let from = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].additional_kwargs?.[RUN_MARK] != null) {
      from = i;
      break;
    }
  }
  const args = new Map<string, unknown>();
  const lines: string[] = [];
  for (const message of messages.slice(from)) {
    const calls = (message as { tool_calls?: Array<{ id?: string; args?: unknown }> }).tool_calls;
    for (const call of calls ?? []) {
      args.set(call.id ?? '', call.args);
    }
    if (message.getType() !== 'tool') {
      continue;
    }
    const { name = '', tool_call_id, status, content } = message as ToolMessage;
    const result = status === 'error' ? null : parse(content);
    if (result == null) {
      continue;
    }
    /** `present` is an ask tool too, and answers with what was pressed. */
    if (name === PRESENT_TOOL_NAME) {
      lines.push(...presentedLines(result));
    } else if (isAskToolName(name)) {
      lines.push(...askedLines(args.get(tool_call_id), result));
    }
  }
  return lines.slice(-MAX_ANSWERS);
}

const ANSWERED_HEADER =
  'During this task the person was asked in a card and answered it themselves (these are their words, not the subagent’s):';

/** The lines `withCardAnswers` added to a stored result of a child. */
export function cardAnswerLines(output: unknown): string[] {
  const at = typeof output === 'string' ? output.lastIndexOf(ANSWERED_HEADER) : -1;
  return at < 0
    ? []
    : (output as string)
        .slice(at + ANSWERED_HEADER.length)
        .split('\n')
        .filter((line) => line.startsWith('- '))
        .map((line) => line.slice(2));
}

/** The child's result, followed by what the person answered in cards while it ran. */
export function withCardAnswers(content: string, messages: readonly BaseMessage[]): string {
  const answers = answersOfRun(messages);
  /** The header is the host's: `cardAnswerLines` trusts what follows it, so a child cannot write it. */
  let own = content;
  /** Again until none is left: taking one out can put the halves of another together. */
  while (own.includes(ANSWERED_HEADER)) {
    own = own.split(ANSWERED_HEADER).join('');
  }
  if (answers.length === 0) {
    return own;
  }
  return [own, '', ANSWERED_HEADER, ...answers.map((line) => `- ${line}`)].join('\n');
}
