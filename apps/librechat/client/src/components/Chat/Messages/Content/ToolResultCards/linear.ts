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

function priorityOf(value: unknown): LinearPriority | undefined {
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

/** The JSON of a result: the whole text, or the fenced block after the lines `ListIssues` may put before it. */
function jsonOf(text: string | null): string | null {
  const fenced = text == null ? null : /```json\s*([\s\S]*?)```/.exec(text);
  return fenced ? fenced[1].trim() : text;
}

/**
 * Reads a Linear issue list: a JSON object `{ issues: [...], hasNextPage, cursor }`, or `{ issues, totalCount }`.
 * Fails closed: anything else, an empty list, or a drawn row without an issue id and a title
 * yields `null` and the raw output shows as before. Only the rows that will be drawn are read.
 */
export function parseLinearIssues(output: unknown): LinearCardData | null {
  const text = jsonOf(extractResultText(output));
  if (text == null || !text.startsWith('{')) {
    return null;
  }
  const parsed = parseJson(text);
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
      (typeof parsed.totalCount === 'number' && parsed.totalCount > parsed.issues.length),
  };
}
