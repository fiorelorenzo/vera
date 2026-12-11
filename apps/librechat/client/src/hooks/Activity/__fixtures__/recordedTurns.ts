import { ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { IDLE_ACTIVITY, BROWSER_BUSY_MS, reduceActivity } from '../activityModel';
import type { ActivityFeed, ActivityInputs, ActivityState } from '../activityModel';

/**
 * The recorded turns below are lists of the events the chat stream carries (`on_run_step`, `on_reasoning_delta`,
 * `on_message_delta`, `on_run_step_completed`, a pending action, `final`, `error`), each with the time it arrived and, when the
 * live browser service said something at that moment, its feed. A tiny fold builds the message content from them the way
 * the stream handler does (a tool call part with its result once it completes, a text part growing); the model then reads
 * that content, exactly as it does in the app.
 */
export type Recorded =
  | { at: number; event: 'submit' }
  | { at: number; event: 'on_reasoning_delta'; text: string }
  | { at: number; event: 'on_message_delta'; text: string }
  | { at: number; event: 'on_run_step'; id: string; name: string; server?: string }
  | { at: number; event: 'on_run_step_completed'; id: string; output: string }
  | {
      at: number;
      event: 'on_pending_action';
      request: { id: string; name: string } | null;
      kind?: 'tool_approval' | 'ask_user_question';
    }
  | { at: number; event: 'final' }
  | { at: number; event: 'error' }
  | { at: number; event: 'feed'; feed: ActivityFeed | null }
  | { at: number; event: 'tick' };

export function pending(
  request: { id: string; name: string } | null,
  kind: 'tool_approval' | 'ask_user_question' = 'tool_approval',
): Agents.PendingAction | null {
  if (request == null) {
    return null;
  }
  return {
    actionId: 'action-1',
    streamId: 'stream-1',
    createdAt: 0,
    payload:
      kind === 'tool_approval'
        ? {
            type: 'tool_approval',
            action_requests: [{ name: request.name, arguments: {}, tool_call_id: request.id }],
            review_configs: [
              { tool_call_id: request.id, allowed_decisions: ['approve', 'reject'] },
            ],
          }
        : ({ type: 'ask_user_question' } as unknown as Agents.PendingAction['payload']),
  } as Agents.PendingAction;
}

/** The activity after each event, with consecutive repeats folded: the sequence a person would have seen. */
export function replay(events: Recorded[], extra: Partial<ActivityInputs> = {}) {
  let state: ActivityState = IDLE_ACTIVITY;
  const parts: TMessageContentParts[] = [];
  let submitting = false;
  let failed = false;
  let action: Agents.PendingAction | null = null;
  let feed: ActivityFeed | null = null;
  const seen: string[] = [];
  const states: ActivityState[] = [];
  const steps: Array<{ at: number; state: ActivityState }> = [];
  const label = (s: ActivityState) => {
    const a = s.activity;
    switch (a.kind) {
      case 'tool':
        return `tool:${a.connector}/${a.tool}`;
      case 'browser':
        return `browser:${a.profile}:${a.by}`;
      case 'waiting':
        return `waiting:${a.on}${a.profile ? `:${a.profile}` : ''}`;
      case 'tasks':
        return `tasks:${a.count}`;
      default:
        return a.kind;
    }
  };
  for (const e of events) {
    switch (e.event) {
      case 'submit':
        parts.length = 0;
        submitting = true;
        failed = false;
        break;
      case 'on_reasoning_delta':
        parts.push({ type: ContentTypes.THINK, think: e.text });
        break;
      case 'on_message_delta': {
        const last = parts[parts.length - 1];
        if (last?.type === ContentTypes.TEXT && typeof last.text === 'string') {
          last.text += e.text;
        } else {
          parts.push({ type: ContentTypes.TEXT, text: e.text });
        }
        break;
      }
      case 'on_run_step':
        parts.push({
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: e.id,
            name: e.name,
            args: '{}',
            progress: 0.1,
            ...(e.server ? { mcpServerName: e.server } : {}),
          },
        } as TMessageContentParts);
        break;
      case 'on_run_step_completed': {
        const part = parts.find(
          (p) => p.type === ContentTypes.TOOL_CALL && p.tool_call.id === e.id,
        );
        if (part?.type === ContentTypes.TOOL_CALL) {
          Object.assign(part.tool_call, { output: e.output, progress: 1 });
        }
        break;
      }
      case 'on_pending_action':
        action = pending(e.request, e.kind);
        break;
      case 'feed':
        feed = e.feed;
        break;
      case 'final':
        submitting = false;
        break;
      case 'error':
        submitting = false;
        failed = true;
        break;
      default:
        break;
    }
    state = reduceActivity(state, {
      submitting,
      parts: [...parts],
      failed,
      pendingAction: action,
      asks: [],
      runs: [],
      feed,
      now: e.at,
      ...extra,
    });
    states.push(state);
    steps.push({ at: e.at, state });
    const name = label(state);
    if (seen[seen.length - 1] !== name) {
      seen.push(name);
    }
  }
  return { seen, states, steps, state };
}

