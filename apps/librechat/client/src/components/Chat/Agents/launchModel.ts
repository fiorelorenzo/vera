/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * What the launch card (LOR-713) shows, decided without drawing anything: the seed the start tool's `structuredContent`
 * gives (or, for a message saved before the head carried it, the identifier its text names), and how the run's own live
 * state takes over from it. Pure, so the card's states are testable without a render.
 */
import type { TenantRun, TenantRunKind, TenantRunStatus } from '~/hooks/useTenantRuns';
import { cleanText, isRecord } from '~/components/Chat/Messages/Content/ToolResultCards/safe';
import type { AgentState, RunCost } from './agentModel';
import { runCost, runTitle, stateOfRaw } from './agentModel';

/** The tools that start a coding agent, as mounted (`<tool>_mcp_<server>`). LibreChat drops a tool name's prefix when it
 *  equals the server's name, so `dispatch_issue`, `dispatch_repo_task` and `dispatch_research` arrive as `issue_mcp_dispatch`,
 *  `repo_task_mcp_dispatch` and `research_mcp_dispatch` (measured 2026-10-22: the card never drew on the live head while the
 *  old pattern wanted the full names); both spellings are accepted, on the dispatch server only. */
export const AGENT_START_TOOL = /^(?:dispatch_)?(?:issue|repo_task|research)_mcp_dispatch$/;

/** The attachment type the fork gives a tool result's `structuredContent` (`Tools.structured_content`). */
export const STRUCTURED_ATTACHMENT = 'structured_content';

/** The shape the run routes accept for a run identifier: nothing else reaches a lookup or an address. */
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const LINE_MAX = 140;

/** What a start tool said about the run it started: `{ runId, identifier, kind, title, repo, branch, state,
 * conversationId }`. Every field but the identifier may be missing. */
export interface LaunchSeed {
  identifier: string;
  /** `issue`, `task` or `research`; null when the start did not say. */
  kind: TenantRunKind | null;
  title: string | null;
  repo: string | null;
  branch: string | null;
  /** The dispatch layer's own state at the start: `starting`. */
  state: string | null;
  conversationId: string | null;
}

const text = (value: unknown, max: number): string | null => {
  const clean = cleanText(value, max);
  return clean === '' ? null : clean;
};

/** The kind of assignment a start tool's mounted name stands for, for a start whose result did not say (`research_mcp_dispatch`
 * is a research, the other two are work on a repo). */
export const kindOfStartTool = (name: string | undefined): TenantRunKind | null =>
  name != null && /^(?:dispatch_)?research_mcp_dispatch$/.test(name) ? 'research' : null;

/** The seed a `structuredContent` object gives, or null when it does not name a run. */
export function seedFromStructured(value: unknown): LaunchSeed | null {
  if (!isRecord(value) || typeof value.identifier !== 'string' || !RUN_ID.test(value.identifier)) {
    return null;
  }
  return {
    identifier: value.identifier,
    kind:
      value.kind === 'issue' || value.kind === 'task' || value.kind === 'research'
        ? value.kind
        : null,
    title: text(value.title, 160),
    repo: text(value.repo, 64),
    branch: text(value.branch, 96),
    state: text(value.state, 32),
    conversationId: text(value.conversationId, 64),
  };
}

/** The seed a start tool's text gives: JSON with the identifier and branch. What a message saved
 * before the head carried `structuredContent` has; the rest comes from the run's own list. */
export function seedFromOutput(output: unknown): LaunchSeed | null {
  if (typeof output !== 'string' || output.length === 0 || output.length > 20_000) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(output);
    if (!isRecord(parsed)) {
      return null;
    }
    return seedFromStructured({
      identifier: parsed.identifier,
      branch: parsed.branch,
    });
  } catch {
    return null;
  }
}

/** Markdown to plain text: heading, list and quote marks, emphasis, inline code ticks and link syntax go. */
function plain(raw: string): string {
  return raw
    .replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)(\S(?:.*?\S)?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .trim();
}

/** The first line of a finished run's report: a heading mark and a list bullet cut, bounded. */
export function reportLine(report: string | null | undefined): string | null {
  if (report == null) {
    return null;
  }
  for (const raw of report.slice(0, 4000).split('\n')) {
    const line = plain(raw);
    if (line !== '') {
      return text(line, LINE_MAX);
    }
  }
  return null;
}

/** A line of the card that says what the agent is doing now, as a locale key and its argument. */
export interface CardLine {
  key:
    | 'com_ui_agents_card_line_starting'
    | 'com_ui_agents_card_line_working'
    | 'com_ui_agents_card_line_question'
    | 'com_ui_agents_card_line_question_blank'
    | 'com_ui_agents_card_line_plan_blank'
    | 'com_ui_agents_card_line_permission'
    | 'com_ui_agents_card_line_permission_blank'
    | 'com_ui_agents_card_line_finished'
    | 'com_ui_agents_card_line_finished_plain'
    | 'com_ui_agents_card_line_finished_research'
    | 'com_ui_agents_card_line_failed'
    | 'com_ui_agents_card_line_stopped'
    | 'com_ui_agents_card_gone_line';
  arg?: string;
}

