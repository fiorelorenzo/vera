import { ContentTypes, Constants, APPROVAL_DECLINED_PREFIX } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { resolveToolCallPhase } from '@librechat/chat';
import type { ToolCallPhase } from '@librechat/chat';
import { isError } from '../ToolOutput/OutputRenderer';
import { cleanText, extractResultText, isRecord, parseJson } from './safe';

/**
 * What one of the agent's Chrome profiles did during one assistant message, computed from the message's own
 * content on every render: no event, no store. A browser mount is an MCP server named `browser` or starting with
 * `browser-` (`browser`, `browser-seaview`, `browser-vortexlabs`, `browser-harbor`); every call of it, reads
 * included, is a step of its session, and the card is anchored at the first of them.
 *
 * A tool result is untrusted text. Nothing here keeps a path, a query, a typed value or a credential: a step
 * carries a tool name and a host, a tab a title and a host, a picture the 32 hex characters the shim wrote.
 */

/** A page's title is data. This is the longest one a chip carries. */
const MAX_TAB_TITLE_CHARS = 80;
const MAX_TABS = 50;
const MAX_PAGE_LINE_CHARS = 4096;
/** The most digits of a page number the shim writes (`frame: <id> page: <n>`): six. */
const MAX_PAGE_ID = 999_999;
/** Pictures kept as fallbacks per tab: a newer one that is gone (expired, withheld) gives way to the one before it. */
const MAX_FRAMES_PER_TAB = 4;
/** The shim's store keeps 40 at most, each for 15 minutes: none of an older turn is worth asking for beyond that. */
const MAX_FRAMES = 40;

/**
 * The one line the shim adds, last: a page's own text cannot follow it. After the id, when the shim knew which page the
 * call acted on, `page: <n>` names it by the number the browser server prints in its page list.
 */
const FRAME_LINE = /(?:^|\n)frame: ([0-9a-f]{32})(?: page: (\d{1,6}))?\s*$/;
const PAGES_HEADER = '## Pages';
const PAGE_LINE =
  /^(\d+): (.*?)(?: \((\S+)\))?( \[selected\])?(?: isolatedContext=[A-Za-z0-9_-]{1,64})?$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export type BrowserStepStatus = 'done' | 'running' | 'failed' | 'waiting' | 'answered-no';

/**
 * Calls that did not run, by the result the head stores for them (the MCP `isError` flag does not survive):
 *  - the browser shim's refusal (`packages/browser-guard/mcp-shim.mjs`, `refuseGate`): held until the person answers,
 *    or refused outright;
 *  - the SDK's own block (`ToolNode`'s `blockDirectCall`, "Blocked: <reason>"): a hook that denied the call, or an
 *    approval answered no.
 */
const NOT_RUN = /^(Not run yet: the browser guard holds |Refused by the browser guard: |Blocked: )/;

/**
 * A no answered in the card is stored after "Blocked: " as the reason the server gave the model (see
 * `approvalDecline.ts` in the data provider, which both sides share), so a reload still knows the person said no and
 * a call a hook denied does not read as one.
 */
const ANSWERED_NO = `Blocked: ${APPROVAL_DECLINED_PREFIX}`;

/** A call the run stopped reads as one that did not finish. */
const STEP_OF_PHASE: Record<ToolCallPhase, BrowserStepStatus> = {
  running: 'running',
  completed: 'done',
  cancelled: 'failed',
  failed: 'failed',
};

/** Which sentence a step is, in the card's own words; the card maps each to a locale key. */
export type BrowserVerb =
  | 'navigate'
  | 'back'
  | 'forward'
  | 'reload'
  | 'new_tab'
  | 'select_tab'
  | 'close_tab'
  | 'list_tabs'
  | 'click'
  | 'drag'
  | 'hover'
  | 'fill'
  | 'fill_form'
  | 'type_text'
  | 'press_key'
  | 'upload_file'
  | 'handle_dialog'
  | 'wait'
  | 'snapshot'
  | 'screenshot'
  | 'script'
  | 'console'
  | 'network'
  | 'resize'
  | 'emulate'
  | 'performance'
  | 'request_secret'
  | 'fill_secret'
  | 'other';

