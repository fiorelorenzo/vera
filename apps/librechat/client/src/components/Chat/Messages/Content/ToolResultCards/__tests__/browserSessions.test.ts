import { ContentTypes, approvalDeclinedReason } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import {
  applyAnswers,
  browserCallIds,
  browserServerOf,
  browserSessions,
  cardTabs,
  defaultTabIndex,
  framesOfTab,
  isAllBrowserAction,
  parsePages,
  sessionState,
  splitMountedTool,
  stepsOfTab,
} from '../browserSessions';

const ID = '0123456789abcdef0123456789abcdef';
const OTHER = 'fedcba9876543210fedcba9876543210';

interface CallOptions {
  output?: string;
  args?: unknown;
  progress?: number;
  runStepStatus?: 'completed' | 'failed' | 'cancelled';
  mcpServerName?: string;
}

const part = (id: string, name: string, options: CallOptions = {}) =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args: options.args ?? '{}',
      output: options.output ?? '',
      progress: options.progress ?? (options.output ? 1 : 0.1),
      ...(options.runStepStatus ? { runStepStatus: options.runStepStatus } : {}),
      ...(options.mcpServerName ? { mcpServerName: options.mcpServerName } : {}),
    },
  }) as unknown as TMessageContentParts;

const pages = (...lines: string[]) => `Successfully done\n## Pages\n${lines.join('\n')}`;
const done = (id: string, name: string, output = 'ok', args: unknown = '{}') =>
  part(id, name, { output, args });
const sessionsOf = (content: TMessageContentParts[], isSubmitting = false) =>
  browserSessions(content, { isSubmitting });

describe('browser mounts', () => {
  it.each([
    ['click_mcp_browser', 'browser'],
    ['click_mcp_browser-seaview', 'browser-seaview'],
    ['take_snapshot_mcp_browser-vortexlabs', 'browser-vortexlabs'],
    ['navigate_page_mcp_browser-harbor', 'browser-harbor'],
  ])('%s belongs to %s', (name, server) => {
    expect(browserServerOf(name)).toBe(server);
  });

  it.each([
    'click_mcp_browserless',
    'click_mcp_my-browser',
    'send_gmail_message_mcp_gws-personal',
    'click',
    '_mcp_browser',
    'click_mcp_',
    undefined,
    42,
  ])('%s belongs to none', (name) => {
    expect(browserServerOf(name)).toBeNull();
  });

  it('reads the server from the part when it names one, and from the name otherwise', () => {
    expect(splitMountedTool('click_mcp_browser-seaview', 'browser-seaview')).toEqual({
      tool: 'click',
      server: 'browser-seaview',
    });
    expect(splitMountedTool('get_mcp_thing_mcp_browser')).toEqual({
      tool: 'get_mcp_thing',
      server: 'browser',
    });
  });
});

