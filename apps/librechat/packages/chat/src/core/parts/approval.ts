import type { Agents } from 'librechat-data-provider';

const MAX_PREVIEW_CHARS = 16 * 1024;
const MAX_PREVIEW_LINES = 200;
const MAX_BATCH_PREVIEW_CHARS = 64 * 1024;
const MAX_TARGET_CHARS = 1024;
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_NAME_CHARS = 256;

export interface ApprovalPreview {
  kind: 'command' | 'create' | 'edit' | 'email' | 'whatsapp' | 'message' | 'generic';
  toolName: string;
  description?: string;
  target?: string;
  body: string;
  truncated: boolean;
}

/* eslint-disable no-control-regex -- reviewing hidden controls requires matching the C0 ranges */
const CONTROL_CHARACTERS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g;
/* eslint-enable no-control-regex */

export function revealControlCharacters(value: string): string {
  return value.replace(CONTROL_CHARACTERS, (character) => {
    const codePoint = character.codePointAt(0)?.toString(16).padStart(4, '0') ?? '????';
    return `\\u${codePoint}`;
  });
}

/* eslint-disable no-control-regex -- headings must reveal even ordinary whitespace controls */
const TARGET_CONTROL_CHARACTERS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/g;
/* eslint-enable no-control-regex */

export function boundApprovalLabel(
  value: string,
  maxChars: number,
): { label: string; truncated: boolean } {
  const revealed = value.replace(TARGET_CONTROL_CHARACTERS, (character) => {
    const codePoint = character.codePointAt(0)?.toString(16).padStart(4, '0') ?? '????';
    return `\\u${codePoint}`;
  });
  return {
    label: revealed.slice(0, maxChars),
    truncated: revealed.length > maxChars,
  };
}

function boundPreview(
  value: string,
  maxChars = MAX_PREVIEW_CHARS,
): { body: string; truncated: boolean } {
  const lines = value.split('\n');
  const lineBounded = lines.length > MAX_PREVIEW_LINES ? lines.slice(0, MAX_PREVIEW_LINES) : lines;
  const rawBody = lineBounded.join('\n');
  let body = revealControlCharacters(rawBody);
  const truncatedByLines = lineBounded.length < lines.length;
  const truncatedByChars = body.length > maxChars;
  if (truncatedByChars) {
    body = body.slice(0, maxChars);
  }
  return {
    body,
    truncated: truncatedByLines || truncatedByChars,
  };
}

export function parseArguments(
  args: Agents.ToolApprovalRequest['arguments'],
): Record<string, unknown> | undefined {
  if (typeof args === 'object' && args !== null && !Array.isArray(args)) {
    return args;
  }
  if (typeof args !== 'string') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(args);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export type MessageToolKind = 'email' | 'whatsapp' | 'message';

/**
 * The send tools that get a message preview, keyed by the mounted name (`<tool>_mcp_<server>`, any server): Gmail send, the WhatsApp
 * text, reply, image and document verbs, and `message` for Telegram's and Slack's sends. The head drops a server's name from the
 * front of its tool's name (`slack_send_message` of a server `slack` is `send_message_mcp_slack`), so which of the two a `message`
 * is, is read from its arguments, and a tool of another server with one of these names and other arguments keeps the JSON.
 */
export function messageKindForTool(name: string): MessageToolKind | undefined {
  if (/^send_gmail_message_mcp_.+/.test(name)) return 'email';
  if (/^(MessageSendText|MessageReply|MessageSendImage|MessageSendDocument)_mcp_.+/.test(name)) {
    return 'whatsapp';
  }
  if (
    /^(slack_)?(send_message|schedule_message|reply_to_message|forward_message)_mcp_.+/.test(name)
  ) {
    return 'message';
  }
  return undefined;
}

export interface EffectiveArguments {
  /** The object that will run: the original arguments, or the parsed edit when Edit is active. */
  arguments: Agents.ToolApprovalRequest['arguments'];
  edited: boolean;
  /** Edit is active but its text is not a JSON object, so nothing is going to run as shown. */
  invalid: boolean;
}

/**
 * Resolve what the Continue tap will execute: the edit text when Edit is the active decision (the resume route sends it as
 * `updatedInput`), and also when Approve is and the text no longer says what the interrupt did, since approving then sends the
 * edited arguments; otherwise the arguments of the interrupt.
 */
export function resolveEffectiveArguments(
  original: Agents.ToolApprovalRequest['arguments'],
  draft: { active: string | null; editText: string } | undefined,
): EffectiveArguments {
  const unchanged = { arguments: original, edited: false, invalid: false };
  const approving = draft?.active === 'approve';
  if (draft == null || (draft.active !== 'edit' && !approving)) {
    return unchanged;
  }
  try {
    const parsed: unknown = JSON.parse(draft.editText);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      if (approving && JSON.stringify(parsed) === JSON.stringify(parseArguments(original))) {
        return unchanged;
      }
      return { arguments: parsed as Record<string, unknown>, edited: true, invalid: false };
    }
  } catch {
    /* invalid JSON falls through to the hidden-preview result */
  }
  /** Arguments that never were JSON are seeded as they are: approving them untouched sends them. */
  if (approving && (draft.editText === '' || draft.editText === original)) {
    return unchanged;
  }
  return { arguments: original, edited: true, invalid: true };
}

