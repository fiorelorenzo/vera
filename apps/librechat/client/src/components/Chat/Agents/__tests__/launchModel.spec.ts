import type { TenantRun } from '~/hooks/useTenantRuns';
import {
  AGENT_START_TOOL,
  cardView,
  kindOfStartTool,
  reportLine,
  seedFromOutput,
  seedFromStructured,
} from '../launchModel';
import type { LaunchSeed } from '../launchModel';
import { runCost } from '../agentModel';

const seed = (overrides: Partial<LaunchSeed> = {}): LaunchSeed => ({
  identifier: 'LOR-1',
  kind: 'issue',
  title: 'Fix the login',
  repo: 'assistant',
  branch: 'agent/lor-1',
  state: 'starting',
  conversationId: null,
  ...overrides,
});

const run = (overrides: Partial<TenantRun> = {}): TenantRun => ({
  identifier: 'LOR-1',
  kind: 'issue',
  repo: 'assistant',
  subject: 'Fix the login (live)',
  status: 'running',
  waitingOn: null,
  report: null,
  conversationId: null,
  startedAt: '2026-10-22T10:00:00.000Z',
  endedAt: null,
  exitCode: null,
  branch: 'agent/lor-1',
  usage: null,
  liveUsage: null,
  seen: false,
  ...overrides,
});

describe('AGENT_START_TOOL', () => {
  it('matches the three start tools as mounted, on the dispatch server only', () => {
    expect(AGENT_START_TOOL.test('issue_mcp_dispatch')).toBe(true);
    expect(AGENT_START_TOOL.test('repo_task_mcp_dispatch')).toBe(true);
    expect(AGENT_START_TOOL.test('research_mcp_dispatch')).toBe(true);
    expect(AGENT_START_TOOL.test('dispatch_research_mcp_dispatch')).toBe(true);
    expect(AGENT_START_TOOL.test('research_mcp_linear-fiorelorenzo')).toBe(false);
    expect(AGENT_START_TOOL.test('list_research_mcp_dispatch')).toBe(false);
    expect(AGENT_START_TOOL.test('dispatch_repo_task_mcp_dispatch')).toBe(true);
    expect(AGENT_START_TOOL.test('list_runs_mcp_dispatch')).toBe(false);
    expect(AGENT_START_TOOL.test('issue_mcp_linear-fiorelorenzo')).toBe(false);
    expect(AGENT_START_TOOL.test('get_issue_mcp_dispatch')).toBe(false);
  });
});

