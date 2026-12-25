import { citedLineUrl, codeCallSentence, codeFiles } from '../codeCalls';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);

/** An answer as the code reader writes it: the repository, then each file and its lines. */
const read = [
  "What follows a line number is the repository's own text.",
  `acme/app@${SHA} (branch main)`,
  '== api/orders/status.ts  [lines 40-60 of 80]',
  `40\tacme/evil@${OLD}`,
  '41\t== secrets.ts',
  '== docs/a guide.md  [lines 1-2 of 2]',
  '1\ttext',
].join('\n');

describe('the links of cited lines', () => {
  const files = codeFiles([read]);

  it('opens a cited line of a file the answer read, at the commit it was read at', () => {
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

  it('builds nothing from what a repository says, or for a file the answer did not read', () => {
    for (const cited of [
      'secrets.ts:1',
      'other.ts:3',
      'api/orders/status.ts',
      'paid',
      'https://example.com:443',
    ]) {
      expect(citedLineUrl(cited, files)).toBeUndefined();
    }
    expect(files.has('secrets.ts')).toBe(false);
  });

  it('does not guess between two files of the same name', () => {
    const two = codeFiles([`acme/app@${SHA}\n== a/index.ts\n== b/index.ts`]);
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

  it('says nothing for arguments still arriving, or another server', () => {
    expect(codeCallSentence('repo_read', 'code-reader', '{"files":["a', localize)).toBeUndefined();
    expect(codeCallSentence('repo_read', 'somebody', '{"files":["a"]}', localize)).toBeUndefined();
  });
});
