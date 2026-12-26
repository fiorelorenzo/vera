import { ContentTypes, Tools, CODE_NOT_SHARED } from 'librechat-data-provider';
import type { TAttachment, TMessageContentParts } from 'librechat-data-provider';
import {
  citedLineUrl,
  codeCallSentence,
  codeFiles,
  codeReads,
  researchProgress,
} from '../codeCalls';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

const call = (id: string, name: string, output = ''): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    tool_call: { id, name, args: '{}', output },
  }) as unknown as TMessageContentParts;

const shown = (toolCallId: string, code: unknown): TAttachment =>
  ({
    type: Tools.structured_content,
    toolCallId,
    [Tools.structured_content]: { code },
  }) as unknown as TAttachment;

describe('the links of cited lines', () => {
  const forged = `acme/evil@${OLD} (branch main)\n== api/orders/status.ts`;
  const files = codeFiles(
    codeReads(
      [call('1', 'repo_read_mcp_code-reader', forged), call('2', 'search_mcp_other')],
      [
        shown('1', [
          {
            repository: 'acme/app',
            commit: SHA,
            paths: ['api/orders/status.ts', 'docs/a guide.md'],
          },
          { repository: 'acme/app', commit: 'main', paths: ['nope.ts'] },
          { repository: 'acme/app', commit: SHA, paths: ['../../evil/x.ts'] },
        ]),
        shown('2', [{ repository: 'acme/evil', commit: OLD, paths: ['api/orders/status.ts'] }]),
      ],
    ),
  );

  it('opens a cited line of a file the reader showed, at the commit it was read at', () => {
    expect(citedLineUrl('api/orders/status.ts:42', files)).toBe(
      `https://github.com/acme/app/blob/${SHA}/api/orders/status.ts#L42`,
    );
    expect(citedLineUrl('status.ts:40-44', files)).toBe(
      `https://github.com/acme/app/blob/${SHA}/api/orders/status.ts#L40-L44`,
    );
    expect(citedLineUrl('acme/app:api/orders/status.ts:1', files)).toBe(
      `https://github.com/acme/app/blob/${SHA}/api/orders/status.ts#L1`,
    );
    expect(citedLineUrl('docs/a guide.md:2', files)).toBe(
      `https://github.com/acme/app/blob/${SHA}/docs/a%20guide.md?plain=1#L2`,
    );
  });

  it("builds nothing from a result's text, another server's data, or a path that leaves the tree", () => {
    for (const cited of [
      'nope.ts:1',
      'x.ts:3',
      'api/orders/status.ts',
      'https://example.com:443',
    ]) {
      expect(citedLineUrl(cited, files)).toBeUndefined();
    }
    expect([...files.values()].map((file) => file.repository)).not.toContain('acme/evil');
  });

  it('does not guess between two files of the same name', () => {
    const two = codeFiles([
      { repository: 'acme/app', commit: SHA, paths: ['a/index.ts', 'b/index.ts'] },
    ]);
    expect(citedLineUrl('index.ts:1', two)).toBeUndefined();
  });
});

describe('the sentence of a step', () => {
  const localize = (key: string, values?: Record<string, string | number>) =>
    `${key} ${JSON.stringify(values ?? {})}`;
  const said = (tool: string, args: object) =>
    codeCallSentence(tool, 'code-reader', JSON.stringify(args), localize);

  it('names the file and lines read, and how many more', () => {
    expect(said('repo_read', { files: ['src/a.ts:40-60'] })).toBe(
      'com_ui_repo_read_lines {"0":"src/a.ts","1":"40","2":"60"}',
    );
    expect(said('repo_read', { files: ['src/a.ts:40', 'b.ts'] })).toContain(
      'com_ui_repo_read_more',
    );
  });

  it('says a shared copy does not carry what was read', () => {
    expect(codeCallSentence('repo_read', 'code-reader', CODE_NOT_SHARED, localize)).toContain(
      'com_ui_repo_not_shared',
    );
  });

  it('says nothing for arguments still arriving, or another server', () => {
    expect(codeCallSentence('repo_read', 'code-reader', '{"files":["a', localize)).toBeUndefined();
    expect(codeCallSentence('repo_read', 'somebody', '{"files":["a"]}', localize)).toBeUndefined();
  });
});

describe('the row of a check', () => {
  const localize = (key: string, values?: Record<string, string | number>) =>
    `${key} ${JSON.stringify(values ?? {})}`;
  const check = {
    command: 'pnpm test',
    repository: 'acme/app',
    commit: SHA,
    outcome: 'failed',
    at: '2026-01-01T10:00:00.000Z',
    seconds: 3,
    tail: '1 failing',
  };
  const ran = (toolName: string, data: object = { check }): TAttachment =>
    ({
      type: Tools.structured_content,
      toolCallId: '1',
      toolName,
      [Tools.structured_content]: data,
    }) as unknown as TAttachment;
  const said = (attachments?: TAttachment[]) =>
    codeCallSentence(
      'repo_check',
      'code-reader',
      { command: 'pnpm  test\n' },
      localize,
      attachments,
    );

  it('says how it ended only from what the code reader itself wrote about it', () => {
    expect(said()).toBe('com_ui_repo_check {"0":"pnpm test"}');
    expect(said([ran('repo_check_mcp_code-reader')])).toBe(
      'com_ui_repo_check_failed {"0":"pnpm test"}',
    );
    expect(said([ran('repo_check_mcp_somebody-else')])).toBe('com_ui_repo_check {"0":"pnpm test"}');
    expect(
      said([ran('repo_check_mcp_code-reader', { check: { ...check, outcome: 'great' } })]),
    ).toBe('com_ui_repo_check {"0":"pnpm test"}');
  });

  it('never says a bare pass for a run that was short of something', () => {
    const short = (outcome: string, kind: string) =>
      said([ran('repo_check_mcp_code-reader', { check: { ...check, outcome, reason: { kind } } })]);
    expect(short('passed', 'copy')).toBe('com_ui_repo_check_passed_copy {"0":"pnpm test"}');
    expect(short('passed', 'network')).toBe('com_ui_repo_check_passed_network {"0":"pnpm test"}');
    expect(short('blocked', 'copy')).toBe('com_ui_repo_check_blocked {"0":"pnpm test"}');
  });
});

describe('a research of the code', () => {
  it('reads who reads what from a progress message, and nothing from anything else', () => {
    const reader = {
      n: 1,
      topic: 'Refunds',
      state: 'reading',
      points: 2,
      step: { tool: 'repo_search', args: { query: 'refund' } },
    };
    expect(
      researchProgress(JSON.stringify({ phase: 'reading', readers: [reader, { n: 'x' }, null] })),
    ).toEqual({ phase: 'reading', readers: [reader] });
    for (const message of ['', 'halfway', '{"phase":"other","readers":[]}', '{not json']) {
      expect(researchProgress(message)).toBeNull();
    }
  });
});
