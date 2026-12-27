/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the Vera repo.
 *
 * What the assistant is doing in one conversation right now, as one value. The sources that know it are
 * scattered (the newest message's tool calls, `isSubmitting`, the pending approval, the person's open questions, the
 * live browser service's activity feed), and every surface that wants to react (the browser
 * panel opening by itself, the header's browser button, a face) used to derive it again. This is the one derivation.
 *
 * Pure: `reduceActivity(previous, inputs)` is a function of its two arguments, no clock and no I/O, so a recorded turn can
 * be replayed. A component never writes the value: `useActivitySync` is the one writer and everything else reads it.
 * The value is derived from state (the messages' content, which a reload restores too) rather than folded from stream
 * events, so a turn resumed after a reload reads the same as one watched from its start.
 *
 * A voice hands most browser work to a helper (a subagent), whose calls are not among the message's own parts: they are
 * read too (`helpers`, the live transcript of each subagent call), so a helper's step counts as this chat's own.
 *
 * Priority, highest first: waiting for the person, driving a browser, using a tool, writing or thinking (while the turn streams),
 * a browser a worker moves between turns, failed, idle. A turn that ended in an error reads `failed` until the next one starts.
 */
import { Constants, ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { resolveToolCallPhase } from '@librechat/chat';
import {
  browserServerOf,
  browserStepOf,
  isBrowserServer,
  splitMountedTool,
} from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import type { BrowserVerb } from '~/components/Chat/Messages/Content/ToolResultCards/browserSessions';
import { baselineOf, drivenByOthers } from '~/components/Chat/BrowserPanel/autoModel';
import type { TurnBaseline } from '~/components/Chat/BrowserPanel/autoModel';
import { isError } from '~/components/Chat/Messages/Content/ToolOutput/OutputRenderer';
import { isRecord } from '~/components/Chat/Messages/Content/ToolResultCards/safe';

export type WaitingOn = 'approval' | 'question' | 'handoff';

export type Activity =
  | { kind: 'idle' }
  | { kind: 'writing' }
  | { kind: 'thinking' }
  /**
   * `connector` is the MCP server the tool belongs to, `''` for a tool that is none's (a built-in one). `agent` is the other agent
   * the work is handed to by a subagent or a handoff.
   */
  | { kind: 'tool'; connector: string; tool: string; agent?: string }
  /**
   * A browser profile is being driven. `by: 'chat'` is this conversation's own call (`tool` says which), `by: 'other'` is
   * a profile the live service says moved lately while no call of the chat is running (a dispatched worker).
   */
  | { kind: 'browser'; profile: string; by: 'chat' | 'other'; tool?: string }
  | { kind: 'waiting'; on: WaitingOn; profile?: string }
  | { kind: 'failed' };

export interface ActivityState {
  /** Counts the turns this conversation has had here: it moves each time a turn starts. */
  turn: number;
  /** The turn is streaming now (`isSubmitting`). */
  submitting: boolean;
  activity: Activity;
  /**
   * Every profile that is being driven now, from the chat's own calls and from the live service's feed. A person's own
   * handoff is not a drive. The panel closes only when this is empty.
   */
  driven: readonly string[];
  /**
   * The browser profiles the newest response has called, its helpers' calls included, each once: the profiles this chat
   * drove. The live feed also reports them busy for a few seconds after the turn, which is the chat's own last move and
   * not someone else's.
   */
  touched: readonly string[];
  /**
   * The profiles a "step under way" line is drawn for, each with the kind of this chat's step, or `null` where nothing of
   * this chat is on it and it is in use all the same (another chat, a coding tool, the person). A step stays between two
   * calls, so the line does not flicker, until the turn ends, the voice answers or calls something else, or its helper
   * finishes; from then the chat's own last movement shows nothing. A profile that waits for the person, or that they hold,
   * has none.
   */
  working: Readonly<Record<string, BrowserVerb | null>>;
  /**
   * The profile this chat's turn is on now, by a call of the voice or of a helper of its, or `null` (the turn is over, the
   * voice answers, or anything waits for the person). What the head brings the browser forward for.
   */
  drives: string | null;
  /** The person's message the newest response answers: it names the turn across a reload, unlike {@link turn}. */
  request: string | null;
  /** What the feed said of the chat's own profiles when its last turn ended, so their last moves are not read as someone else's. */
  baseline: TurnBaseline;
  /** The profiles a person is asked to take over (an assistant's or a worker's handoff), kept for the panel to come forward. */
  handoffs: readonly string[];
  /** The profiles a pending browser approval is for. */
  approvals: readonly string[];
}

const NO_BASELINE: TurnBaseline = new Map();

export const IDLE_ACTIVITY: ActivityState = {
  turn: 0,
  submitting: false,
  activity: { kind: 'idle' },
  driven: [],
  touched: [],
  working: {},
  drives: null,
  request: null,
  baseline: NO_BASELINE,
  handoffs: [],
  approvals: [],
};

/** What the live service's activity feed says of one profile, as the head parsed it. */
export interface ActivityProfile {
  name: string;
  running: boolean;
  handoff: boolean;
  handoffBy: 'person' | 'other' | null;
  /** The service's clock, when the profile's tabs last moved; `null` before anything moved. */
  changedAt: number | null;
}

/** The feed's last answer and when it arrived, so a profile's age is the service's gap plus the time since. */
export interface ActivityFeed {
  at: number;
  receivedAt: number;
  /**
   * Set while the page is hidden, and until the first event after it returns: the page's clock the feed's ages are read at, so
   * a profile does not look idle only because nobody was reading the feed.
   */
  frozenAt?: number | null;
  profiles: readonly ActivityProfile[];
}

/** A profile whose tabs moved this recently is being driven: a worker navigates, clicks and types in steps well inside it. */
export const BROWSER_BUSY_MS = 6000;

export interface ActivityInputs {
  submitting: boolean;
  /** The content of the newest assistant message. */
  parts: ReadonlyArray<TMessageContentParts | undefined | null>;
  /** The newest assistant message ended in an error and nothing is streaming. */
  failed: boolean;
  pendingAction: Agents.PendingAction | null;
  /** The person's open questions: a gate or a browser's password request (`profile`). */
  asks: ReadonlyArray<{ profile: string | null }>;
  feed: ActivityFeed | null;
  /** The page's clock. */
  now: number;
  /** The live transcript of each subagent call of `parts`, by the call's index there. */
  helpers?: ReadonlyMap<number, ActivityInputs['parts']>;
  /** The id of the person's message the newest response answers. */
  request?: string | null;
}

interface RunningCall {
  connector: string;
  tool: string;
  browser: boolean;
  agent?: string;
}

/** `subagent_type` of a subagent call's arguments, which may still be streaming; `self` is a copy of the caller. */
const SUBAGENT_TYPE = /"subagent_type"\s*:\s*"([^"]+)"/;

/** The other agent a subagent call or a handoff gives the work to. */
function handedTo(call: Record<string, unknown>, name: string): string | undefined {
  if (name.startsWith(Constants.LC_TRANSFER_TO_)) {
    return name.slice(Constants.LC_TRANSFER_TO_.length);
  }
  if (name !== Constants.SUBAGENT) {
    return undefined;
  }
  const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? '');
  const type = SUBAGENT_TYPE.exec(args)?.[1];
  return type === 'self' ? undefined : type;
}