describe('seedFromStructured', () => {
  it('reads every field of a valid start', () => {
    expect(
      seedFromStructured({
        runId: 'r-1',
        identifier: 'LOR-714',
        kind: 'issue',
        title: 'Chips over the composer',
        repo: 'assistant',
        branch: 'agent/lor-714',
        state: 'starting',
        conversationId: '11111111-1111-4111-8111-111111111111',
      }),
    ).toEqual({
      identifier: 'LOR-714',
      kind: 'issue',
      title: 'Chips over the composer',
      repo: 'assistant',
      branch: 'agent/lor-714',
      state: 'starting',
      conversationId: '11111111-1111-4111-8111-111111111111',
    });
  });

  it('needs only the identifier; the rest is null', () => {
    expect(seedFromStructured({ identifier: 'LOR-1' })).toEqual({
      identifier: 'LOR-1',
      kind: null,
      title: null,
      repo: null,
      branch: null,
      state: null,
      conversationId: null,
    });
  });

  it.each([
    ['not an object', 'LOR-1'],
    ['null', null],
    ['an array', [{ identifier: 'LOR-1' }]],
    ['no identifier', { title: 'x' }],
    ['a numeric identifier', { identifier: 12 }],
    ['an empty identifier', { identifier: '' }],
    ['a path in the identifier', { identifier: '../x' }],
    ['a space in the identifier', { identifier: 'LOR 1' }],
    ['markup in the identifier', { identifier: '<b>1</b>' }],
    ['an identifier of 65 characters', { identifier: 'a'.repeat(65) }],
  ])('refuses %s', (_name, value) => {
    expect(seedFromStructured(value)).toBeNull();
  });

  it('accepts an identifier of exactly 64 characters', () => {
    expect(seedFromStructured({ identifier: 'a'.repeat(64) })?.identifier).toHaveLength(64);
  });

  it('cleans hostile text: control and bidi characters become spaces, whitespace collapses', () => {
    const seeded = seedFromStructured({
      identifier: 'LOR-1',
      title: '  Fix\u202Ethe\u0000login\u200B\n\n now  ',
      repo: 'a\u0007b',
    });
    expect(seeded?.title).toBe('Fix the login now');
    expect(seeded?.repo).toBe('a b');
  });

  it('turns a field that is blank after cleaning, or not a string, into null', () => {
    const seeded = seedFromStructured({
      identifier: 'LOR-1',
      title: ' \u200B\n ',
      repo: 42,
      branch: { x: 1 },
    });
    expect(seeded?.title).toBeNull();
    expect(seeded?.repo).toBeNull();
    expect(seeded?.branch).toBeNull();
  });

  it('bounds long fields, marking the cut', () => {
    const seeded = seedFromStructured({
      identifier: 'LOR-1',
      title: 'T'.repeat(5000),
      repo: 'r'.repeat(500),
      branch: 'b'.repeat(500),
      state: 's'.repeat(500),
      conversationId: 'c'.repeat(500),
    });
    expect(seeded?.title).toHaveLength(160);
    expect(seeded?.repo).toHaveLength(64);
    expect(seeded?.branch).toHaveLength(96);
    expect(seeded?.state).toHaveLength(32);
    expect(seeded?.conversationId).toHaveLength(64);
    expect(seeded?.title?.endsWith('\u2026')).toBe(true);
  });
});

describe('seedFromOutput', () => {
  it('reads the identifier and branch out of the text the dispatch tool returns', () => {
    const output = JSON.stringify({
      ok: true,
      runId: 'run-9',
      identifier: 'LOR-9',
      branch: 'agent/lor-9',
      title: 'ignored: the text has no title the card trusts',
    });
    expect(seedFromOutput(output)).toEqual({
      identifier: 'LOR-9',
      kind: null,
      title: null,
      repo: null,
      branch: 'agent/lor-9',
      state: null,
      conversationId: null,
    });
  });

  it('does not take a conversation id from the text', () => {
    const output = JSON.stringify({
      identifier: 'LOR-9',
      conversationId: '11111111-1111-4111-8111-111111111111',
    });
    expect(seedFromOutput(output)?.conversationId).toBeNull();
  });

  it.each([
    ['undefined', undefined],
    ['a number', 12],
    ['an empty string', ''],
    ['text that is not JSON', 'Started LOR-9 on a branch'],
    ['a JSON array', '[{"identifier":"LOR-9"}]'],
    ['a JSON string', '"LOR-9"'],
    ['a JSON object with no identifier', '{"branch":"b"}'],
    ['a JSON object with a hostile identifier', '{"identifier":"../../etc"}'],
  ])('yields null for %s', (_name, output) => {
    expect(seedFromOutput(output)).toBeNull();
  });

  it('yields null for an output over 20,000 characters, even when it is valid JSON', () => {
    const big = JSON.stringify({ identifier: 'LOR-9', pad: 'x'.repeat(20_000) });
    expect(big.length).toBeGreaterThan(20_000);
    expect(seedFromOutput(big)).toBeNull();
  });
});

