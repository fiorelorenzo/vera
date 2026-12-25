/**
 * TENANT-ONLY. The calls of the code reader (`repo_tree`, `repo_search`, `repo_read`, `repo_history`, server `code-reader`), read in the
 * app: the sentence a step's row says, from its arguments, and the links of the `path:line` an answer cites.
 *
 * A link is built from what the code reader says of a call and from nothing else: the line `owner/name@<commit>` it opens a repository
 * with and the `== path` lines under it. Every line of an answer that comes from the repository is behind a line number, a commit id,
 * an indent, a diff mark or `>` (`src/services/code-reader/tools.mjs`), so neither a repository's text nor the model's can make one.
 */
import type { TranslationKeys } from '~/hooks';

export const CODE_READER_SERVER = 'code-reader';
const CALL_SUFFIX = `_mcp_${CODE_READER_SERVER}`;

export const isCodeReaderCall = (name: string | undefined): boolean =>
  name?.endsWith(CALL_SUFFIX) === true;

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

/** What a call of the code reader did, in words, or undefined for another tool or arguments still arriving. */
export function codeCallSentence(
  tool: string,
  server: string | undefined,
  args: unknown,
  localize: Localize,
): string | undefined {
  if (server !== CODE_READER_SERVER) {
    return undefined;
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
    default:
      return undefined;
  }
}

export type CodeFile = { repository: string; commit: string };

const OPENING = /^([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)@([0-9a-f]{40})(?: \(|$)/;
const FILE = /^== (.+?)(?: {2}\[[^\]]*\])?$/;

/**
 * The files the calls of an answer showed, by path: in which repository, at which commit. A path read twice is the last reading's;
 * the same path in two repositories is told apart by `owner/name:path`.
 */
export function codeFiles(outputs: readonly string[]): Map<string, CodeFile> {
  const files = new Map<string, CodeFile>();
  for (const output of outputs) {
    let at: CodeFile | undefined;
    for (const line of output.split('\n')) {
      const opening = OPENING.exec(line);
      if (opening) {
        at = { repository: opening[1], commit: opening[2] };
        continue;
      }
      const path = at === undefined ? undefined : FILE.exec(line)?.[1];
      if (at === undefined || path === undefined || path.endsWith('/') || path === '.') {
        continue;
      }
      files.delete(path);
      files.set(path, at);
      files.set(`${at.repository}:${path}`, at);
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
  const inside = path.startsWith(`${found.repository}:`)
    ? path.slice(found.repository.length + 1)
    : path;
  const encoded = inside.split('/').map(encodeURIComponent).join('/');
  const plain = RENDERED.test(inside) ? '?plain=1' : '';
  const range = to === undefined ? `#L${from}` : `#L${from}-L${to}`;
  return `https://github.com/${found.repository}/blob/${found.commit}/${encoded}${plain}${range}`;
}