const VERB_OF_TOOL: Record<string, BrowserVerb> = {
  navigate_page: 'navigate',
  new_page: 'new_tab',
  select_page: 'select_tab',
  close_page: 'close_tab',
  list_pages: 'list_tabs',
  click: 'click',
  drag: 'drag',
  hover: 'hover',
  fill: 'fill',
  fill_form: 'fill_form',
  type_text: 'type_text',
  press_key: 'press_key',
  upload_file: 'upload_file',
  handle_dialog: 'handle_dialog',
  wait_for: 'wait',
  take_snapshot: 'snapshot',
  take_screenshot: 'screenshot',
  evaluate_script: 'script',
  list_console_messages: 'console',
  get_console_message: 'console',
  list_network_requests: 'network',
  get_network_request: 'network',
  resize_page: 'resize',
  emulate: 'emulate',
  performance_start_trace: 'performance',
  performance_stop_trace: 'performance',
  performance_analyze_insight: 'performance',
  take_memory_snapshot: 'performance',
  lighthouse_audit: 'performance',
  request_secret: 'request_secret',
  fill_secret: 'fill_secret',
};

export interface BrowserStep {
  /** The tool call's id: what an answer to a question is addressed to. */
  id: string;
  tool: string;
  verb: BrowserVerb;
  status: BrowserStepStatus;
  /** The site the call acted on, never a path or a query. */
  host?: string;
  /**
   * The tab the call acted on, by the page number the browser server uses (`pageId`): the one the call names, the one
   * a `select_page` switches to, the one a `new_page` opens, else (a server that does not route by page) the tab the
   * session was last on. Absent for a call that is no tab's (`list_pages`) or when no tab is known.
   */
  pageId?: number;
}

export interface BrowserTab {
  /** The page number the tools take as `pageId`. */
  index: number;
  /** Empty when the page has none. */
  title: string;
  host?: string;
  selected: boolean;
  /** `false` for a tab the turn's calls named that no page list ever showed: its title is not known, and a blank one is not a blank page. */
  listed?: false;
}

export interface BrowserFrameRef {
  /** 32 lowercase hex characters, checked here and again by the route. */
  id: string;
  /** The site the page was on when it was taken. */
  host?: string;
  /** The tab it shows: the page the shim named on the frame line, else the tab of the call that took it. */
  pageId?: number;
}

/** A confirmation of this session's profile that the head's tool approval is holding right now. */
export interface BrowserAsk {
  /** The tool call's id, equal to the pending action's `tool_call_id`. */
  id: string;
  tool: string;
  host?: string;
  /** A navigation that names no site (a reload, back or forward, or an address with no http(s) host): asked without one. */
  neutral?: boolean;
  /** The label of the element a click acts on, read from the profile's last snapshot: the question names it instead of the site. */
  element?: string;
  /** The reason the guard gave, as written. */
  description?: string;
}

export interface BrowserSession {
  server: string;
  /** The id of the call the card sits after: the first call of the server in the message. `null` draws no card. */
  anchorId: string | null;
  steps: BrowserStep[];
  /**
   * The tabs the turn's page lists named, all of them, not the newest list alone: calls that run at once return their lists in
   * the order they finished, which is not the order they sit in, so the newest list in the content can be the older picture.
   * A tab's title is the latest list that names it; a tab leaves only when a completed `close_page` named it. `null` when no
   * call listed the pages.
   */
  tabs: BrowserTab[] | null;
  /** The pages a completed `close_page` closed (a page number is not reused): no chip, however a later list or call names them. */
  closed?: number[];
  /** Newest first: every picture the turn's calls left, at most a few per tab (a frame that does not load falls back to the one before it). */
  frames: BrowserFrameRef[];
  asks: BrowserAsk[];
  /** A call of this server has no result yet. */
  running: boolean;
}

export interface BrowserSessionOptions {
  /** The message is the one still streaming. */
  isSubmitting: boolean;
  /** The `action_requests` of the live `tool_approval` pending action, when there is one. */
  pendingRequests?: ReadonlyArray<Pick<Agents.ToolApprovalRequest, 'tool_call_id' | 'description'>>;
}

