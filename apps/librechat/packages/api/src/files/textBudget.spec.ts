import { Constants } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import { hasWorkspaceTools, markFilesReadInPart } from './textBudget';
import { extractFileContext } from './context';
import { countTokens } from '~/utils/tokenizer';

/** One request is one turn; the budget and the token limit are the installation's defaults. */
const turn = () => ({ config: {} }) as ServerRequest;

const HEADER = 'id,name,amount';

/** An invented table of about `chars` characters. */
function csv(id: string, chars: number) {
  const row = (index: number) => `${index},homebase item ${index},${index % 97}`;
  const rows = [HEADER];
  for (let index = 1, length = HEADER.length; length < chars; index++) {
    rows.push(row(index));
    length += rows[rows.length - 1].length + 1;
  }
  const text = rows.join('\n');
  return {
    file_id: id,
    filename: `${id}.csv`,
    type: 'text/csv',
    bytes: text.length,
    llmDeliveryPath: 'text',
    text,
  };
}

const read = (
  req: ServerRequest,
  attachments: Parameters<typeof extractFileContext>[0]['attachments'],
  hasWorkspace = true,
) => extractFileContext({ req, attachments, hasWorkspace, tokenCountFn: countTokens });

describe('a file whose text does not fit the turn', () => {
  it('names a 10 MB CSV with its header and first rows, and sends a bounded number of tokens', async () => {
    const req = turn();
    const context = (await read(req, [csv('big', 10 * 1024 * 1024)])) as string;

    expect(context).toContain('text/csv, 10.0 MB, file_id: big');
    expect(context).toContain(`${HEADER}\n1,homebase item 1,1\n`);
    expect(context).toContain('5,homebase item 5,5');
    expect(context).not.toContain('6,homebase item 6,6');
    expect(context).toContain('workspace_save_attachment');
    expect(await countTokens(context)).toBeLessThan(600);
    expect(markFilesReadInPart(req, [{ file_id: 'big' }])).toEqual([
      { file_id: 'big', readInPart: true },
    ]);
  });

  it('says a 31 MB one cannot be opened in the workspace, from the head of its text kept at upload', async () => {
    const whole = csv('huge', 4_000);
    const context = await read(turn(), [
      { ...whole, bytes: 31 * 1024 * 1024, metadata: { textPartial: true } },
    ]);

    expect(context).toContain('31.0 MB');
    expect(context).toContain('over the 25 MB a workspace file can be');
    expect(context).not.toContain('workspace_save_attachment');
    expect(context).not.toContain('50,homebase item 50,');
  });

  it('shares the budget between two files in order, naming the one that does not fit', async () => {
    const req = { config: { fileConfig: { fileContextCharLimit: 10_000 } } } as ServerRequest;
    const context = (await read(req, [csv('first', 7_000), csv('second', 7_000)])) as string;
    const [first, second] = context.split('# "second.csv"');

    expect(first).toContain('100,homebase item 100,');
    expect(second).toContain('too long to be read here');
    expect(second).not.toContain('100,homebase item 100,');
    expect(markFilesReadInPart(req, [{ file_id: 'first' }, { file_id: 'second' }])).toEqual([
      { file_id: 'first' },
      { file_id: 'second', readInPart: true },
    ]);
  });

  it('bounds the first lines of many files that do not fit, and still names each', async () => {
    const files = Array.from({ length: 12 }, (_, index) => csv(`wide-${index}`, 1_000_001));
    files.forEach((file) => (file.text = file.text.replace(/item/g, 'x'.repeat(390))));
    const context = (await read(turn(), files)) as string;

    expect(context.length).toBeLessThan(8_000 + 12 * 700);
    expect(context).toContain('file_id: wide-11');
    expect(context).toContain('None of it is shown here');
  });

  it('keeps naming it on the next message of the chat, whose files still go in', async () => {
    const big = csv('big', 2_000_000);
    await read(turn(), [big]);

    const next = turn();
    const context = await read(next, [big]);
    const small = await read(next, [csv('small', 500)]);

    expect(context).toContain('too long to be read here');
    expect(small).not.toContain('too long to be read here');
  });

  it('treats the text of a Word file the same way, by its first lines', async () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `Clause ${index + 1} of the lease.`);
    const context = (await read(turn(), [
      {
        file_id: 'doc',
        filename: 'lease.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: 400_000,
        llmDeliveryPath: 'text',
        text: lines.join('\n'),
      },
    ])) as string;

    expect(context).toContain('Clause 1 of the lease.');
    expect(context).toContain('Clause 20 of the lease.');
    expect(context).not.toContain('Clause 21 of the lease.');
  });

  it('says the same of a file that fits the turn but is cut at the token limit', async () => {
    const req = { config: {}, body: { fileTokenLimit: 200 } } as ServerRequest;
    const context = (await read(req, [csv('long', 20_000)])) as string;

    expect(context).toContain('Only its beginning is above');
    expect(context).toContain('file_id: long');
    expect(context).toContain('workspace_save_attachment');
    expect(context).not.toContain('500,homebase item 500,');
    expect(markFilesReadInPart(req, [{ file_id: 'long' }])).toEqual([
      { file_id: 'long', readInPart: true },
    ]);
  });

  it('tells a voice with no workspace that it cannot open the rest', async () => {
    const context = await read(turn(), [csv('big', 2_000_000)], false);

    expect(context).toContain('You cannot open the rest from here');
    expect(context).not.toContain('workspace_');
  });

  it('knows a voice has the workspace by the tool that saves a file into it', () => {
    const save = `save_attachment${Constants.mcp_delimiter}workspace`;
    expect(hasWorkspaceTools({ toolDefinitions: [{ name: save }] })).toBe(true);
    expect(hasWorkspaceTools({ toolRegistry: new Map([[save, {}]]) })).toBe(true);
    expect(hasWorkspaceTools({ tools: [`search${Constants.mcp_delimiter}websearch`] })).toBe(false);
  });
});