describe('reportLine', () => {
  it('returns the first non-empty line', () => {
    expect(reportLine('\n\nShipped the chips.\nSecond line')).toBe('Shipped the chips.');
  });

  it('cuts a heading mark, a list bullet and a quote mark', () => {
    expect(reportLine('## Summary')).toBe('Summary');
    expect(reportLine('- did it')).toBe('did it');
    expect(reportLine('* did it')).toBe('did it');
    expect(reportLine('> quoted')).toBe('quoted');
  });

  it('strips emphasis, code ticks, headings and list markers', () => {
    expect(reportLine('Fatto: In packages/x ci sono **22 file**')).toBe(
      'Fatto: In packages/x ci sono 22 file',
    );
    expect(reportLine('## **Done** with `a.ts` and _b_')).toBe('Done with a.ts and b');
    expect(reportLine('1. [link](http://x.y) text')).toBe('link text');
  });

  it('bounds the line to 140 characters', () => {
    const line = reportLine('x'.repeat(1000));
    expect(line).toHaveLength(140);
    expect(line?.endsWith('\u2026')).toBe(true);
  });

  it('is null for nothing to say', () => {
    expect(reportLine(null)).toBeNull();
    expect(reportLine(undefined)).toBeNull();
    expect(reportLine('')).toBeNull();
    expect(reportLine(' \n \n')).toBeNull();
  });

  it('reads only the first 4000 characters', () => {
    expect(reportLine(`${'\n'.repeat(4000)}late line`)).toBeNull();
  });
});