/** Whether an MCP server name is one of the agent's Chrome profiles. */
export function isBrowserServer(server: unknown): boolean {
  return typeof server === 'string' && (server === 'browser' || server.startsWith('browser-'));
}

/** The tool and the server of a mounted tool name (`<tool>_mcp_<server>`), or `null` when it is not one. */
export function splitMountedTool(
  name: unknown,
  mcpServerName?: unknown,
): { tool: string; server: string } | null {
  if (typeof name !== 'string') {
    return null;
  }
  const delimiter = Constants.mcp_delimiter;
  if (
    typeof mcpServerName === 'string' &&
    mcpServerName.length > 0 &&
    name.length > delimiter.length + mcpServerName.length &&
    name.endsWith(`${delimiter}${mcpServerName}`)
  ) {
    return {
      tool: name.slice(0, -(delimiter.length + mcpServerName.length)),
      server: mcpServerName,
    };
  }
  const at = name.lastIndexOf(delimiter);
  if (at <= 0 || at + delimiter.length >= name.length) {
    return null;
  }
  return { tool: name.slice(0, at), server: name.slice(at + delimiter.length) };
}

/** The browser server a mounted tool name belongs to, or `null`. */
export function browserServerOf(name: unknown, mcpServerName?: unknown): string | null {
  const mount = splitMountedTool(name, mcpServerName);
  return mount != null && isBrowserServer(mount.server) ? mount.server : null;
}

/**
 * The host of an http or https address, as the URL parser spells it, or `undefined`. Not the path, the query, the
 * fragment or any credentials: what a person needs to know is which site, and the rest can carry a token.
 */
export function hostOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return undefined;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007F-\u009F\\]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname === '') {
      return undefined;
    }
    return cleanText(url.hostname, 64) || undefined;
  } catch {
    return undefined;
  }
}

function argsRecord(args: unknown): Record<string, unknown> {
  const parsed = typeof args === 'string' ? parseJson(args) : args;
  return isRecord(parsed) ? parsed : {};
}

const MAX_ELEMENT_LABEL = 80;
/** `uid=<snapshot>_<node> <role> "<name>"` lines of a `take_snapshot` result, as uid to name. A name that is empty is left out. */
function snapshotLabels(output: string, into: Map<string, string>): void {
  for (const line of output.split('\n')) {
    const match = /^\s*uid=(\d+_\d+) \S+ "([^"]+)"/.exec(line);
    if (match != null) {
      into.set(match[1], match[2].trim().slice(0, MAX_ELEMENT_LABEL));
    }
  }
}

function verbOf(tool: string, args: Record<string, unknown>): BrowserVerb {
  if (tool === 'navigate_page') {
    const type = args.type;
    if (type === 'back' || type === 'forward' || type === 'reload') {
      return type;
    }
  }
  return VERB_OF_TOOL[tool] ?? 'other';
}

/**
 * Chrome names a page that has no `<title>` by its address, scheme left out. Such a "title" would put a path or a query
 * on the chip, so it counts as no title and the chip shows the host: the title is the address, the address without its
 * scheme, a full address, or the host followed by a path, query or fragment.
 */