function stringField(args: Record<string, unknown> | undefined, ...keys: string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
}

function stringifyArguments(args: unknown): string {
  if (typeof args === 'string') {
    return args;
  }
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

/** Build a bounded, inert preview from the exact effective arguments in the interrupt. */
export function buildApprovalPreview(
  request: Agents.ToolApprovalRequest,
  maxChars: number = MAX_PREVIEW_CHARS,
): ApprovalPreview {
  const parsed = parseArguments(request.arguments);
  let kind: ApprovalPreview['kind'] = messageKindForTool(request.name) ?? 'generic';
  let target: string | undefined;
  let rawBody = stringifyArguments(request.arguments);

  if (
    request.source === 'librechat_code' &&
    request.name === 'bash_tool' &&
    parsed &&
    parsed.environmentAction === undefined
  ) {
    kind = 'command';
    rawBody = stringField(parsed, 'command');
  } else if (request.source === 'librechat_code' && request.name === 'create_file' && parsed) {
    kind = 'create';
    target = stringField(parsed, 'path', 'file_path') || undefined;
    rawBody = stringField(parsed, 'content') || stringifyArguments(request.arguments);
  } else if (request.source === 'librechat_code' && request.name === 'edit_file' && parsed) {
    kind = 'edit';
    target = stringField(parsed, 'path', 'file_path') || undefined;
    rawBody = stringifyArguments(parsed.edits ?? parsed);
  }

  const totalBudget = Math.max(0, maxChars);
  const boundedToolName = boundApprovalLabel(
    request.name,
    Math.min(MAX_TOOL_NAME_CHARS, totalBudget),
  );
  let remainingBudget = Math.max(0, totalBudget - boundedToolName.label.length);
  const boundedDescription =
    request.description == null
      ? undefined
      : boundApprovalLabel(request.description, Math.min(MAX_DESCRIPTION_CHARS, remainingBudget));
  remainingBudget = Math.max(0, remainingBudget - (boundedDescription?.label.length ?? 0));
  const boundedTarget =
    target == null
      ? undefined
      : boundApprovalLabel(target, Math.min(MAX_TARGET_CHARS, remainingBudget));
  remainingBudget = Math.max(0, remainingBudget - (boundedTarget?.label.length ?? 0));
  const boundedBody = boundPreview(rawBody, remainingBudget);
  return {
    kind,
    toolName: boundedToolName.label,
    description: boundedDescription?.label,
    target: boundedTarget?.label,
    body: boundedBody.body,
    truncated:
      boundedBody.truncated ||
      boundedTarget?.truncated === true ||
      boundedDescription?.truncated === true ||
      boundedToolName.truncated,
  };
}

/** Keep a large approval batch from multiplying per-action preview work in the composer. */
export function buildApprovalPreviews(requests: Agents.ToolApprovalRequest[]): ApprovalPreview[] {
  let remainingChars = MAX_BATCH_PREVIEW_CHARS;
  return requests.map((request) => {
    const preview = buildApprovalPreview(request, Math.min(MAX_PREVIEW_CHARS, remainingChars));
    remainingChars = Math.max(
      0,
      remainingChars -
        preview.body.length -
        preview.toolName.length -
        (preview.description?.length ?? 0) -
        (preview.target?.length ?? 0),
    );
    return preview;
  });
}