/** The newest call of the message with no result yet, or `null`. */
function runningCall(parts: ActivityInputs['parts'], submitting: boolean): RunningCall | null {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i];
    if (part == null || part.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call: unknown = part[ContentTypes.TOOL_CALL];
    if (!isRecord(call)) {
      continue;
    }
    const output = typeof call.output === 'string' ? call.output : '';
    const hasOutput = output.length > 0;
    const progress = typeof call.progress === 'number' ? call.progress : 0.1;
    const phase = resolveToolCallPhase({
      runStepStatus: call.runStepStatus as Parameters<
        typeof resolveToolCallPhase
      >[0]['runStepStatus'],
      displayProgress: hasOutput ? 1 : progress,
      reportedProgress: hasOutput ? 1 : progress,
      isSubmitting: submitting,
      hasError: hasOutput && isError(output),
    });
    if (phase !== 'running') {
      continue;
    }
    const name = typeof call.name === 'string' ? call.name : '';
    const mount = splitMountedTool(name, call.mcpServerName);
    const agent = handedTo(call, name);
    return {
      connector: mount?.server ?? '',
      tool: mount?.tool ?? name,
      browser: mount != null && isBrowserServer(mount.server),
      ...(agent != null ? { agent } : {}),
    };
  }
  return null;
}