function isAddressLike(title: string, url: string | undefined, host: string | undefined): boolean {
  const t = title.trim();
  if (t === '' || /\s/.test(t)) {
    return false;
  }
  const bare = (value: string) =>
    value
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  if (url != null && bare(t) === bare(url)) {
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
    return true;
  }
  const head = t.replace(/^www\./i, '').toLowerCase();
  const site = host?.replace(/^www\./i, '').toLowerCase();
  if (site != null && head.startsWith(site) && /^([/?#:]|$)/.test(head.slice(site.length))) {
    return true;
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?[/?#]/i.test(t);
}

/**
 * The tabs of the newest `## Pages` section of a result, or `null`. The section is the tool's own last block (a
 * page cannot forge a line: a title and an address hold no line break), so the last header wins and the lines
 * after it that read `<n>: ...` are the tabs. A tab is `<n>: <title> (<url>) [selected]`, `<n>: <url>` or, for a
 * page with no address, `<n>: about:blank`.
 */
export function parsePages(text: string): BrowserTab[] | null {
  const lines = text.split('\n');
  const at = lines.lastIndexOf(PAGES_HEADER);
  if (at < 0) {
    return null;
  }
  const tabs: BrowserTab[] = [];
  for (let i = at + 1; i < lines.length && tabs.length < MAX_TABS; i += 1) {
    const match = lines[i].length > MAX_PAGE_LINE_CHARS ? null : PAGE_LINE.exec(lines[i]);
    if (match == null) {
      break;
    }
    const [, index, text1, parenUrl, selected] = match;
    let title = text1;
    let url: string | undefined = parenUrl;
    if (url == null && SCHEME.test(text1)) {
      url = text1;
      title = '';
    }
    const host = hostOf(url);
    tabs.push({
      index: Number(index),
      title: isAddressLike(title, url, host) ? '' : cleanText(title, MAX_TAB_TITLE_CHARS),
      host,
      selected: selected != null,
    });
  }
  return tabs.length > 0 ? tabs : null;
}

interface ParsedOutput {
  output: string;
  frame?: { id: string; pageId?: number };
  pages: BrowserTab[] | null;
}

/** A streamed message re-renders on every delta; a result that did not change is not read twice. */
const PARSED = new WeakMap<object, ParsedOutput>();

function parseOutput(call: Record<string, unknown>, output: string): ParsedOutput {
  const cached = PARSED.get(call);
  if (cached != null && cached.output === output) {
    return cached;
  }
  const text = extractResultText(output);
  const frameMatch = text == null ? null : FRAME_LINE.exec(text);
  const parsed: ParsedOutput = {
    output,
    frame:
      frameMatch == null
        ? undefined
        : {
            id: frameMatch[1],
            pageId: frameMatch[2] == null ? undefined : Number(frameMatch[2]),
          },
    pages: text == null ? null : parsePages(text),
  };
  PARSED.set(call, parsed);
  return parsed;
}

function pageIdOf(args: Record<string, unknown>): number | undefined {
  const value = args.pageId;
  const n = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX_PAGE_ID ? n : undefined;
}

function tabHost(tabs: BrowserTab[] | null, pageId: number | undefined): string | undefined {
  if (tabs == null) {
    return undefined;
  }
  if (pageId != null) {
    const tab = tabs.find((candidate) => candidate.index === pageId);
    if (tab != null) {
      return tab.host;
    }
  }
  return tabs.find((tab) => tab.selected)?.host;
}

/**
 * Every browser session of a message, in the order its server was first used. Pure: the same content gives the
 * same sessions, so a streamed delta needs nothing but a re-render.
 */
export function browserSessions(
  content: ReadonlyArray<TMessageContentParts | undefined | null> | undefined | null,
  { isSubmitting, pendingRequests }: BrowserSessionOptions,
): BrowserSession[] {
  const sessions = new Map<string, BrowserSession>();
  /** The site each profile was last known to be on, so a call whose result lists no tabs still names one. */
  const currentHosts = new Map<string, string | undefined>();
  /** The tab each profile was last on, for a call that names none (a server that does not route by page). */
  const currentPages = new Map<string, number | undefined>();
  /** Every tab the profile's page lists named so far, by page number, each as the latest list that names it left it. */
  const books = new Map<string, Map<number, BrowserTab>>();
  /** The tab the latest list marks selected, by profile. */
  const selectedTabs = new Map<string, number | undefined>();
  /** The labels of the elements the profiles' snapshots named, by uid (a uid is `<snapshot>_<node>`, unique per profile). */
  const labels = new Map<string, Map<string, string>>();
  const pending = new Map(
    (pendingRequests ?? []).map((request) => [request.tool_call_id, request] as const),
  );
  for (const part of content ?? []) {
    if (part == null || part.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call: unknown = part[ContentTypes.TOOL_CALL];
    if (!isRecord(call)) {
      continue;
    }
    const mount = splitMountedTool(call.name, call.mcpServerName);
    if (mount == null || !isBrowserServer(mount.server)) {
      continue;
    }
    let session = sessions.get(mount.server);
    if (session == null) {
      session = {
        server: mount.server,
        anchorId: null,
        steps: [],
        tabs: null,
        frames: [],
        asks: [],
        running: false,
      };
      sessions.set(mount.server, session);
    }
    const id = typeof call.id === 'string' ? call.id : '';
    if (session.anchorId == null && id !== '') {
      session.anchorId = id;
    }
    const output = typeof call.output === 'string' ? call.output : '';
    const hasOutput = output.length > 0;
    /** A call that did not run (`NOT_RUN`) is a step that moved nothing: failed, or answered no when the stored
     *  block carries the card's own no. */
    const held = hasOutput && NOT_RUN.test(output);
    const parsed = hasOutput ? parseOutput(call, output) : null;
    if (hasOutput && mount.tool === 'take_snapshot') {
      const known = labels.get(mount.server) ?? new Map<string, string>();
      snapshotLabels(output, known);
      labels.set(mount.server, known);
    }
    const args = argsRecord(call.args);
    const runStepStatus = call.runStepStatus as Parameters<
      typeof resolveToolCallPhase
    >[0]['runStepStatus'];
    const progress = typeof call.progress === 'number' ? call.progress : 0.1;
    const phase = resolveToolCallPhase({
      runStepStatus,
      displayProgress: hasOutput ? 1 : progress,
      reportedProgress: hasOutput ? 1 : progress,
      isSubmitting,
      hasError: hasOutput && isError(output),
    });
    const verb = verbOf(mount.tool, args);
    const pageId = pageIdOf(args);
    const book = (books.get(mount.server) ??
      books.set(mount.server, new Map()).get(mount.server)) as Map<number, BrowserTab>;
    if (phase === 'completed' && !held) {
      if (
        mount.tool === 'close_page' &&
        pageId != null &&
        !(session.closed ?? []).includes(pageId)
      ) {
        session.closed = [...(session.closed ?? []), pageId];
        book.delete(pageId);
      }
      if (parsed?.pages != null) {
        const open = session.closed ?? [];
        for (const tab of parsed.pages) {
          if (!open.includes(tab.index)) {
            book.set(tab.index, tab);
          }
        }
        const marked = parsed.pages.find((tab) => tab.selected)?.index;
        selectedTabs.set(mount.server, marked);
      }
      if (parsed?.pages != null || mount.tool === 'close_page') {
        const marked = selectedTabs.get(mount.server);
        const merged = [...book.values()]
          .sort((a, b) => a.index - b.index)
          .map((tab) =>
            tab.selected === (tab.index === marked)
              ? tab
              : { ...tab, selected: tab.index === marked },
          );
        session.tabs = merged.length > 0 ? merged : null;
      }
    }
    const ownSelected = tabHost(parsed?.pages ?? null, pageId);
    const navigates = mount.tool === 'navigate_page' || mount.tool === 'new_page';
    const target = navigates ? hostOf(args.url) : undefined;
    /** A call that goes to an address: its target is the site, and when the address yields none (a file:, data: or
     *  chrome: page, a malformed one) no other site stands in for it. A reload, back or forward acts on the current page. */
    const toAddress = verb === 'navigate' || verb === 'new_tab';
    /** The site the call acted on: where a navigation was sent, else the tab the call's own result says is
     *  selected, else the tab it named in the last list, else the page the profile was last known to be on. */
    const host = toAddress
      ? (target ?? ownSelected)
      : (ownSelected ??
        (pageId == null ? undefined : tabHost(session.tabs, pageId)) ??
        currentHosts.get(mount.server));
    if (phase === 'completed' && !held && (toAddress || ownSelected != null)) {
      currentHosts.set(mount.server, toAddress ? (target ?? ownSelected) : ownSelected);
    }
    /** The tab the call acted on. A `new_page` opens one (the shim names it on the frame line, else it is the one its own
     *  page list marks selected), `list_pages` is no tab's, and a call that names none acts on the tab the profile was last on. */
    const completed = phase === 'completed' && !held;
    const framePage = completed ? parsed?.frame?.pageId : undefined;
    const listedSelected = parsed?.pages?.find((tab) => tab.selected)?.index;
    let stepPage: number | undefined;
    if (mount.tool === 'new_page') {
      stepPage = completed ? (framePage ?? listedSelected) : undefined;
    } else if (mount.tool !== 'list_pages') {
      stepPage = pageId ?? currentPages.get(mount.server);
    }
    if (completed) {
      const now =
        framePage ?? listedSelected ?? (mount.tool === 'select_page' ? pageId : undefined);
      if (now != null) {
        currentPages.set(mount.server, now);
      }
    }
    const request = id !== '' && !hasOutput ? pending.get(id) : undefined;
    /** `held` needs a result and `request` needs none, so at most one of them applies. */
    let status: BrowserStepStatus = STEP_OF_PHASE[phase];
    if (held) {
      status = output.startsWith(ANSWERED_NO) ? 'answered-no' : 'failed';
    } else if (request != null) {
      status = 'waiting';
    }
    if (status === 'running') {
      session.running = true;
    }
    if (request != null) {
      session.asks.push({
        id,
        tool: mount.tool,
        /** The question names the site the call is going to, never the page the profile is on now: a held
         *  navigation whose target has no host (or a reload) is asked in words that name none. */
        host: navigates ? target : host,
        neutral: navigates && target == null,
        ...(mount.tool === 'click' &&
        typeof args.uid === 'string' &&
        labels.get(mount.server)?.get(args.uid)
          ? { element: labels.get(mount.server)?.get(args.uid) }
          : {}),
        description: typeof request.description === 'string' ? request.description : undefined,
      });
    }
    if (parsed?.frame != null && phase === 'completed') {
      const framed = framePage ?? stepPage;
      session.frames.unshift({
        id: parsed.frame.id,
        host: ownSelected ?? host,
        ...(framed == null ? {} : { pageId: framed }),
      });
    }
    session.steps.push({
      id,
      tool: mount.tool,
      verb,
      status,
      host,
      ...(stepPage == null ? {} : { pageId: stepPage }),
    });
  }
  const result = Array.from(sessions.values());
  for (const session of result) {
    const kept = new Map<number, number>();
    session.frames = session.frames
      .filter((frame) => {
        const tab = frame.pageId ?? -1;
        const count = kept.get(tab) ?? 0;
        kept.set(tab, count + 1);
        return count < MAX_FRAMES_PER_TAB;
      })
      .slice(0, MAX_FRAMES);
  }
  return result;
}

/**
 * The tabs the card draws as chips: the newest page list a call of the profile returned. A turn that never listed the pages
 * still has the ones its calls named (and its pictures), with no title, and the site a navigation of it was sent to.
 */
export function cardTabs(
  session: Pick<BrowserSession, 'tabs' | 'steps' | 'frames'> & { closed?: number[] },
): BrowserTab[] {
  const closed = session.closed ?? [];
  const tabs = new Map<number, BrowserTab>(
    (session.tabs ?? [])
      .filter((tab) => !closed.includes(tab.index))
      .map((tab) => [tab.index, tab]),
  );
  /** A page a frame or a step names that no list showed: a tab with no title, and the site a navigation of it was sent to. */
  const extra = new Map<number, string | undefined>();
  for (const frame of session.frames) {
    if (frame.pageId != null && !tabs.has(frame.pageId) && !closed.includes(frame.pageId)) {
      extra.set(frame.pageId, extra.get(frame.pageId));
    }
  }
  for (const step of session.steps) {
    if (step.pageId != null && !tabs.has(step.pageId) && !closed.includes(step.pageId)) {
      const sent = step.verb === 'navigate' || step.verb === 'new_tab' ? step.host : undefined;
      extra.set(step.pageId, sent ?? extra.get(step.pageId));
    }
  }
  for (const [index, host] of extra) {
    tabs.set(index, { index, title: '', host, selected: false, listed: false });
  }
  return [...tabs.values()].sort((a, b) => a.index - b.index);
}

/**
 * The tab the card shows until the person picks one: the tab of the newest call that acted on a tab still open, else the
 * one the browser's own page list marks selected, else the first. `null` when there is no tab.
 */
export function defaultTabIndex(
  session: Pick<BrowserSession, 'steps'>,
  tabs: readonly BrowserTab[],
): number | null {
  for (let i = session.steps.length - 1; i >= 0; i -= 1) {
    const page = session.steps[i].pageId;
    if (page != null && tabs.some((tab) => tab.index === page)) {
      return page;
    }
  }
  return tabs.find((tab) => tab.selected)?.index ?? tabs[0]?.index ?? null;
}

/**
 * The pictures of one tab, newest first. A session whose pictures name no tab at all (the shim before it wrote the page on the
 * frame line, on a server that does not route by page) has one picture sequence for the profile, which every tab shows.
 */
export function framesOfTab(
  session: Pick<BrowserSession, 'frames'>,
  tab: number | null,
): BrowserFrameRef[] {
  if (tab == null || !session.frames.some((frame) => frame.pageId != null)) {
    return session.frames;
  }
  return session.frames.filter((frame) => frame.pageId === tab);
}

/** The steps of one tab, in order; every step when none of them names a tab (nothing to tell the tabs apart by). */
export function stepsOfTab<T extends Pick<BrowserStep, 'pageId'>>(
  steps: readonly T[],
  tab: number | null,
): T[] {
  if (tab == null || !steps.some((step) => step.pageId != null)) {
    return [...steps];
  }
  return steps.filter((step) => step.pageId === tab);
}

/**
 * The steps with what the person answered laid over them: a call the person declined shows as such instead of as
 * the failure the refusal looks like in its result. Only a call that is no longer waiting is changed.
 */
export function applyAnswers(
  steps: readonly BrowserStep[],
  answers: Readonly<Record<string, 'approve' | 'reject'>>,
): BrowserStep[] {
  return steps.map((step) =>
    step.status !== 'waiting' && answers[step.id] === 'reject'
      ? { ...step, status: 'answered-no' }
      : step,
  );
}

/** The state pill: a question open beats a running call, which beats finished. */
export function sessionState(
  session: Pick<BrowserSession, 'asks' | 'running'>,
  streaming: boolean,
): 'waiting' | 'working' | 'finished' {
  if (session.asks.length > 0) {
    return 'waiting';
  }
  return session.running || streaming ? 'working' : 'finished';
}

/**
 * Whether the live pending action is one the cards answer: every request is a call of a browser mount and the
 * review config of each allows both a yes and a no. A single other tool (or a config that holds back either
 * decision) leaves the whole action to the default review UI.
 */
export function isAllBrowserAction(payload: Agents.ToolApprovalInterruptPayload): boolean {
  if (payload.action_requests.length === 0) {
    return false;
  }
  const configs = new Map(payload.review_configs.map((config) => [config.tool_call_id, config]));
  return payload.action_requests.every((request) => {
    const allowed = configs.get(request.tool_call_id)?.allowed_decisions ?? [];
    return (
      browserServerOf(request.name) != null &&
      allowed.includes('approve') &&
      allowed.includes('reject')
    );
  });
}

/**
 * The ids of the browser calls in a run of content parts, or `undefined` when there is none: what a renderer passes to
 * {@link BrowserSessionCards}. A renderer that holds no browser call draws nothing and never reads the context, so a
 * message with no browser call costs its calls, groups and phases nothing per streamed delta.
 */
export function browserCallIds(
  parts: ReadonlyArray<TMessageContentParts | undefined | null>,
): string[] | undefined {
  let ids: string[] | undefined;
  for (const part of parts) {
    if (part == null || part.type !== ContentTypes.TOOL_CALL) {
      continue;
    }
    const call: unknown = part[ContentTypes.TOOL_CALL];
    if (!isRecord(call) || typeof call.id !== 'string' || call.id === '') {
      continue;
    }
    if (browserServerOf(call.name, call.mcpServerName) != null) {
      (ids ??= []).push(call.id);
    }
  }
  return ids;
}