export interface CardView {
  identifier: string;
  /** What kind of assignment it is: a research has no repo, no branch and no pull request. */
  kind: TenantRunKind;
  state: AgentState;
  title: string;
  repo: string | null;
  branch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  line: CardLine;
  /** The transcript can be opened: the run is in this conversation's list. */
  canOpen: boolean;
  /** Where the state and the line come from: the tool's own result, or the run's live state. */
  source: 'seed' | 'live';
  /** What the agent reports it cost, live or final; null while the card knows no run record (LOR-724). */
  cost: RunCost | null;
}

const LINE_OF: Record<TenantRunStatus, (run: TenantRun) => CardLine> = {
  running: () => ({ key: 'com_ui_agents_card_line_working' }),
  // A wait with no text of its own has its own sentence: the one with the question in it would end on a bare colon, and where a colon goes
  // is the language's to say, so no string is ever trimmed.
  waiting: (run) => {
    const kind = run.waitingOn?.kind;
    const permission = kind === 'gate' || kind === 'handoff' || kind === 'password';
    // The agent's plan and its own question say what they are in the panel; the card names the wait, with no text of the agent's to quote.
    if (kind === 'plan') {
      return { key: 'com_ui_agents_card_line_plan_blank' };
    }
    if (kind === 'ask') {
      return { key: 'com_ui_agents_card_line_question_blank' };
    }
    const question = text(run.waitingOn?.question, LINE_MAX);
    if (question == null) {
      return {
        key: permission
          ? 'com_ui_agents_card_line_permission_blank'
          : 'com_ui_agents_card_line_question_blank',
      };
    }
    return {
      key: permission ? 'com_ui_agents_card_line_permission' : 'com_ui_agents_card_line_question',
      arg: question,
    };
  },
  finished: (run) => {
    const line = reportLine(run.report);
    if (line != null) {
      return { key: 'com_ui_agents_card_line_finished', arg: line };
    }
    return {
      key:
        run.kind === 'research'
          ? 'com_ui_agents_card_line_finished_research'
          : 'com_ui_agents_card_line_finished_plain',
    };
  },
  failed: () => ({ key: 'com_ui_agents_card_line_failed' }),
  stopped: () => ({ key: 'com_ui_agents_card_line_stopped' }),
};

/**
 * The card for one start. `run` is the run as this conversation's list has it (live state), `listSettled` says the
 * list answered and is not refetching. From the start tool's result on, the card shows the seed; the moment the list
 * has the run it shows that; a run the settled list no longer has (reaped) reads as closed and offers no transcript.
 */
export function cardView(
  seed: LaunchSeed,
  run: TenantRun | null,
  listSettled: boolean,
  /** The kind the start tool's own name gives, for a result that did not say. */
  startKind: TenantRunKind | null = null,
): CardView {
  const kind: TenantRunKind = run?.kind ?? seed.kind ?? startKind ?? 'issue';
  // A research works on no repo: whatever a record says, there is no repo or branch line to draw.
  const onRepo = kind !== 'research';
  const title = seed.title ?? (run != null ? text(runTitle(run), 160) : null) ?? seed.identifier;
  if (run != null) {
    return {
      identifier: seed.identifier,
      kind,
      state: run.status,
      title,
      repo: onRepo ? (run.repo ?? seed.repo) : null,
      branch: onRepo ? (run.branch ?? seed.branch) : null,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      line: LINE_OF[run.status](run),
      canOpen: true,
      source: 'live',
      cost: runCost(run),
    };
  }
  if (listSettled) {
    return {
      identifier: seed.identifier,
      kind,
      state: 'closed',
      title,
      repo: onRepo ? seed.repo : null,
      branch: onRepo ? seed.branch : null,
      startedAt: null,
      endedAt: null,
      line: { key: 'com_ui_agents_card_gone_line' },
      canOpen: false,
      source: 'seed',
      cost: null,
    };
  }
  return {
    identifier: seed.identifier,
    kind,
    state: stateOfRaw(seed.state),
    title,
    repo: onRepo ? seed.repo : null,
    branch: onRepo ? seed.branch : null,
    startedAt: null,
    endedAt: null,
    line:
      seed.state == null || seed.state === 'starting'
        ? { key: 'com_ui_agents_card_line_starting' }
        : { key: 'com_ui_agents_card_line_working' },
    canOpen: false,
    source: 'seed',
    cost: null,
  };
}
