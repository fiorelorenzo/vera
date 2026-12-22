import {
  MAX_ROWS,
  MAX_TITLE_CHARS,
  cleanText,
  extractResultText,
  isRecord,
  parseIsoInstant,
  parseJson,
  safeHttpsUrl,
} from './safe';

/** Linear's workflow-state types; the chip colour comes from this, never from the state's name. */
export type LinearStatusType =
  | 'triage'
  | 'backlog'
  | 'unstarted'
  | 'started'
  | 'completed'
  | 'canceled'
  | 'unknown';

export type LinearPriority = 0 | 1 | 2 | 3 | 4;

const STATUS_TYPES: Record<string, true> = {
  triage: true,
  backlog: true,
  unstarted: true,
  started: true,
  completed: true,
  canceled: true,
};

export interface LinearIssueRow {
  identifier: string;
  title: string;
  /** Only set when it is an https `linear.app` issue URL. */
  url?: string;
  status?: string;
  statusType: LinearStatusType;
  /** 0 is "no priority", 1 urgent, 4 low. */
  priority?: LinearPriority;
  assignee?: string;
  labels: string[];
  labelsMore: number;
  updatedAt?: number;
}

export interface LinearCardData {
  kind: 'linear';
  rows: LinearIssueRow[];
  /** Issues in the result, drawn or not. */
  total: number;
  hasNextPage: boolean;
}

const MAX_LABELS = 4;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]{0,11}-\d{1,9}$/;

/** `ListIssues`, and the former `list_issues` and `list_my_issues`, on whichever Linear server is mounted. */
export const LINEAR_TOOL = /^(ListIssues|list_issues|list_my_issues)_mcp_linear(-.+)?$/;

function nameOf(value: unknown, max: number): string {
  if (typeof value === 'string') {
    return cleanText(value, max);
  }
  if (isRecord(value)) {
    return cleanText(value.name, max);
  }
  return '';
}

/** The priority `ListIssues` answers by name. */
const PRIORITY_NAMES: Record<string, LinearPriority> = {
  'No priority': 0,
  Urgent: 1,
  High: 2,
  Medium: 3,
  Low: 4,
};

function priorityOf(value: unknown): LinearPriority | undefined {
  if (typeof value === 'string' && Object.hasOwn(PRIORITY_NAMES, value)) {
    return PRIORITY_NAMES[value];
  }
  const raw = isRecord(value) ? value.value : value;
  return raw === 0 || raw === 1 || raw === 2 || raw === 3 || raw === 4 ? raw : undefined;
}

function parseRow(value: unknown): LinearIssueRow | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  /** `ListIssues` answers `identifier` beside a UUID `id`; the former tools answer the identifier as `id`. */
  const identifier = cleanText(value.identifier ?? value.id, 24);
  const title = cleanText(value.title, MAX_TITLE_CHARS);
  if (!IDENTIFIER.test(identifier) || title.length === 0) {
    return undefined;
  }
  const labelNames = Array.isArray(value.labels)
    ? value.labels.map((label) => nameOf(label, 32)).filter((label) => label.length > 0)
    : [];
  const statusType =
    typeof value.statusType === 'string' && Object.hasOwn(STATUS_TYPES, value.statusType)
      ? (value.statusType as LinearStatusType)
      : 'unknown';
  return {
    identifier,
    title,
    url: safeHttpsUrl(
      value.url,
      (url) =>
        url.hostname === 'linear.app' &&
        // /<workspace>/issue/<IDENTIFIER>[/<slug>]: the issue segment must be the row's own id.
        url.pathname.split('/')[2] === 'issue' &&
        url.pathname.split('/')[3]?.toLowerCase() === identifier.toLowerCase(),
    ),
    status: nameOf(value.status, 32) || undefined,
    statusType,
    priority: priorityOf(value.priority),
    assignee: nameOf(value.assignee, 40) || undefined,
    labels: labelNames.slice(0, MAX_LABELS),
    labelsMore: Math.max(0, labelNames.length - MAX_LABELS),
    updatedAt: parseIsoInstant(value.updatedAt),
  };
}

/** The JSON of a result: the whole text when it is an object, else a fenced block after the lines before it. */
function jsonOf(text: string | null): string | null {
  if (text == null || text.startsWith('{')) {
    return text;
  }
  const fenced = /```json\s*([\s\S]*?)```/.exec(text);
  return fenced ? fenced[1].trim() : text;
}

/** A line of an indented answer: a list item (`-`), or a `key:` with its value, if it has one on the line. */
const LINE = /^( *)(?:(-)(?: (.*))?|([A-Za-z_][A-Za-z0-9_]*):(?: (.*))?)$/;

type Indented = { indent: number; item: boolean; key?: string; value?: string };

function scalarOf(value: string): unknown {
  if (value === 'true' || value === 'false') {
    return value === 'true';
  }
  return value;
}

/** The block that starts at `lines[at]`, a list of items or the fields of an object, and the index after it. */
function blockOf(lines: Indented[], at: number): [unknown, number] {
  const { indent, item } = lines[at];
  const list: unknown[] = [];
  const fields: Record<string, unknown> = {};
  let next = at;
  while (next < lines.length && lines[next].indent === indent && lines[next].item === item) {
    const line = lines[next++];
    const nested = next < lines.length && lines[next].indent > indent;
    let value: unknown = line.value == null ? undefined : scalarOf(line.value);
    if (value === undefined && nested) {
      [value, next] = blockOf(lines, next);
    }
    if (item) {
      list.push(value);
    } else {
      fields[line.key as string] = value;
    }
  }
  return [item ? list : fields, next];
}

/**
 * Linear's `ListIssues` answers indented text, not JSON: `page:` with its fields, `issues:` with one `-` per issue, a field per
 * line under it. A line of any other shape (a value that runs over lines) makes the whole answer unread.
 */
function parseIndented(text: string): unknown {
  const lines: Indented[] = [];
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') {
      continue;
    }
    const match = LINE.exec(raw.trimEnd());
    if (match == null) {
      return null;
    }
    const [, space, dash, itemValue, key, fieldValue] = match;
    lines.push({ indent: space.length, item: dash != null, key, value: itemValue ?? fieldValue });
  }
  if (lines.length === 0) {
    return null;
  }
  const [value, end] = blockOf(lines, 0);
  return end === lines.length ? value : null;
}

/**
 * Reads a Linear issue list: a JSON object `{ issues: [...], hasNextPage, cursor }` or `{ issues, totalCount }`, or the
 * indented text `ListIssues` answers.
 * Fails closed: anything else, an empty list, or a drawn row without an issue id and a title
 * yields `null` and the raw output shows as before. Only the rows that will be drawn are read.
 */
export function parseLinearIssues(output: unknown): LinearCardData | null {
  const text = jsonOf(extractResultText(output));
  if (text == null) {
    return null;
  }
  const parsed = text.startsWith('{') ? parseJson(text) : parseIndented(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.issues) || parsed.issues.length === 0) {
    return null;
  }
  const rows: LinearIssueRow[] = [];
  for (const issue of parsed.issues.slice(0, MAX_ROWS)) {
    const row = parseRow(issue);
    if (row == null) {
      return null;
    }
    rows.push(row);
  }
  return {
    kind: 'linear',
    rows,
    total: parsed.issues.length,
    hasNextPage:
      parsed.hasNextPage === true ||
      (isRecord(parsed.page) && parsed.page.hasMore === true) ||
      (typeof parsed.totalCount === 'number' && parsed.totalCount > parsed.issues.length),
  };
}
