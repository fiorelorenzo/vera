/**
 * TENANT-ONLY. The calls of the code reader (`repo_tree`, `repo_search`, `repo_read`, `repo_history`, `repo_check`, server `code-reader`),
 * read in the app: the sentence a step's row says, from its arguments (and, for a check, from how it ended), the output of a check and
 * the links of the `path:line` an answer cites.
 *
 * A link is built from the structured content of a call's result and from no text: `{ code: [{ repository, commit, paths }] }`, which
 * the code reader alone writes (`src/services/code-reader/tools.mjs`). Neither a repository's words nor the model's are read for one.
 */
import {
  Tools,
  ContentTypes,
  CODE_NOT_SHARED,
  CODE_READER_SERVER,
  isCodeReaderCall,
} from 'librechat-data-provider';
import type { TAttachment, TMessageContentParts } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

type Localize = (key: TranslationKeys, values?: Record<string, string | number>) => string;

/** A read's `path`, `path:40` or `path:40-90`. */
const SPEC = /^(.*?)(?::(\d+)(-(\d*))?)?$/s;

function argsOf(args: unknown): Record<string, unknown> | undefined {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

function readSentence(files: unknown, localize: Localize): string | undefined {
  if (!Array.isArray(files) || typeof files[0] !== 'string' || files[0] === '') {
    return undefined;
  }
  const [, path, from, dash, to] = SPEC.exec(files[0]) ?? [];
  let said: string;
  if (from === undefined) {
    said = localize('com_ui_repo_read', { 0: path });
  } else if (dash === undefined || to === '') {
    said = localize('com_ui_repo_read_from', { 0: path, 1: from });
  } else {
    said = localize('com_ui_repo_read_lines', { 0: path, 1: from, 2: to });
  }
  return files.length === 1
    ? said
    : localize('com_ui_repo_read_more', { 0: said, count: files.length - 1 });
}

function historySentence(args: Record<string, unknown>, localize: Localize): string {
  const path = textOf(args.path);
  const commit = textOf(args.commit);
  const lines = textOf(args.lines);
  if (typeof args.pull === 'number') {
    return localize('com_ui_repo_pull', { 0: args.pull });
  }
  if (path !== undefined && lines !== undefined) {
    return localize('com_ui_repo_blame', { 0: path, 1: lines });
  }
  if (commit !== undefined) {
    return localize('com_ui_repo_commit', { 0: commit.slice(0, 7) });
  }
  return path === undefined
    ? localize('com_ui_repo_log')
    : localize('com_ui_repo_history', { 0: path });
}

export type CodeCheck = {
  command: string;
  repository: string;
  commit: string;
  outcome: 'passed' | 'failed' | 'blocked';
  /** Why there is no verdict, for `blocked`, or what a pass was short of; `detail` names the files or hosts. */
  reason?: { kind: string; program?: string; detail?: string };
  at: string;
  seconds: number;
  /** The end of what the run printed. */
  tail: string;
};

const isCheck = (value: unknown): value is CodeCheck =>
  value != null &&
  typeof value === 'object' &&
  'command' in value &&
  typeof value.command === 'string' &&
  'repository' in value &&
  typeof value.repository === 'string' &&
  'commit' in value &&
  typeof value.commit === 'string' &&
  'tail' in value &&
  typeof value.tail === 'string' &&
  'at' in value &&
  typeof value.at === 'string' &&
  'seconds' in value &&
  typeof value.seconds === 'number' &&
  'outcome' in value &&
  (value.outcome === 'passed' || value.outcome === 'failed' || value.outcome === 'blocked');

/**
 * What a `repo_check` call answered, from its structured content, when the head says the code reader's own tool wrote it
 * (`attachment.toolName`): a server somebody else runs cannot draw a check that never ran.
 */
export function codeCheck(attachment: TAttachment | undefined): CodeCheck | undefined {
  if (attachment?.type !== Tools.structured_content) {
    return undefined;
  }
  if (!('toolName' in attachment) || !isCodeReaderCall(attachment.toolName)) {
    return undefined;
  }
  const data: unknown = attachment[Tools.structured_content];
  if (data == null || typeof data !== 'object' || !('check' in data)) {
    return undefined;
  }
  return isCheck(data.check) ? data.check : undefined;
}

/** Short, so that how it ended still shows on a phone's row; the whole command is under it. */
const COMMAND_CHARS = 20;

const CHECK_SENTENCES = {
  passed: 'com_ui_repo_check_passed',
  failed: 'com_ui_repo_check_failed',
  blocked: 'com_ui_repo_check_blocked',
} as const;

/** A pass of a run that was short of something says so on the row itself, before the command, where a narrow screen cannot cut it off. */
const SHORT_PASSES = {
  copy: 'com_ui_repo_check_passed_copy',
  network: 'com_ui_repo_check_passed_network',
} as const;

function checkSentence(
  args: Record<string, unknown>,
  attachments: ReadonlyArray<TAttachment | undefined> | undefined,
  localize: Localize,
): string | undefined {
  const command = textOf(args.command)?.trim().replace(/\s+/g, ' ');
  if (command === undefined) {
    return undefined;
  }
  const said = command.length > COMMAND_CHARS ? `${command.slice(0, COMMAND_CHARS - 1)}…` : command;
  const check = attachments?.map(codeCheck).find((each) => each !== undefined);
  if (check === undefined) {
    return localize('com_ui_repo_check', { 0: said });
  }
  const short =
    check.outcome === 'passed'
      ? SHORT_PASSES[check.reason?.kind as keyof typeof SHORT_PASSES]
      : undefined;
  return localize(short ?? CHECK_SENTENCES[check.outcome], { 0: said });
}

/** What a call of the code reader did, in words, or undefined for another tool or arguments still arriving. */
export function codeCallSentence(
  tool: string,
  server: string | undefined,
  args: unknown,
  localize: Localize,
  attachments?: ReadonlyArray<TAttachment | undefined>,
): string | undefined {
  if (server !== CODE_READER_SERVER) {
    return undefined;
  }
  if (args === CODE_NOT_SHARED) {
    return localize('com_ui_repo_not_shared');
  }
  const values = argsOf(args);
  if (values === undefined) {
    return undefined;
  }
  switch (tool) {
    case 'repo_tree': {
      const path = textOf(values.path);
      return path === undefined
        ? localize('com_ui_repo_tree')
        : localize('com_ui_repo_tree_of', { 0: path });
    }
    case 'repo_search': {
      const name = textOf(values.name);
      const query = textOf(values.query);
      const path = textOf(values.path);
      if (name !== undefined) {
        return localize('com_ui_repo_usages', { 0: name });
      }
      if (query === undefined) {
        return undefined;
      }
      return path === undefined
        ? localize('com_ui_repo_search', { 0: query })
        : localize('com_ui_repo_search_in', { 0: query, 1: path });
    }
    case 'repo_read':
      return readSentence(values.files, localize);
    case 'repo_history':
      return historySentence(values, localize);
    case 'repo_check':
      return checkSentence(values, attachments, localize);
    case 'repo_research': {
      const question = textOf(values.question)?.replace(/\s+/g, ' ');
      if (question === undefined) {
        return undefined;
      }
      return localize('com_ui_repo_research', {
        0: question.length > 80 ? `${question.slice(0, 80)}…` : question,
      });
    }
    default:
      return undefined;
  }
}

export type ResearchReader = {
  n: number;
  topic: string;
  repository?: string;
  state: 'reading' | 'done' | 'stopped';
  /** The reader's last action, in the shape of the call that does the same. */
  step?: { tool: string; args: Record<string, unknown> };
  points: number;
};
export type ResearchProgressState = {
  phase: 'splitting' | 'reading' | 'checking';
  readers: ResearchReader[];
};

/** The latest progress message of a `repo_research` call (`src/services/code-reader/research.mjs`), or null when it is none. */
export function researchProgress(message: string): ResearchProgressState | null {
  if (!message.startsWith('{')) {
    return null;
  }
  const values = argsOf(message);
  const phase = values?.phase;
  if (phase !== 'splitting' && phase !== 'reading' && phase !== 'checking') {
    return null;
  }
  const readers = Array.isArray(values?.readers) ? values.readers : [];
  return {
    phase,
    readers: readers.filter(
      (each: Partial<ResearchReader> | null): each is ResearchReader =>
        typeof each?.n === 'number' &&
        typeof each.topic === 'string' &&
        (each.state === 'reading' || each.state === 'done' || each.state === 'stopped') &&
        typeof each.points === 'number',
    ),
  };
}

export type CodeRead = { repository: string; commit: string; paths: string[] };
export type CodeFile = { repository: string; commit: string };

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;

/** A path that stays inside its repository once it is part of an address. */
const inside = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

function readsIn(data: unknown): CodeRead[] {
  const code = (data as { code?: unknown } | undefined)?.code;
  if (!Array.isArray(code)) {
    return [];
  }
  return code.flatMap((each: Partial<CodeRead> | null) =>
    typeof each?.repository === 'string' &&
    REPOSITORY.test(each.repository) &&
    typeof each.commit === 'string' &&
    COMMIT.test(each.commit) &&
    Array.isArray(each.paths)
      ? [{ repository: each.repository, commit: each.commit, paths: each.paths.filter(inside) }]
      : [],
  );
}

/**
 * The files the code reader's calls of one answer showed, in the calls' order: the structured content of those calls alone, told by
 * the call's own name, which the head writes.
 */
export function codeReads(
  content: Array<TMessageContentParts | undefined> | undefined,
  attachments: Array<TAttachment | undefined> | undefined,
): CodeRead[] {
  if (!attachments?.length) {
    return [];
  }
  return (content ?? []).flatMap((part) => {
    if (part?.type !== ContentTypes.TOOL_CALL) {
      return [];
    }
    const call = part[ContentTypes.TOOL_CALL] as { id?: string; name?: string } | undefined;
    if (!isCodeReaderCall(call?.name)) {
      return [];
    }
    return attachments.flatMap((attachment) =>
      attachment?.type === Tools.structured_content && attachment.toolCallId === call?.id
        ? readsIn(attachment[Tools.structured_content])
        : [],
    );
  });
}

/**
 * The files shown, by path: in which repository, at which commit. A path read twice is the last reading's; the same path in two
 * repositories is told apart by `owner/name:path`.
 */
export function codeFiles(reads: readonly CodeRead[]): Map<string, CodeFile> {
  const files = new Map<string, CodeFile>();
  for (const { repository, commit, paths } of reads) {
    for (const path of paths) {
      const at = { repository, commit };
      files.delete(path);
      files.set(path, at);
      files.set(`${repository}:${path}`, at);
    }
  }
  return files;
}

const CITATION = /^(.+?):(\d+)(?:-(\d+))?$/;
const RENDERED = /\.(md|markdown|mdx|rst|adoc|ipynb|csv|svg)$/i;

/** The address on GitHub of a cited `path:line` or `path:from-to`, when the answer read that file; else undefined. */
export function citedLineUrl(text: string, files: Map<string, CodeFile>): string | undefined {
  const [, cited, from, to] = CITATION.exec(text.trim()) ?? [];
  if (cited === undefined || files.size === 0) {
    return undefined;
  }
  let path = cited;
  let found = files.get(path);
  if (found === undefined) {
    /** The end of one path alone, as `status.ts` of `api/orders/status.ts`. */
    const ends = [...files.keys()].filter((key) => !key.includes(':') && key.endsWith(`/${cited}`));
    if (ends.length !== 1) {
      return undefined;
    }
    path = ends[0];
    found = files.get(path);
  }
  if (found === undefined) {
    return undefined;
  }
  const relative = path.startsWith(`${found.repository}:`)
    ? path.slice(found.repository.length + 1)
    : path;
  const encoded = relative.split('/').map(encodeURIComponent).join('/');
  const plain = RENDERED.test(relative) ? '?plain=1' : '';
  const range = to === undefined ? `#L${from}` : `#L${from}-L${to}`;
  return `https://github.com/${found.repository}/blob/${found.commit}/${encoded}${plain}${range}`;
}