const textOf = (part: TMessageContentParts): string => {
  if (part.type !== ContentTypes.TEXT) {
    return '';
  }
  return typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
};

/** The step the response shows for a browser profile: its newest call, or the one still running. */
interface ChatStep {
  verb: BrowserVerb;
  /** The voice, or its helper, is still on that profile. */
  held: boolean;
  /** The call has no result yet. */
  running: boolean;
  /** The call is one of a helper that still runs. */
  helper: boolean;
}

/**
 * The step of the response on each browser profile it called, in the order of the first call. A subagent call stands for
 * the calls of its transcript, the live one where the stream holds it, else the one saved on the call. On one profile a
 * call still running wins over a later one that finished.
 */
function chatSteps(
  parts: ActivityInputs['parts'],
  helpers: ActivityInputs['helpers'],
): Map<string, ChatStep> {
  const steps = new Map<string, ChatStep>();
  /** The voice went on to something else: only what is still running keeps its step. */
  const release = () => {
    for (const step of steps.values()) {
      step.held = step.running || step.helper;
    }
  };
  /** `helper` is `null` for the message's own parts, else whether the helper whose transcript this is still runs. */
  const walk = (list: ActivityInputs['parts'], helper: boolean | null) => {
    list.forEach((part, index) => {
      if (part == null) {
        return;
      }
      if (helper == null && textOf(part) !== '') {
        release();
        return;
      }
      if (part.type !== ContentTypes.TOOL_CALL) {
        return;
      }
      const call: unknown = part[ContentTypes.TOOL_CALL];
      if (!isRecord(call)) {
        return;
      }
      const step = browserStepOf(call);
      if (step != null) {
        const running = helper !== false && !call.output;
        if (running || steps.get(step.server)?.running !== true) {
          steps.set(step.server, {
            verb: step.verb,
            held: helper !== false,
            running,
            helper: helper === true,
          });
        }
      } else if (call.name === Constants.SUBAGENT) {
        const saved = call.subagent_content as ActivityInputs['parts'] | undefined;
        const live = helper == null ? helpers?.get(index) : undefined;
        walk(live ?? saved ?? [], helper !== false && !call.output);
      } else if (helper == null) {
        release();
      }
    });
  };
  walk(parts, null);
  return steps;
}

/** The text of the last part, or `null` when it is not a text part: what decides writing against thinking. */
function lastKind(parts: ActivityInputs['parts']): 'text' | 'think' | 'tool' | 'other' | null {
  const last = [...parts].reverse().find((part) => part != null);
  if (last == null) {
    return null;
  }
  if (last.type === ContentTypes.TEXT) {
    return textOf(last) !== '' ? 'text' : 'other';
  }
  if (last.type === ContentTypes.THINK) {
    return 'think';
  }
  return last.type === ContentTypes.TOOL_CALL ? 'tool' : 'other';
}