describe('browserSessions', () => {
  it('makes one session per browser server, in the order each was first used, anchored at its first call', () => {
    const sessions = sessionsOf([
      done('a', 'take_snapshot_mcp_browser-seaview'),
      done('b', 'navigate_page_mcp_browser'),
      done('c', 'click_mcp_browser-seaview'),
      done('d', 'click_mcp_browser'),
      done('e', 'search_mcp_linear-fiorelorenzo'),
    ]);
    expect(sessions.map((s) => [s.server, s.anchorId, s.steps.length])).toEqual([
      ['browser-seaview', 'a', 2],
      ['browser', 'b', 2],
    ]);
  });

  it('counts every call of the server, reads included, in order', () => {
    const [session] = sessionsOf([
      done(
        'a',
        'navigate_page_mcp_browser',
        'ok',
        '{"type":"url","url":"https://trattoria.example/prenota?x=1"}',
      ),
      done('b', 'take_snapshot_mcp_browser'),
      done('c', 'click_mcp_browser'),
      done('d', 'take_screenshot_mcp_browser'),
    ]);
    expect(session.steps.map((s) => [s.id, s.tool, s.verb])).toEqual([
      ['a', 'navigate_page', 'navigate'],
      ['b', 'take_snapshot', 'snapshot'],
      ['c', 'click', 'click'],
      ['d', 'take_screenshot', 'screenshot'],
    ]);
  });

  it('is empty for a message with no browser call', () => {
    expect(sessionsOf([done('a', 'search_mcp_linear-fiorelorenzo')])).toEqual([]);
    expect(browserSessions(undefined, { isSubmitting: false })).toEqual([]);
    expect(browserSessions([undefined, null], { isSubmitting: false })).toEqual([]);
  });

  it('draws a call the guard held as one that did not run, and does not move the profile to its target', () => {
    const [session] = sessionsOf([
      done('a', 'navigate_page_mcp_browser', 'ok', '{"type":"url","url":"https://shop.example/"}'),
      done(
        'b',
        'navigate_page_mcp_browser',
        'Not run yet: the browser guard holds `navigate_page` (moneySurfaceNavigation) until Lorenzo has answered in the chat.',
        '{"type":"url","url":"https://pay.example/checkout"}',
      ),
      done(
        'c',
        'click_mcp_browser',
        'Refused by the browser guard: Lorenzo already declined this action.',
      ),
      done('d', 'take_snapshot_mcp_browser'),
    ]);
    expect(session.steps.map((s) => [s.id, s.status])).toEqual([
      ['a', 'done'],
      ['b', 'failed'],
      ['c', 'failed'],
      ['d', 'done'],
    ]);
    expect(session.steps[3].host).toBe('shop.example');
  });

  it('still knows after a reload that the person said no, with or without a note, from the block the head stored', () => {
    const [session] = sessionsOf([
      done('a', 'navigate_page_mcp_browser', `Blocked: ${approvalDeclinedReason()}`),
      done('b', 'click_mcp_browser', 'Blocked: The browser guard could not be asked.'),
      done('c', 'click_mcp_browser', `Blocked: ${approvalDeclinedReason('wrong page')}`),
    ]);
    expect(session.steps.map((s) => s.status)).toEqual(['answered-no', 'failed', 'answered-no']);
  });

  it('moves when a later call is appended: the same anchor, one more step, the newest frame', () => {
    const first = [done('a', 'navigate_page_mcp_browser', `ok\nframe: ${ID}`)];
    const [before] = sessionsOf(first);
    const [after] = sessionsOf([...first, done('b', 'click_mcp_browser', `ok\nframe: ${OTHER}`)]);
    expect(before.steps).toHaveLength(1);
    expect(before.frames.map((f) => f.id)).toEqual([ID]);
    expect(after.anchorId).toBe(before.anchorId);
    expect(after.steps).toHaveLength(2);
    expect(after.frames.map((f) => f.id)).toEqual([OTHER, ID]);
  });

  describe('steps', () => {
    it('gives each call its status: done, running, failed, and a stopped one as failed', () => {
      const [session] = sessionsOf(
        [
          done('a', 'click_mcp_browser'),
          part('b', 'click_mcp_browser', { progress: 0.1 }),
          part('c', 'click_mcp_browser', {
            output: 'Error: element not found',
            runStepStatus: 'failed',
          }),
          part('d', 'click_mcp_browser', { runStepStatus: 'cancelled' }),
        ],
        true,
      );
      expect(session.steps.map((s) => s.status)).toEqual(['done', 'running', 'failed', 'failed']);
      expect(session.running).toBe(true);
    });

    it('treats an unfinished call of a message that stopped streaming as failed, not running', () => {
      const [session] = sessionsOf([part('a', 'click_mcp_browser', { progress: 0.1 })], false);
      expect(session.steps[0].status).toBe('failed');
      expect(session.running).toBe(false);
    });

    it('treats an output that reads as an error as failed', () => {
      const [session] = sessionsOf([
        done('a', 'click_mcp_browser', 'Error: [browser] tool call failed: the page crashed'),
      ]);
      expect(session.steps[0].status).toBe('failed');
    });

    it('names a navigation by its target host, never a path, a query or credentials', () => {
      const [session] = sessionsOf([
        done(
          'a',
          'navigate_page_mcp_browser',
          'ok',
          JSON.stringify({
            type: 'url',
            url: 'https://user:secret@trattoria.example:8443/prenota?token=abc#frag',
          }),
        ),
        done('b', 'new_page_mcp_browser', 'ok', '{"url":"http://a.example/x"}'),
        done('c', 'navigate_page_mcp_browser', 'ok', '{"type":"url","url":"javascript:alert(1)"}'),
        done('d', 'navigate_page_mcp_browser', 'ok', '{"type":"reload"}'),
        done('e', 'navigate_page_mcp_browser', 'ok', '{"type":"back"}'),
      ]);
      expect(session.steps.map((s) => [s.verb, s.host])).toEqual([
        ['navigate', 'trattoria.example'],
        ['new_tab', 'a.example'],
        ['navigate', undefined],
        ['reload', undefined],
        ['back', undefined],
      ]);
      expect(JSON.stringify(session)).not.toMatch(/prenota|token|secret|8443|frag/);
    });

    it('names any other call by the host of the selected tab, and never by a typed value', () => {
      const [session] = sessionsOf([
        done(
          'a',
          'list_pages_mcp_browser',
          pages('1: Foto (https://photos.google.com/u/0/?x=1) [selected]'),
        ),
        done(
          'b',
          'fill_mcp_browser',
          'ok',
          JSON.stringify({ uid: '1_4', value: 'hunter2-the-password' }),
        ),
      ]);
      expect(session.steps.map((s) => s.host)).toEqual(['photos.google.com', 'photos.google.com']);
      expect(JSON.stringify(session)).not.toContain('hunter2');
    });

    it('follows the pageId a call names when the tab list knows it', () => {
      const [session] = sessionsOf([
        done(
          'a',
          'list_pages_mcp_browser',
          pages('1: A (https://a.example/) [selected]', '2: B (https://b.example/)'),
        ),
        done('b', 'click_mcp_browser', 'ok', '{"uid":"1_1","pageId":2}'),
        done('c', 'click_mcp_browser', 'ok', '{"uid":"1_1","pageId":"1"}'),
        done('d', 'click_mcp_browser', 'ok', '{"uid":"1_1","pageId":9}'),
      ]);
      expect(session.steps.map((s) => s.host)).toEqual([
        'a.example',
        'b.example',
        'a.example',
        'a.example',
      ]);
    });

    it('carries the site forward: after a navigation, until a result lists the tabs again', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', pages('1: Old (https://old.example/) [selected]')),
        done(
          'b',
          'navigate_page_mcp_browser',
          'ok',
          '{"type":"url","url":"https://new.example/x"}',
        ),
        done('c', 'click_mcp_browser'),
        done('d', 'list_pages_mcp_browser', pages('1: Third (https://third.example/) [selected]')),
        done('e', 'click_mcp_browser'),
      ]);
      expect(session.steps.map((s) => s.host)).toEqual([
        'old.example',
        'new.example',
        'new.example',
        'third.example',
        'third.example',
      ]);
    });

    it('does not move the site on a navigation that failed', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', pages('1: Old (https://old.example/) [selected]')),
        part('b', 'navigate_page_mcp_browser', {
          args: '{"type":"url","url":"https://new.example/"}',
          output: 'Error: [browser] tool call failed: net::ERR_NAME_NOT_RESOLVED',
        }),
        done('c', 'click_mcp_browser'),
      ]);
      expect(session.steps.map((s) => s.host)).toEqual([
        'old.example',
        'new.example',
        'old.example',
      ]);
    });

    it('falls back to the tool name for a tool the card has no sentence for', () => {
      const [session] = sessionsOf([done('a', 'brand_new_tool_mcp_browser')]);
      expect(session.steps[0]).toMatchObject({ verb: 'other', tool: 'brand_new_tool' });
    });

    it.each([
      ['take_snapshot', 'snapshot'],
      ['take_screenshot', 'screenshot'],
      ['list_pages', 'list_tabs'],
      ['wait_for', 'wait'],
      ['list_console_messages', 'console'],
      ['get_console_message', 'console'],
      ['list_network_requests', 'network'],
      ['get_network_request', 'network'],
      ['close_page', 'close_tab'],
      ['hover', 'hover'],
      ['resize_page', 'resize'],
      ['emulate', 'emulate'],
      ['performance_start_trace', 'performance'],
      ['performance_stop_trace', 'performance'],
      ['performance_analyze_insight', 'performance'],
      ['take_memory_snapshot', 'performance'],
      ['lighthouse_audit', 'performance'],
      ['select_page', 'select_tab'],
      ['evaluate_script', 'script'],
      ['request_secret', 'request_secret'],
      ['fill_secret', 'fill_secret'],
      ['upload_file', 'upload_file'],
      ['handle_dialog', 'handle_dialog'],
      ['press_key', 'press_key'],
      ['type_text', 'type_text'],
      ['fill_form', 'fill_form'],
      ['drag', 'drag'],
    ])('%s has its own sentence: %s', (tool, verb) => {
      const [session] = sessionsOf([done('a', `${tool}_mcp_browser`)]);
      expect(session.steps[0].verb).toBe(verb);
    });
  });

  describe('tabs', () => {
    it('come from the newest page list a call of the server returned, reads included', () => {
      const [session] = sessionsOf([
        done('a', 'navigate_page_mcp_browser', pages('1: Old (https://old.example/) [selected]')),
        done(
          'b',
          'list_pages_mcp_browser',
          pages(
            '1: Foto - Google Foto (https://photos.google.com/) [selected]',
            '2: Feed | LinkedIn (https://www.linkedin.com/feed/)',
            '3: about:blank',
          ),
        ),
        done('c', 'take_snapshot_mcp_browser', 'no list here'),
      ]);
      expect(session.tabs).toEqual([
        { index: 1, title: 'Foto - Google Foto', host: 'photos.google.com', selected: true },
        { index: 2, title: 'Feed | LinkedIn', host: 'www.linkedin.com', selected: false },
        { index: 3, title: '', host: undefined, selected: false },
      ]);
    });

    it('are absent when no call of the turn listed them, and are never taken from another server', () => {
      expect(sessionsOf([done('a', 'click_mcp_browser')])[0].tabs).toBeNull();
      const sessions = sessionsOf([
        done(
          'a',
          'list_pages_mcp_browser-seaview',
          pages('1: Seaview (https://seaview.example/) [selected]'),
        ),
        done('b', 'click_mcp_browser'),
      ]);
      expect(sessions.find((s) => s.server === 'browser')?.tabs).toBeNull();
      expect(sessions.find((s) => s.server === 'browser-seaview')?.tabs).toHaveLength(1);
    });

    it('ignore a list in a call that failed', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', pages('1: Good (https://good.example/) [selected]')),
        part('b', 'list_pages_mcp_browser', {
          output: `Error: nope\n## Pages\n1: Bad (https://bad.example/) [selected]`,
          runStepStatus: 'failed',
        }),
      ]);
      expect(session.tabs?.[0].host).toBe('good.example');
    });
  });

  describe('parsePages', () => {
    it('reads title, address and the selected mark, and a bare address', () => {
      expect(
        parsePages(
          'x\n## Pages\n1: https://a.example/path?q=1 [selected]\n2: Two (https://b.example/)',
        ),
      ).toEqual([
        { index: 1, title: '', host: 'a.example', selected: true },
        { index: 2, title: 'Two', host: 'b.example', selected: false },
      ]);
    });

    it.each([
      [
        'the address without its scheme',
        '1: www.linkedin.com/feed/?x=1 (https://www.linkedin.com/feed/?x=1) [selected]',
      ],
      [
        'the address as it is',
        '1: https://shop.example/cart?id=9 (https://shop.example/cart?id=9)',
      ],
      ['the host and a path', '1: shop.example/cart/checkout (https://shop.example/cart/checkout)'],
      ['the host and a query', '1: shop.example?id=9 (https://shop.example/)'],
      ['a host with a port and a path', '1: localhost:3000/admin (http://localhost:3000/admin)'],
      [
        'a full address that differs from the tab address',
        '1: https://other.example/a?b=1 (https://shop.example/)',
      ],
      ['a host-looking path with no tab address', '1: docs.example.org/guide/intro?lang=it'],
    ])('treats %s as no title, so the chip shows the host', (_label, line) => {
      const [tab] = parsePages(`## Pages\n${line}`) ?? [];
      expect(tab.title).toBe('');
      if (!line.includes('docs.example.org')) {
        expect(tab.host).toBeDefined();
      }
    });

    it.each([
      [
        'a real title',
        '1: Carrello - Shop (https://shop.example/cart) [selected]',
        'Carrello - Shop',
      ],
      ['a title that is only the host', '1: shop.example (https://shop.example/cart)', ''],
      [
        'a title with a slash and spaces',
        '1: AC/DC - Tour dates (https://shop.example/acdc)',
        'AC/DC - Tour dates',
      ],
      ['a one-word title', '1: Inbox (https://mail.example/u/0)', 'Inbox'],
    ])('keeps %s', (_label, line, title) => {
      expect((parsePages(`## Pages\n${line}`) ?? [])[0].title).toBe(title);
    });

    it('keeps a title that holds parentheses, and drops an isolated context suffix', () => {
      expect(
        parsePages(
          '## Pages\n4: Inbox (3) - Mail (https://mail.example/u/0) [selected] isolatedContext=work',
        ),
      ).toEqual([{ index: 4, title: 'Inbox (3) - Mail', host: 'mail.example', selected: true }]);
    });

    it('stops at the first line that is not a tab, takes the last header, and shows no host for a non-web page', () => {
      expect(
        parsePages(
          '## Pages\n1: Old (https://old.example/)\n\n## Pages\n1: New (chrome://newtab/) [selected]\n## Extension Pages\n9: Ext (https://e.example/)',
        ),
      ).toEqual([{ index: 1, title: 'New', host: undefined, selected: true }]);
    });

    it('is null without a header or without a tab, and bounds a title', () => {
      expect(parsePages('no list')).toBeNull();
      expect(parsePages('## Pages\n')).toBeNull();
      const long = parsePages(`## Pages\n1: ${'x'.repeat(500)} (https://a.example/)`);
      expect(long?.[0].title.length).toBeLessThanOrEqual(80);
    });
  });

  describe('frames', () => {
    it('are the newest first, taken from the last line of a call that succeeded', () => {
      const [session] = sessionsOf([
        done('a', 'navigate_page_mcp_browser', `ok\nframe: ${ID}`),
        done('b', 'click_mcp_browser', 'ok without a frame'),
        done('c', 'click_mcp_browser', `ok\nframe: ${OTHER}`),
        done('d', 'click_mcp_browser', `frame: ${ID}\nand more text after it`),
      ]);
      expect(session.frames.map((f) => f.id)).toEqual([OTHER, ID]);
    });

    it('read an id from a stored MCP content array, and never from a short, long, upper case or path id', () => {
      const stored = JSON.stringify([
        { type: 'text', text: 'ok' },
        { type: 'text', text: `frame: ${ID}` },
      ]);
      expect(
        sessionsOf([done('a', 'click_mcp_browser', stored)])[0].frames.map((f) => f.id),
      ).toEqual([ID]);
      for (const bad of [ID.slice(1), `${ID}0`, ID.toUpperCase(), '../../etc/passwd']) {
        expect(sessionsOf([done('a', 'click_mcp_browser', `ok\nframe: ${bad}`)])[0].frames).toEqual(
          [],
        );
      }
    });

    it('carry the site and the tab the page was on, and keep only a handful of the newest of each tab', () => {
      const calls = Array.from({ length: 12 }, (_, index) =>
        done(
          `c${index}`,
          'click_mcp_browser',
          `${pages('1: P (https://x.example/) [selected]')}\nframe: ${index.toString(16).padStart(32, '0')}`,
        ),
      );
      const [session] = sessionsOf(calls);
      expect(session.frames).toHaveLength(5);
      expect(session.frames[0]).toEqual({
        id: (11).toString(16).padStart(32, '0'),
        host: 'x.example',
        pageId: 1,
      });
      expect(session.frames.slice(0, 4).every((f) => f.pageId === 1)).toBe(true);
      expect(session.frames[4].pageId).toBeUndefined();
    });

    it('are not taken from a call that failed', () => {
      const [session] = sessionsOf([
        part('a', 'click_mcp_browser', {
          output: `Error: x\nframe: ${ID}`,
          runStepStatus: 'failed',
        }),
      ]);
      expect(session.frames).toEqual([]);
    });

    it('name the page the shim wrote on the line, and only a page of up to six digits', () => {
      const [session] = sessionsOf([
        done('a', 'click_mcp_browser', `ok\nframe: ${ID} page: 12`, '{"pageId":7}'),
        done('b', 'click_mcp_browser', `ok\nframe: ${OTHER} page: 999999`),
        done('c', 'click_mcp_browser', `ok\nframe: ${ID} page: 1000000`),
        done('d', 'click_mcp_browser', `ok\nframe: ${ID} page: -1`),
        done('e', 'click_mcp_browser', `ok\nframe: ${ID} pageId: 3`),
        done('f', 'click_mcp_browser', `ok\nframe: ${ID} page: 3 x`),
      ]);
      expect(session.frames).toEqual([
        { id: OTHER, pageId: 999_999 },
        { id: ID, pageId: 12 },
      ]);
    });

    it('belong to the tab of the call that took them when the line names no page', () => {
      const [session] = sessionsOf([
        done('a', 'click_mcp_browser', `ok\nframe: ${ID}`, '{"pageId":4}'),
        done('b', 'click_mcp_browser', `ok\nframe: ${OTHER}`, '{"pageId":"5"}'),
      ]);
      expect(session.frames.map((f) => [f.id, f.pageId])).toEqual([
        [OTHER, 5],
        [ID, 4],
      ]);
    });
  });

  describe('tab views', () => {
    const FRAME = (n: number) => n.toString(16).padStart(32, '0');
    const twoTabs = pages(
      '1: Feed (https://a.example/) [selected]',
      '2: Mail (https://b.example/)',
    );

    it('give a step the tab its call names, and none to a call that is no tab’s', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', twoTabs),
        done('b', 'click_mcp_browser', 'ok', '{"pageId":2,"uid":"1_1"}'),
        done('c', 'take_snapshot_mcp_browser', 'ok', '{"pageId":1}'),
        done('d', 'list_pages_mcp_browser', twoTabs),
      ]);
      expect(session.steps.map((s) => s.pageId)).toEqual([undefined, 2, 1, undefined]);
    });

    it('put a new tab’s steps and picture on the tab it opened, from the frame line or its own page list', () => {
      const opened = pages(
        '1: Feed (https://a.example/)',
        '2: Mail (https://b.example/) [selected]',
      );
      const [framed, listed] = [
        sessionsOf([done('a', 'new_page_mcp_browser', `${opened}\nframe: ${ID} page: 2`)])[0],
        sessionsOf([done('a', 'new_page_mcp_browser', `${opened}\nframe: ${ID}`)])[0],
      ];
      for (const session of [framed, listed]) {
        expect(session.steps.map((s) => s.pageId)).toEqual([2]);
        expect(session.frames.map((f) => [f.id, f.pageId])).toEqual([[ID, 2]]);
      }
      const [running] = sessionsOf([part('a', 'new_page_mcp_browser')]);
      expect(running.steps[0].pageId).toBeUndefined();
    });

    it('follow a select_page, then a call that names no tab (a server that does not route by page) acts on it', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', twoTabs),
        done('b', 'click_mcp_browser', `ok\nframe: ${ID}`),
        done(
          'c',
          'select_page_mcp_browser',
          pages('1: Feed (https://a.example/)', '2: Mail (https://b.example/) [selected]'),
          '{"pageId":2}',
        ),
        done('d', 'click_mcp_browser', `ok\nframe: ${OTHER}`),
      ]);
      expect(session.steps.map((s) => s.pageId)).toEqual([undefined, 1, 2, 2]);
      expect(session.frames.map((f) => [f.id, f.pageId])).toEqual([
        [OTHER, 2],
        [ID, 1],
      ]);
    });

    it('keep up to four pictures of each tab, newest first, so a busy tab does not push out another tab’s', () => {
      const calls = [
        done('a', 'click_mcp_browser', `ok\nframe: ${FRAME(1)} page: 2`),
        ...Array.from({ length: 6 }, (_, i) =>
          done(`c${i}`, 'click_mcp_browser', `ok\nframe: ${FRAME(10 + i)} page: 1`),
        ),
      ];
      const [session] = sessionsOf(calls);
      expect(framesOfTab(session, 1).map((f) => f.id)).toEqual([15, 14, 13, 12].map(FRAME));
      expect(framesOfTab(session, 2).map((f) => f.id)).toEqual([FRAME(1)]);
      expect(framesOfTab(session, 3)).toEqual([]);
      expect(session.frames).toHaveLength(5);
    });

    it('cap the whole session at the forty pictures the shim keeps', () => {
      const calls = Array.from({ length: 60 }, (_, i) =>
        done(`c${i}`, 'click_mcp_browser', `ok\nframe: ${FRAME(i)} page: ${i % 20}`),
      );
      const [session] = sessionsOf(calls);
      expect(session.frames).toHaveLength(40);
      expect(session.frames[0].id).toBe(FRAME(59));
    });

    it('show every picture and every step for any tab when nothing names a tab', () => {
      const [session] = sessionsOf([
        done('a', 'click_mcp_browser', `ok\nframe: ${ID}`),
        done('b', 'click_mcp_browser', `ok\nframe: ${OTHER}`),
      ]);
      expect(session.steps.map((s) => s.pageId)).toEqual([undefined, undefined]);
      expect(framesOfTab(session, 3).map((f) => f.id)).toEqual([OTHER, ID]);
      expect(stepsOfTab(session.steps, 3)).toHaveLength(2);
      expect(framesOfTab(session, null)).toBe(session.frames);
      expect(stepsOfTab(session.steps, null)).toHaveLength(2);
    });

    it('group the steps of a tab, in order, and leave the others’ out', () => {
      const [session] = sessionsOf([
        done('a', 'click_mcp_browser', 'ok', '{"pageId":1}'),
        done('b', 'click_mcp_browser', 'ok', '{"pageId":2}'),
        done('c', 'fill_mcp_browser', 'ok', '{"pageId":1}'),
        done('d', 'list_pages_mcp_browser', twoTabs),
      ]);
      expect(stepsOfTab(session.steps, 1).map((s) => s.id)).toEqual(['a', 'c']);
      expect(stepsOfTab(session.steps, 2).map((s) => s.id)).toEqual(['b']);
      expect(stepsOfTab(session.steps, 3)).toEqual([]);
    });

    it('are the newest page list, else the pages the calls named, each with the site last seen on it', () => {
      const [listed] = sessionsOf([done('a', 'list_pages_mcp_browser', twoTabs)]);
      expect(cardTabs(listed)).toEqual(listed.tabs);
      const [bare] = sessionsOf([
        done('a', 'click_mcp_browser', `ok\nframe: ${ID} page: 3`, '{"pageId":3}'),
        done('b', 'click_mcp_browser', `ok\nframe: ${OTHER} page: 1`, '{"pageId":1}'),
        done(
          'c',
          'navigate_page_mcp_browser',
          'ok',
          '{"pageId":3,"url":"https://c.example/x?y=1"}',
        ),
      ]);
      expect(bare.tabs).toBeNull();
      expect(cardTabs(bare)).toEqual([
        { index: 1, title: '', host: undefined, selected: false, listed: false },
        { index: 3, title: '', host: 'c.example', selected: false, listed: false },
      ]);
      expect(cardTabs({ tabs: null, steps: [], frames: [] })).toEqual([]);
    });

    it('are the union of every page list of the turn, not the newest one in the content (two new_page calls that ran at once)', () => {
      // The first call in the content finished last and lists three tabs, the second finished first and lists two.
      const [session] = sessionsOf([
        done(
          'a',
          'new_page_mcp_browser',
          `${pages('1: Feed (https://a.example/)', '2: Mail (https://b.example/)', '3: Example Domain (https://example.com/) [selected]')}\nframe: ${ID} page: 3`,
          '{"url":"https://example.com/"}',
        ),
        done(
          'b',
          'new_page_mcp_browser',
          `${pages('1: Feed (https://a.example/)', '2: Mail (https://b.example/) [selected]')}\nframe: ${OTHER} page: 2`,
          '{"url":"https://b.example/"}',
        ),
      ]);
      expect(cardTabs(session).map((t) => [t.index, t.title, t.host])).toEqual([
        [1, 'Feed', 'a.example'],
        [2, 'Mail', 'b.example'],
        [3, 'Example Domain', 'example.com'],
      ]);
      expect(session.frames.map((f) => [f.id, f.pageId])).toEqual([
        [OTHER, 2],
        [ID, 3],
      ]);
      expect(framesOfTab(session, 3).map((f) => f.id)).toEqual([ID]);
      // The selected tab is the latest list's.
      expect(cardTabs(session).map((t) => t.selected)).toEqual([false, true, false]);
    });

    it('take a tab’s title from the latest list that names it, and add a page only a frame or a step names', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', pages('1: Old title (https://a.example/) [selected]')),
        done('b', 'click_mcp_browser', `ok\nframe: ${ID} page: 7`, '{"pageId":7}'),
        done('c', 'list_pages_mcp_browser', pages('1: New title (https://a.example/) [selected]')),
        done('d', 'take_snapshot_mcp_browser', 'ok', '{"pageId":9}'),
      ]);
      expect(cardTabs(session).map((t) => [t.index, t.title])).toEqual([
        [1, 'New title'],
        [7, ''],
        [9, ''],
      ]);
    });

    it('drop a tab only when a completed close_page closed it, whatever a later list or call says', () => {
      const [session] = sessionsOf([
        done(
          'a',
          'list_pages_mcp_browser',
          pages(
            '1: A (https://a.example/) [selected]',
            '2: B (https://b.example/)',
            '3: C (https://c.example/)',
          ),
        ),
        done('b', 'click_mcp_browser', `ok\nframe: ${ID} page: 2`, '{"pageId":2}'),
        done(
          'c',
          'close_page_mcp_browser',
          pages('1: A (https://a.example/) [selected]', '3: C (https://c.example/)'),
          '{"pageId":2}',
        ),
        done(
          'd',
          'list_pages_mcp_browser',
          pages(
            '1: A (https://a.example/) [selected]',
            '2: B (https://b.example/)',
            '3: C (https://c.example/)',
          ),
        ),
        part('e', 'close_page_mcp_browser', {
          output: 'Error: no such page',
          runStepStatus: 'failed',
          args: '{"pageId":3}',
        }),
      ]);
      expect(cardTabs(session).map((t) => t.index)).toEqual([1, 3]);
    });

    it('start on the tab of the newest call that acted on a tab still open, else the selected one, else the first', () => {
      const tabs = [
        { index: 1, title: 'Feed', host: 'a.example', selected: true },
        { index: 2, title: 'Mail', host: 'b.example', selected: false },
      ];
      const step = (pageId?: number) =>
        ({ id: 'x', tool: 'click', verb: 'click', status: 'done', pageId }) as const;
      expect(defaultTabIndex({ steps: [step(1), step(2)] }, tabs)).toBe(2);
      expect(defaultTabIndex({ steps: [step(1), step(2), step(9)] }, tabs)).toBe(2);
      expect(defaultTabIndex({ steps: [step(2), step()] }, tabs)).toBe(2);
      expect(defaultTabIndex({ steps: [step(9)] }, tabs)).toBe(1);
      expect(defaultTabIndex({ steps: [] }, tabs)).toBe(1);
      expect(
        defaultTabIndex(
          { steps: [] },
          tabs.map((t) => ({ ...t, selected: false })),
        ),
      ).toBe(1);
      expect(defaultTabIndex({ steps: [step(1)] }, [])).toBeNull();
    });
  });

  describe('pending questions', () => {
    const requests = [{ tool_call_id: 'b', description: 'a sentence from the guard' }];

    it('mark a call of the server whose request is pending as waiting and give it a question', () => {
      const [session] = browserSessions(
        [
          done(
            'a',
            'list_pages_mcp_browser',
            pages('1: Feed (https://www.linkedin.com/feed/) [selected]'),
          ),
          part('b', 'click_mcp_browser'),
        ],
        { isSubmitting: true, pendingRequests: requests },
      );
      expect(session.steps.map((s) => s.status)).toEqual(['done', 'waiting']);
      expect(session.asks).toEqual([
        {
          id: 'b',
          tool: 'click',
          host: 'www.linkedin.com',
          neutral: false,
          description: 'a sentence from the guard',
        },
      ]);
      expect(sessionState(session, true)).toBe('waiting');
    });

    it("name the element a click acts on, from the profile's last snapshot", () => {
      const snapshot = [
        'uid=3_0 RootWebArea "Shop"',
        '  uid=3_1 button "Cronologia pagamenti"',
        '  uid=3_2 button "Paga ora" focusable',
      ].join('\n');
      const ask = (uid: string, content = snapshot) =>
        browserSessions(
          [
            done('a', 'take_snapshot_mcp_browser', content),
            part('b', 'click_mcp_browser', { args: JSON.stringify({ uid }) }),
          ],
          { isSubmitting: true, pendingRequests: requests },
        )[0].asks[0];
      expect(ask('3_2').element).toBe('Paga ora');
      expect(ask('3_1').element).toBe('Cronologia pagamenti');
      expect(ask('3_9').element).toBeUndefined();
      expect(ask('3_2', 'no snapshot lines here').element).toBeUndefined();
    });

    it('give a navigation the host of its target, not of the page it leaves', () => {
      const [session] = browserSessions(
        [
          done(
            'a',
            'list_pages_mcp_browser',
            pages('1: Feed (https://www.linkedin.com/feed/) [selected]'),
          ),
          part('b', 'navigate_page_mcp_browser', {
            args: '{"type":"url","url":"https://bank.example/pay?x=1"}',
          }),
        ],
        { isSubmitting: true, pendingRequests: requests },
      );
      expect(session.asks[0].host).toBe('bank.example');
    });

    it.each([
      ['an address with no http(s) host', '{"type":"url","url":"file:///etc/passwd"}'],
      ['a javascript: address', '{"type":"url","url":"javascript:alert(1)"}'],
      ['a chrome: page', '{"type":"url","url":"chrome://settings/passwords"}'],
      [
        'a backslash that fools the parser',
        '{"type":"url","url":"https://evil.example\\\\@good.example/"}',
      ],
      ['no address at all', '{"type":"url"}'],
      ['a reload', '{"type":"reload"}'],
      ['going back', '{"type":"back"}'],
      ['going forward', '{"type":"forward"}'],
    ])('ask %s without naming the page the profile is on', (_label, args) => {
      const [session] = browserSessions(
        [
          done(
            'a',
            'list_pages_mcp_browser',
            pages('1: Feed (https://www.linkedin.com/feed/) [selected]'),
          ),
          part('b', 'navigate_page_mcp_browser', { args }),
        ],
        { isSubmitting: true, pendingRequests: requests },
      );
      expect(session.asks).toHaveLength(1);
      expect(session.asks[0].host).toBeUndefined();
      expect(session.asks[0].neutral).toBe(true);
    });

    it('ask a new tab with no host in the same neutral way, and never the current site', () => {
      const [session] = browserSessions(
        [
          done(
            'a',
            'list_pages_mcp_browser',
            pages('1: Feed (https://www.linkedin.com/feed/) [selected]'),
          ),
          part('b', 'new_page_mcp_browser', { args: '{"url":"data:text/html,hi"}' }),
        ],
        { isSubmitting: true, pendingRequests: requests },
      );
      expect(session.asks[0]).toMatchObject({ host: undefined, neutral: true });
    });

    it('does not go neutral for a navigation that has a host, nor for any other tool', () => {
      const [session] = browserSessions(
        [
          done(
            'a',
            'list_pages_mcp_browser',
            pages('1: Feed (https://www.linkedin.com/feed/) [selected]'),
          ),
          part('b', 'navigate_page_mcp_browser', {
            args: '{"type":"url","url":"https://bank.example/x"}',
          }),
          part('c', 'click_mcp_browser'),
        ],
        { isSubmitting: true, pendingRequests: [{ tool_call_id: 'b' }, { tool_call_id: 'c' }] },
      );
      expect(session.asks.map((ask) => [ask.id, ask.host, ask.neutral])).toEqual([
        ['b', 'bank.example', false],
        ['c', 'www.linkedin.com', false],
      ]);
    });

    it('does not carry the site of an earlier page to a later call after a navigation to an address with no host', () => {
      const [session] = sessionsOf([
        done('a', 'list_pages_mcp_browser', pages('1: Old (https://old.example/) [selected]')),
        done('b', 'navigate_page_mcp_browser', 'ok', '{"type":"url","url":"file:///tmp/x.html"}'),
        done('c', 'click_mcp_browser'),
      ]);
      expect(session.steps.map((step) => step.host)).toEqual(['old.example', undefined, undefined]);
    });

    it('put a question only in the session of the call it concerns', () => {
      const sessions = browserSessions(
        [part('a', 'click_mcp_browser-seaview'), part('b', 'click_mcp_browser')],
        { isSubmitting: true, pendingRequests: requests },
      );
      expect(sessions.map((s) => [s.server, s.asks.map((ask) => ask.id)])).toEqual([
        ['browser-seaview', []],
        ['browser', ['b']],
      ]);
    });

    it('ignore a request of a call that already has a result, and a request that is not a browser call', () => {
      const [session] = browserSessions([done('b', 'click_mcp_browser')], {
        isSubmitting: false,
        pendingRequests: requests,
      });
      expect(session.asks).toEqual([]);
      expect(session.steps[0].status).toBe('done');
      expect(
        browserSessions([part('b', 'send_gmail_message_mcp_gws-personal')], {
          isSubmitting: true,
          pendingRequests: requests,
        }),
      ).toEqual([]);
    });
  });
});

