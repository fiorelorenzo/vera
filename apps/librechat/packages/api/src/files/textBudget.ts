/**
 * Product patch (docs/develop/head/tool-files.md, "A text file longer than the conversation takes"): the extracted text a turn may carry is a
 * budget (`fileContextCharLimit`), shared between its files. A file that does not fit is not an error: the model reads its name, size,
 * id and first lines in place of its text, and the message goes through, on this turn and on every later one that resends it.
 */
import { Constants, mergeFileConfig } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';

/** What is kept of a text too large to be stored whole: enough to show its first lines on every later turn. */
export const STORED_TEXT_HEAD_CHARS = 8_000;

const PREVIEW_CHARS = 2_000;
/** The first lines of all the files that do not fit share this much: past it, a file is named without them. */
const PREVIEWS_TOTAL_CHARS = 8_000;
const PREVIEW_LINE_CHARS = 400;
/** The header and a handful of rows of a table. */
const TABLE_LINES = 6;
const TEXT_LINES = 20;
/** The most a file of the workspace can be (`MAX_FILE_REF_BYTES`, `api/server/services/mcpWorkspaceFiles.js`). */
const MAX_WORKSPACE_FILE_BYTES = 25 * 1024 * 1024;

export interface BudgetFile {
  file_id?: string;
  filename?: string;
  type?: string;
  bytes?: number;
  text?: string;
  source?: string;
  llmDeliveryPath?: string;
  /** `textPartial`: only the head of the extracted text was stored, the whole being over the storage limit. */
  metadata?: { textPartial?: boolean } | null;
}

interface TextBudget {
  used: number;
  /** By `file_id`: whether the turn carries the file's whole text. Decided once, so one file is charged once and read the same way everywhere. */
  whole: Map<string, boolean>;
  /** By `file_id`: how many characters of first lines a file that does not fit may show. */
  lines: Map<string, number>;
  linesUsed: number;
  /** Files admitted whole whose text the per-file token limit then cut. */
  cut: Set<string>;
}

const budgets = new WeakMap<object, TextBudget>();

const newBudget = (): TextBudget => ({
  used: 0,
  whole: new Map(),
  lines: new Map(),
  linesUsed: 0,
  cut: new Set(),
});

export interface FileAdmission {
  whole: boolean;
  /** For a file that does not fit: the most its first lines may take. */
  previewChars: number;
}

function budgetFor(req: ServerRequest | undefined): TextBudget {
  if (!req) {
    return newBudget();
  }
  let budget = budgets.get(req);
  if (!budget) {
    budget = newBudget();
    budgets.set(req, budget);
  }
  return budget;
}

/** Whether the file's text is sent inline at all. */
export function isTextDelivered(file: BudgetFile): boolean {
  if (file.llmDeliveryPath === 'none' || !file.text) {
    return false;
  }
  return file.llmDeliveryPath === 'text' || file.source === 'text';
}

/**
 * Charges the files to the turn's budget in the order given and returns, for each, whether it goes in whole and, when it does not, how
 * much of its first lines. A file already decided keeps its answer, so the caller that knows the turn's order goes first: this message's
 * files, then the agent's context, then the resent ones from the newest. Synchronous on purpose.
 */
export function admitFileTexts(
  req: ServerRequest | undefined,
  files: readonly BudgetFile[],
): FileAdmission[] {
  const budget = budgetFor(req);
  const limit = mergeFileConfig(req?.config?.fileConfig).fileContextCharLimit;

  return files.map((file) => {
    if (!isTextDelivered(file)) {
      return { whole: true, previewChars: 0 };
    }
    const decided = file.file_id == null ? undefined : budget.whole.get(file.file_id);
    if (decided != null) {
      return { whole: decided, previewChars: budget.lines.get(file.file_id as string) ?? 0 };
    }
    const length = file.text?.length ?? 0;
    const fits = !limit || limit <= 0 || budget.used + length <= limit;
    const whole = file.metadata?.textPartial !== true && fits;
    const previewChars = whole
      ? 0
      : Math.min(PREVIEW_CHARS, PREVIEWS_TOTAL_CHARS - budget.linesUsed, length);
    if (whole) {
      budget.used += length;
    }
    budget.linesUsed += previewChars;
    if (file.file_id != null) {
      budget.whole.set(file.file_id, whole);
      budget.lines.set(file.file_id, previewChars);
    }
    return { whole, previewChars };
  });
}