/** The profiles the live service says moved within {@link BROWSER_BUSY_MS}, and the age they last moved at. */
export function drivenByFeed(feed: ActivityFeed | null, now: number): string[] {
  if (feed == null) {
    return [];
  }
  const since = Math.max(0, (feed.frozenAt ?? now) - feed.receivedAt);
  return feed.profiles
    .filter(
      (profile) =>
        profile.running &&
        !profile.handoff &&
        profile.changedAt != null &&
        feed.at - profile.changedAt + since < BROWSER_BUSY_MS,
    )
    .map((profile) => profile.name);
}

/**
 * When the feed's busy profiles stop being busy, as a delay in milliseconds from `now`, or `null` when none is: the
 * moment the derivation has to run again with no new input.
 */
export function nextFeedExpiry(feed: ActivityFeed | null, now: number): number | null {
  if (feed == null || feed.frozenAt != null) {
    return null;
  }
  const since = Math.max(0, now - feed.receivedAt);
  let soonest: number | null = null;
  for (const profile of feed.profiles) {
    if (!profile.running || profile.handoff || profile.changedAt == null) {
      continue;
    }
    const left = BROWSER_BUSY_MS - (feed.at - profile.changedAt + since);
    if (left > 0 && (soonest == null || left < soonest)) {
      soonest = left;
    }
  }
  return soonest;
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

export function sameActivity(a: Activity, b: Activity): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case 'tool':
      return (
        b.kind === 'tool' && a.connector === b.connector && a.tool === b.tool && a.agent === b.agent
      );
    case 'browser':
      return b.kind === 'browser' && a.profile === b.profile && a.by === b.by && a.tool === b.tool;
    case 'waiting':
      return b.kind === 'waiting' && a.on === b.on && a.profile === b.profile;
    default:
      return true;
  }
}

/** The profiles a pending approval's browser calls are on, in order, each once. */
function approvalProfiles(pending: Agents.PendingAction | null): string[] {
  if (pending?.payload.type !== 'tool_approval') {
    return [];
  }
  const names = pending.payload.action_requests.flatMap((request) => {
    const server = browserServerOf(request.name);
    return server == null ? [] : [server];
  });
  return [...new Set(names)];
}

function waitingOf(
  inputs: ActivityInputs,
  approvals: readonly string[],
  handoffs: readonly string[],
): Activity | null {
  const { pendingAction } = inputs;
  if (pendingAction?.payload.type === 'tool_approval') {
    return { kind: 'waiting', on: 'approval', ...(approvals[0] ? { profile: approvals[0] } : {}) };
  }
  if (handoffs.length > 0) {
    return { kind: 'waiting', on: 'handoff', profile: handoffs[0] };
  }
  if (pendingAction?.payload.type === 'ask_user_question') {
    return { kind: 'waiting', on: 'question' };
  }
  if (inputs.asks.length > 0) {
    const profile = inputs.asks.find((ask) => ask.profile != null)?.profile;
    return { kind: 'waiting', on: 'question', ...(profile ? { profile } : {}) };
  }
  return null;
}