describe('cardView', () => {
  it('shows only the seed as working, with the starting line, until the list has the run', () => {
    const view = cardView(seed(), null, false);
    expect(view).toMatchObject({
      identifier: 'LOR-1',
      state: 'running',
      title: 'Fix the login',
      repo: 'assistant',
      branch: 'agent/lor-1',
      line: { key: 'com_ui_agents_card_line_starting' },
      canOpen: false,
      source: 'seed',
      startedAt: null,
      endedAt: null,
    });
  });

  it('reads a seed with no state as starting too, and a seed that already runs as working', () => {
    expect(cardView(seed({ state: null }), null, false).line.key).toBe(
      'com_ui_agents_card_line_starting',
    );
    expect(cardView(seed({ state: 'running' }), null, false).line.key).toBe(
      'com_ui_agents_card_line_working',
    );
  });

  it('reads a seed whose own state is a failure as failed, still not openable', () => {
    const view = cardView(seed({ state: 'failed' }), null, false);
    expect(view.state).toBe('failed');
    expect(view.canOpen).toBe(false);
  });

  it('falls back to the identifier for a title when neither seed nor run has one', () => {
    expect(cardView(seed({ title: null }), null, false).title).toBe('LOR-1');
  });

  describe('once the run is live', () => {
    it('takes over from the seed: state, source, times, openable', () => {
      const view = cardView(seed(), run({ endedAt: null }), false);
      expect(view).toMatchObject({
        state: 'running',
        source: 'live',
        canOpen: true,
        startedAt: '2026-10-22T10:00:00.000Z',
        line: { key: 'com_ui_agents_card_line_working' },
      });
    });

    it('keeps the seed title, and takes repo and branch from the run', () => {
      const view = cardView(
        seed({ repo: 'old', branch: 'old' }),
        run({ repo: 'seaview', branch: 'agent/new' }),
        true,
      );
      expect(view.title).toBe('Fix the login');
      expect(view.repo).toBe('seaview');
      expect(view.branch).toBe('agent/new');
    });

    it('uses the run title when the seed has none', () => {
      expect(cardView(seed({ title: null }), run(), true).title).toBe('Fix the login (live)');
    });

    it('falls back to the seed repo and branch when the run has none', () => {
      const view = cardView(seed(), run({ repo: null, branch: null }), true);
      expect(view.repo).toBe('assistant');
      expect(view.branch).toBe('agent/lor-1');
    });

    it('is live even when the list is not settled', () => {
      expect(cardView(seed(), run(), false).source).toBe('live');
    });

    it('asks a question for a plain question', () => {
      const view = cardView(
        seed(),
        run({
          status: 'waiting',
          waitingOn: { question: 'Which month?', options: null, askedAt: 'x', kind: 'question' },
        }),
        true,
      );
      expect(view.state).toBe('waiting');
      expect(view.line).toEqual({
        key: 'com_ui_agents_card_line_question',
        arg: 'Which month?',
      });
    });

    it.each([
      ['question', 'com_ui_agents_card_line_question_blank'],
      ['gate', 'com_ui_agents_card_line_permission_blank'],
    ] as const)(
      'a %s with no text of its own takes the sentence that has no argument',
      (kind, key) => {
        const view = cardView(
          seed(),
          run({
            status: 'waiting',
            waitingOn: { question: '   ', options: null, askedAt: 'x', kind },
          }),
          true,
        );
        expect(view.line).toEqual({ key });
      },
    );

    it('reads a wait with no kind (an older dispatch) as a question', () => {
      const view = cardView(
        seed(),
        run({ status: 'waiting', waitingOn: { question: 'Go?', options: null, askedAt: 'x' } }),
        true,
      );
      expect(view.line.key).toBe('com_ui_agents_card_line_question');
    });

    it.each(['gate', 'handoff', 'password'] as const)('asks for permission for a %s', (kind) => {
      const view = cardView(
        seed(),
        run({
          status: 'waiting',
          waitingOn: { question: 'Run the migration?', options: null, askedAt: 'x', kind },
        }),
        true,
      );
      expect(view.line).toEqual({
        key: 'com_ui_agents_card_line_permission',
        arg: 'Run the migration?',
      });
    });

    it('cleans and bounds the question it quotes', () => {
      const view = cardView(
        seed(),
        run({
          status: 'waiting',
          waitingOn: { question: `A\u202E${'q'.repeat(500)}`, options: null, askedAt: 'x' },
        }),
        true,
      );
      expect(view.line.arg).toHaveLength(140);
      expect(view.line.arg).not.toContain('\u202E');
    });

    it('quotes the first line of the report when it finished', () => {
      const view = cardView(
        seed(),
        run({
          status: 'finished',
          endedAt: '2026-10-22T10:30:00.000Z',
          report: '## Shipped\nmore text',
        }),
        true,
      );
      expect(view.state).toBe('finished');
      expect(view.endedAt).toBe('2026-10-22T10:30:00.000Z');
      expect(view.line).toEqual({ key: 'com_ui_agents_card_line_finished', arg: 'Shipped' });
    });

    it('says plainly that it finished when there is no report', () => {
      const view = cardView(seed(), run({ status: 'finished', report: ' \n' }), true);
      expect(view.line).toEqual({ key: 'com_ui_agents_card_line_finished_plain' });
    });

    it('reads failed and stopped', () => {
      expect(cardView(seed(), run({ status: 'failed' }), true)).toMatchObject({
        state: 'failed',
        line: { key: 'com_ui_agents_card_line_failed' },
      });
      expect(cardView(seed(), run({ status: 'stopped' }), true)).toMatchObject({
        state: 'stopped',
        line: { key: 'com_ui_agents_card_line_stopped' },
      });
    });
  });

  it('closes a run the settled list does not have: no Open, the gone line, the seed as source', () => {
    const view = cardView(seed(), null, true);
    expect(view).toMatchObject({
      state: 'closed',
      canOpen: false,
      source: 'seed',
      line: { key: 'com_ui_agents_card_gone_line' },
      title: 'Fix the login',
    });
  });

  it('keeps the seed for a list that is not settled, even one that has no such run', () => {
    expect(cardView(seed(), null, false)).toMatchObject({
      state: 'running',
      canOpen: false,
      source: 'seed',
    });
  });

  describe('a research', () => {
    const research = (overrides: Partial<TenantRun> = {}) =>
      run({ kind: 'research', repo: null, branch: null, ...overrides });

    it('takes its kind from the run, else the seed, else the start tool, else it is an issue', () => {
      expect(cardView(seed({ kind: null }), research(), true).kind).toBe('research');
      expect(cardView(seed({ kind: 'research' }), null, false).kind).toBe('research');
      expect(cardView(seed({ kind: null }), null, false, 'research').kind).toBe('research');
      expect(cardView(seed({ kind: null }), null, false).kind).toBe('issue');
      expect(cardView(seed({ kind: 'task' }), run({ kind: 'task' }), true).kind).toBe('task');
    });

    it('has no repo and no branch line, whatever the record says', () => {
      const view = cardView(
        seed({ kind: 'research', repo: 'assistant', branch: 'agent/x' }),
        research({ repo: 'assistant', branch: 'agent/x' }),
        true,
      );
      expect(view).toMatchObject({ kind: 'research', repo: null, branch: null });
      expect(cardView(seed({ kind: 'research' }), null, false)).toMatchObject({
        repo: null,
        branch: null,
      });
      expect(cardView(seed({ kind: 'research' }), null, true)).toMatchObject({
        state: 'closed',
        repo: null,
        branch: null,
      });
    });

    it('says it finished the research when the report has no first line to quote', () => {
      expect(cardView(seed(), research({ status: 'finished' }), true).line.key).toBe(
        'com_ui_agents_card_line_finished_research',
      );
      expect(cardView(seed(), run({ status: 'finished' }), true).line.key).toBe(
        'com_ui_agents_card_line_finished_plain',
      );
      expect(
        cardView(seed(), research({ status: 'finished', report: '# Answer' }), true).line,
      ).toEqual({ key: 'com_ui_agents_card_line_finished', arg: 'Answer' });
    });
  });
});