export const profile = (changedAt: number | null, extra: Record<string, unknown> = {}) => ({
  name: 'browser',
  running: true,
  handoff: false,
  handoffBy: null,
  changedAt,
  ...extra,
});

const feed = (changedAt: number, at: number): ActivityFeed => ({
  at,
  receivedAt: at,
  profiles: [profile(changedAt)],
});

/** The five recorded turns, by name: the activity suite asserts the activity each yields, the face suite the expression. */
export const TURNS = {
  plain: [
    { at: 0, event: 'submit' },
    { at: 10, event: 'on_reasoning_delta', text: 'The question is simple.' },
    { at: 20, event: 'on_message_delta', text: 'Hel' },
    { at: 30, event: 'on_message_delta', text: 'lo.' },
    { at: 40, event: 'final' },
  ],
  tool: [
    { at: 0, event: 'submit' },
    {
      at: 10,
      event: 'on_run_step',
      id: 'call-1',
      name: 'search_mcp_websearch',
      server: 'websearch',
    },
    { at: 20, event: 'on_run_step_completed', id: 'call-1', output: 'three results' },
    { at: 30, event: 'on_message_delta', text: 'Found it.' },
    { at: 40, event: 'final' },
  ],
  browser: [
    { at: 0, event: 'submit' },
    {
      at: 10,
      event: 'on_run_step',
      id: 'call-1',
      name: 'navigate_page_mcp_browser',
      server: 'browser',
    },
    { at: 500, event: 'feed', feed: feed(480, 500) },
    {
      at: 900,
      event: 'on_run_step_completed',
      id: 'call-1',
      output: '## Pages\n1: Inbox (https://mail.example.com/) [selected]',
    },
    { at: 1000, event: 'on_message_delta', text: 'Opened the mail.' },
    { at: 1100, event: 'final' },
    { at: 1100 + BROWSER_BUSY_MS + 100, event: 'tick' },
  ],
  approval: [
    { at: 0, event: 'submit' },
    { at: 10, event: 'on_run_step', id: 'call-2', name: 'click_mcp_browser', server: 'browser' },
    { at: 20, event: 'on_pending_action', request: { id: 'call-2', name: 'click_mcp_browser' } },
    { at: 5000, event: 'on_pending_action', request: null },
    { at: 5100, event: 'on_run_step_completed', id: 'call-2', output: 'clicked' },
    { at: 5200, event: 'on_message_delta', text: 'Sent.' },
    { at: 5300, event: 'final' },
  ],
  failure: [
    { at: 0, event: 'submit' },
    { at: 10, event: 'on_run_step', id: 'call-3', name: 'read_mcp_notion', server: 'notion' },
    {
      at: 20,
      event: 'on_run_step_completed',
      id: 'call-3',
      output: 'Error: the page was not found',
    },
    { at: 30, event: 'error' },
    { at: 40, event: 'submit' },
    { at: 50, event: 'on_message_delta', text: 'Trying again.' },
    { at: 60, event: 'final' },
  ],
} satisfies Record<string, Recorded[]>;