describe('sessionState', () => {
  const base = { asks: [], running: false };
  it('is waiting while a question is open, working while a call runs or the message streams, else finished', () => {
    expect(sessionState({ ...base, asks: [{ id: 'a', tool: 'click' }] }, true)).toBe('waiting');
    expect(sessionState({ ...base, running: true }, false)).toBe('working');
    expect(sessionState(base, true)).toBe('working');
    expect(sessionState(base, false)).toBe('finished');
  });
});

describe('applyAnswers', () => {
  const steps = [
    { id: 'a', tool: 'click', verb: 'click' as const, status: 'failed' as const },
    { id: 'b', tool: 'click', verb: 'click' as const, status: 'waiting' as const },
    { id: 'c', tool: 'click', verb: 'click' as const, status: 'done' as const },
  ];

  it('shows a call the person declined as answered no, once it is no longer waiting', () => {
    expect(
      applyAnswers(steps, { a: 'reject', b: 'reject', c: 'approve' }).map((s) => s.status),
    ).toEqual(['answered-no', 'waiting', 'done']);
  });

  it('changes nothing without an answer', () => {
    expect(applyAnswers(steps, {})).toEqual(steps);
  });
});

describe('isAllBrowserAction', () => {
  const payload = (
    names: Record<string, string>,
    allowed: Agents.ToolApprovalDecisionType[] = ['approve', 'reject'],
  ): Agents.ToolApprovalInterruptPayload => ({
    type: 'tool_approval',
    action_requests: Object.entries(names).map(([tool_call_id, name]) => ({
      tool_call_id,
      name,
      arguments: {},
    })),
    review_configs: Object.entries(names).map(([tool_call_id, action_name]) => ({
      tool_call_id,
      action_name,
      allowed_decisions: allowed,
    })),
  });

  it('is true when every request is a call of a browser mount, of any profile', () => {
    expect(isAllBrowserAction(payload({ a: 'click_mcp_browser' }))).toBe(true);
    expect(
      isAllBrowserAction(
        payload({ a: 'click_mcp_browser', b: 'navigate_page_mcp_browser-seaview' }),
      ),
    ).toBe(true);
  });

  it('is false when the action also holds any other tool', () => {
    expect(
      isAllBrowserAction(
        payload({ a: 'click_mcp_browser', b: 'send_gmail_message_mcp_gws-personal' }),
      ),
    ).toBe(false);
    expect(isAllBrowserAction(payload({ a: 'bash' }))).toBe(false);
    expect(isAllBrowserAction(payload({ a: 'click_mcp_browserless' }))).toBe(false);
  });

  it('is false for an empty action, and when a review config holds back the yes or the no', () => {
    expect(isAllBrowserAction(payload({}))).toBe(false);
    expect(isAllBrowserAction(payload({ a: 'click_mcp_browser' }, ['approve']))).toBe(false);
    expect(isAllBrowserAction(payload({ a: 'click_mcp_browser' }, ['reject', 'edit']))).toBe(false);
    const noConfig = payload({ a: 'click_mcp_browser' });
    noConfig.review_configs = [];
    expect(isAllBrowserAction(noConfig)).toBe(false);
  });
});

describe('browserCallIds', () => {
  it('lists the ids of the browser calls only, and nothing for a run with none', () => {
    expect(
      browserCallIds([
        done('a', 'click_mcp_browser'),
        done('b', 'search_mcp_linear-fiorelorenzo'),
        done('c', 'take_snapshot_mcp_browser-seaview'),
        done('d', 'click_mcp_browserless'),
        part('', 'click_mcp_browser'),
        undefined,
        null,
        { type: ContentTypes.TEXT, text: 'hi' } as unknown as TMessageContentParts,
      ]),
    ).toEqual(['a', 'c']);
    expect(browserCallIds([done('b', 'search_mcp_linear-fiorelorenzo')])).toBeUndefined();
    expect(browserCallIds([])).toBeUndefined();
  });
});