/** The activity alone, with no memory of the turn. */
export function activityOf(inputs: ActivityInputs): {
  activity: Activity;
  driven: string[];
  touched: string[];
  working: Record<string, BrowserVerb | null>;
  drives: string | null;
  handoffs: string[];
  approvals: string[];
} {
  const call = runningCall(inputs.parts, inputs.submitting);
  const fed = drivenByFeed(inputs.feed, inputs.now);
  const driven = [...new Set([...(call?.browser ? [call.connector] : []), ...fed])];
  const approvals = approvalProfiles(inputs.pendingAction);
  const handoffs = (inputs.feed?.profiles ?? [])
    .filter((profile) => profile.running && profile.handoff && profile.handoffBy === 'other')
    .map((profile) => profile.name);

  const waiting = waitingOf(inputs, approvals, handoffs);
  let activity: Activity;
  if (waiting != null) {
    activity = waiting;
  } else if (call?.browser) {
    activity = { kind: 'browser', profile: call.connector, by: 'chat', tool: call.tool };
  } else if (call != null) {
    activity = {
      kind: 'tool',
      connector: call.connector,
      tool: call.tool,
      ...(call.agent != null ? { agent: call.agent } : {}),
    };
  } else if (inputs.submitting) {
    // The chat's own turn names what it does; the feed also moves for the chat's own browser calls, so it speaks only between turns.
    activity = lastKind(inputs.parts) === 'text' ? { kind: 'writing' } : { kind: 'thinking' };
  } else if (fed.length > 0) {
    activity = { kind: 'browser', profile: fed[0], by: 'other' };
  } else if (inputs.failed) {
    activity = { kind: 'failed' };
  } else {
    activity = { kind: 'idle' };
  }
  const steps = chatSteps(inputs.parts, inputs.helpers);
  const onTurn = inputs.submitting && inputs.pendingAction == null;
  /** Profiles that wait for the person or are in their hands: no step is under way there. */
  const stopped = new Set([
    ...approvals,
    ...(inputs.feed?.profiles ?? [])
      .filter((profile) => profile.handoff || !profile.running)
      .map((profile) => profile.name),
  ]);
  const held = onTurn ? [...steps].filter(([, step]) => step.held).map(([name]) => name) : [];
  const drives =
    waiting == null ? (held.find((name) => steps.get(name)?.running) ?? held[0] ?? null) : null;
  const working: Record<string, BrowserVerb | null> = {};
  for (const name of [...driven, ...held]) {
    const step = steps.get(name);
    // A released step does not come back because the feed still counts its last movement as recent.
    const own = step != null && (inputs.pendingAction != null || (inputs.submitting && !step.held));
    if (!stopped.has(name) && !own) {
      working[name] = inputs.submitting ? (step?.verb ?? null) : null;
    }
  }
  return {
    activity,
    driven,
    touched: [...steps.keys()],
    working,
    drives,
    handoffs,
    approvals,
  };
}

const sameSteps = (a: ActivityState['working'], b: ActivityState['working']) => {
  const names = Object.keys(a);
  return names.length === Object.keys(b).length && names.every((name) => a[name] === b[name]);
};

/**
 * The next state. The turn counter moves when a turn starts (`submitting` goes from false to true); everything else is
 * read off the inputs. The previous state is returned itself when nothing changed, so a store can skip the write.
 */
export function reduceActivity(previous: ActivityState, inputs: ActivityInputs): ActivityState {
  const { activity, driven, touched, working, drives, handoffs, approvals } = activityOf(inputs);
  const request = inputs.request ?? null;
  const turn = inputs.submitting && !previous.submitting ? previous.turn + 1 : previous.turn;
  let baseline = previous.baseline;
  if (inputs.submitting) {
    baseline = NO_BASELINE;
  } else if (previous.submitting) {
    baseline = baselineOf({ touched }, inputs.feed);
  }
  // Between turns only what somebody else drives has a line: the feed still reports the chat's own last moves for a moment.
  if (!inputs.submitting && baseline.size > 0) {
    const others = drivenByOthers({ driven }, inputs.feed, baseline);
    for (const name of Object.keys(working)) {
      if (!others.includes(name)) {
        delete working[name];
      }
    }
  }
  if (
    turn === previous.turn &&
    inputs.submitting === previous.submitting &&
    sameActivity(activity, previous.activity) &&
    sameList(driven, previous.driven) &&
    sameList(touched, previous.touched) &&
    sameSteps(working, previous.working) &&
    drives === previous.drives &&
    request === previous.request &&
    baseline === previous.baseline &&
    sameList(handoffs, previous.handoffs) &&
    sameList(approvals, previous.approvals)
  ) {
    return previous;
  }
  return {
    turn,
    submitting: inputs.submitting,
    activity,
    driven,
    touched,
    working,
    drives,
    request,
    baseline,
    handoffs,
    approvals,
  };
}