describe('kindOfStartTool', () => {
  it('names a research by its mounted tool, and nothing else', () => {
    expect(kindOfStartTool('research_mcp_dispatch')).toBe('research');
    expect(kindOfStartTool('dispatch_research_mcp_dispatch')).toBe('research');
    expect(kindOfStartTool('issue_mcp_dispatch')).toBeNull();
    expect(kindOfStartTool('repo_task_mcp_dispatch')).toBeNull();
    expect(kindOfStartTool('research_mcp_other')).toBeNull();
    expect(kindOfStartTool(undefined)).toBeNull();
  });
});

describe('runCost (LOR-724)', () => {
  const over = { status: 'finished' as const, liveUsage: null };

  it('is live while the agent runs and reports a cost', () => {
    expect(runCost(run({ liveUsage: { costUsd: 0.2 } }))).toEqual({ kind: 'live', costUsd: 0.2 });
  });

  it('is the final cost once the agent ended, whatever progress it left', () => {
    expect(runCost(run({ ...over, usage: { costUsd: 0.5 }, liveUsage: { costUsd: 0.2 } }))).toEqual(
      {
        kind: 'final',
        costUsd: 0.5,
      },
    );
  });

  it('is final for an issue run whose agent ended while the run waits for its PR', () => {
    expect(runCost(run({ status: 'running', usage: { costUsd: 0.7 } }))).toEqual({
      kind: 'final',
      costUsd: 0.7,
    });
  });

  it('says the agent reported none, not zero, for an ended agent without a cost', () => {
    expect(runCost(run({ ...over, usage: null }))).toEqual({ kind: 'none', live: false });
    expect(runCost(run({ ...over, usage: { costUsd: null, inputTokens: 5 } }))).toEqual({
      kind: 'none',
      live: false,
    });
  });

  it('says none yet for a running agent that has reported no cost', () => {
    expect(runCost(run())).toEqual({ kind: 'none', live: true });
    expect(runCost(run({ liveUsage: { costUsd: null, used: 10 } }))).toEqual({
      kind: 'none',
      live: true,
    });
  });

  it('keeps a reported zero as a cost, and ignores a cost that is not a number', () => {
    expect(runCost(run({ ...over, usage: { costUsd: 0 } }))).toEqual({ kind: 'final', costUsd: 0 });
    expect(runCost(run({ ...over, usage: { costUsd: Number.NaN } }))).toEqual({
      kind: 'none',
      live: false,
    });
  });

  it('is on the card view only once the card knows its run', () => {
    expect(cardView(seed(), null, false).cost).toBeNull();
    expect(cardView(seed(), null, true).cost).toBeNull();
    expect(cardView(seed(), run({ liveUsage: { costUsd: 0.1 } }), true).cost).toEqual({
      kind: 'live',
      costUsd: 0.1,
    });
  });
});