/** Marks the files of a message that this turn showed only in part, for the note on their chip. */
export function markFilesReadInPart<T extends { file_id?: string }>(
  req: ServerRequest,
  files: T[],
): Array<T & { readInPart?: boolean }> {
  const budget = budgets.get(req);
  return files.map((file) =>
    file.file_id != null &&
    (budget?.whole.get(file.file_id) === false || budget?.cut.has(file.file_id))
      ? { ...file, readInPart: true }
      : file,
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function firstLines(file: BudgetFile, chars: number): string {
  const text = file.text ?? '';
  const head = text.slice(0, chars);
  const isTable =
    /csv|tab-separated/.test(file.type ?? '') || /\.(csv|tsv)$/i.test(file.filename ?? '');
  const lines = head.split('\n');
  /* The last line of a cut head is half a row. */
  if (text.length > head.length && lines.length > 1) {
    lines.pop();
  }
  return lines
    .slice(0, isTable ? TABLE_LINES : TEXT_LINES)
    .map((line) => line.slice(0, PREVIEW_LINE_CHARS))
    .join('\n');
}

function fileFacts(file: BudgetFile): string {
  const bytes = file.bytes ?? 0;
  return [file.type, bytes > 0 ? formatSize(bytes) : null, `file_id: ${file.file_id}`]
    .filter(Boolean)
    .join(', ');
}

/** What the model can do about the part it was not shown. */
function readTheRest(file: BudgetFile, hasWorkspace: boolean): string {
  if (!hasWorkspace) {
    return 'You cannot open the rest from here: answer only from what is shown, say so, and ask for the part that matters.';
  }
  if ((file.bytes ?? 0) > MAX_WORKSPACE_FILE_BYTES) {
    return 'It is over the 25 MB a workspace file can be, so you cannot open the rest: say so, and ask for a smaller file or the part that matters.';
  }
  return 'To work on the whole of it, save it into your workspace folder with `workspace_save_attachment` and process it there with `workspace_run` (look for the tools with `tool_search` when they are not loaded); do not draw conclusions about the whole file from what is shown.';
}

/** What the model reads in place of the text of a file that does not fit. */
export function fileTextPreview(
  file: BudgetFile,
  hasWorkspace: boolean,
  previewChars: number,
): string {
  const news = `This file is too long to be read here in full (${fileFacts(file)}).`;
  const shown =
    previewChars > 0
      ? `[${news} Only its first lines follow.]\n${firstLines(file, previewChars)}`
      : `[${news} None of it is shown here.]`;
  return `${shown}\n[${readTheRest(file, hasWorkspace)}]`;
}

/**
 * What follows a text the per-file token limit cut: the same news for the model, and the file is remembered for the note on its chip.
 */
export function cutFileNote(
  req: ServerRequest | undefined,
  file: BudgetFile,
  hasWorkspace: boolean,
): string {
  if (file.file_id != null) {
    budgetFor(req).cut.add(file.file_id);
  }
  return `[This file is too long to be read here in full (${fileFacts(file)}). Only its beginning is above.]\n[${readTheRest(file, hasWorkspace)}]`;
}

/** An agent as much as this needs of it: the names of its tools, however the run holds them. */
export interface ToolHolder {
  tools?: ReadonlyArray<unknown>;
  toolDefinitions?: ReadonlyArray<{ name?: string }>;
  toolRegistry?: ReadonlyMap<string, unknown>;
}

/** The workspace server's save tool (LibreChat drops a prefix equal to the server's name), or the whole server mounted. */
const WORKSPACE_TOOLS = [
  `save_attachment${Constants.mcp_delimiter}workspace`,
  `workspace_save_attachment${Constants.mcp_delimiter}workspace`,
  `${Constants.mcp_all}${Constants.mcp_delimiter}workspace`,
];

export function hasWorkspaceTools(agent: ToolHolder | null | undefined): boolean {
  return WORKSPACE_TOOLS.some(
    (name) =>
      agent?.tools?.includes(name) === true ||
      agent?.toolRegistry?.has(name) === true ||
      agent?.toolDefinitions?.some((definition) => definition.name === name) === true,
  );
}
