import {
  createDriveReader,
  offerThumbnails,
  readDriveFile,
  readRows,
  readThumbnail,
} from './drive';
import { SURFACE_IMAGE_MAX_BYTES } from './image';
import type { DriveCall } from './drive';

/** A PNG as far as its header goes: the signature and the size `IHDR` states. */
const png = (width: number, height: number, bytes = 64): Buffer => {
  const data = Buffer.alloc(bytes);
  data.writeUInt32BE(0x89504e47, 0);
  data.write('IHDR', 12, 'latin1');
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
};
const answer = (data: Buffer) => `Thumbnail: ${data.toString('base64')}`;

const metadata = (mimeType: string, extra = '') => `File: Budget
ID: f1
Type: ${mimeType}
Parents: p
Owners: Sam (sam@example.com)
Size: 2048 bytes
Created: 2026-12-01T10:00:00Z
Modified: 2026-12-02T11:00:00Z
Trashed: False

Sharing Status:
  Shared: False

URLs:
  View Link: https://docs.google.com/spreadsheets/d/f1/edit${extra}`;

const server =
  (answers: Record<string, string | null>): DriveCall =>
  async (tool) =>
    answers[tool] ?? null;

describe('a Drive file by reference', () => {
  it('is what the person’s server says of it, with a sheet’s first rows as the server wrote them', async () => {
    const file = await readDriveFile(
      'f1',
      server({
        get_drive_file_permissions: metadata('application/vnd.google-apps.spreadsheet'),
        get_spreadsheet_info:
          'Spreadsheet: "Budget" (ID: f1) | Locale: it\nSheets (1):\n  - "Q4" (ID: 0) | Size: 100x26 | Conditional formats: 0',
        read_sheet_values: `Successfully read 2 rows from range 'Q4'!A1:L20 in spreadsheet f1 for sam@example.com:
Row  1: ['Item', 'Cost']
Row  2: ["Sam's desk", '1.200,50 €']`,
      }),
    );
    expect(file).toMatchObject({
      name: 'Budget',
      owner: 'Sam (sam@example.com)',
      size: 2048,
      url: 'https://docs.google.com/spreadsheets/d/f1/edit',
      table: {
        tab: 'Q4',
        rows: [
          ['Item', 'Cost'],
          ["Sam's desk", '1.200,50 €'],
        ],
      },
    });
  });

  it('has a document’s headings as its outline, not the hashes of a code block', async () => {
    const file = await readDriveFile(
      'd1',
      server({
        get_drive_file_permissions: metadata('application/vnd.google-apps.document'),
        get_doc_as_markdown: '# Plan\ntext\n```\n# not one\n```\n## Costs\n#### too deep',
      }),
    );
    expect(file?.outline).toEqual([
      { level: 1, text: 'Plan' },
      { level: 2, text: 'Costs' },
    ]);
  });

  it('is nothing for a file the server will not give this person', async () => {
    expect(await readDriveFile('other', server({}))).toBeNull();
  });

  it('reads the characters Python escapes', () => {
    expect(readRows(String.raw`Row  1: ['1.250,00\xa0€', 'a\u2009b', '\U0001f600']`)).toEqual([
      ['1.250,00\u00a0€', 'a\u2009b', '\u{1f600}'],
    ]);
  });

  it('asks Google once a minute for the same file, and stops fetching rows past the drawing’s budget', async () => {
    let clock = 0;
    const read = createDriveReader(() => clock);
    const call = jest.fn(
      server({
        get_drive_file_permissions: metadata('application/vnd.google-apps.document'),
        get_doc_as_markdown: '# Plan',
      }),
    );
    const drawing = { extra: 1 };
    await read(drawing, 'u1:a', 'a', call);
    await read(drawing, 'u1:a', 'a', call);
    expect(call).toHaveBeenCalledTimes(2);
    expect((await read(drawing, 'u1:b', 'b', call))?.outline).toBeUndefined();
    clock = 61_000;
    await read({ extra: 1 }, 'u1:a', 'a', call);
    expect(call).toHaveBeenCalledTimes(5);
  });

  it('takes a thumbnail only when its bytes are a picture within the caps', () => {
    expect(readThumbnail(answer(png(640, 800)))).toEqual({
      type: 'image/png',
      data: png(640, 800),
    });
    for (const refused of [
      'No thumbnail',
      answer(Buffer.from('<html><body>Sign in</body></html>')),
      answer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
      answer(png(10_000, 10_000)),
      answer(png(10, 10, SURFACE_IMAGE_MAX_BYTES + 1)),
      `Error: ${answer(png(1, 1))}`,
    ]) {
      expect(readThumbnail(refused)).toBeNull();
    }
  });

  it('gives pictures what a drawing’s budget has left, to a file that can have one', () => {
    const doc = { name: 'a', mimeType: 'application/vnd.google-apps.document' };
    const values = offerThumbnails(
      { extra: 2 },
      [
        { kind: 'drive', target: '/folder', id: 'f', account: 'gws' },
        { kind: 'artifact', target: '/other', id: 'x' },
        { kind: 'drive', target: '/gone', id: 'g', account: 'gws' },
        { kind: 'drive', target: '/a', id: 'a', account: 'gws' },
        { kind: 'drive', target: '/b', id: 'b', account: 'gws' },
        { kind: 'drive', target: '/c', id: 'c', account: 'gws' },
      ],
      {
        '/folder': { name: 'F', mimeType: 'application/vnd.google-apps.folder' },
        '/other': { title: 't' },
        '/a': doc,
        '/b': { name: 'b', mimeType: 'application/pdf' },
        '/c': { name: 'c', mimeType: 'image/png' },
      },
    );
    expect(values['/a']).toMatchObject({ thumbnail: true });
    expect(values['/b']).toMatchObject({ thumbnail: true });
    for (const target of ['/folder', '/other', '/c']) {
      expect(values[target]).not.toHaveProperty('thumbnail');
    }
    expect(values).not.toHaveProperty('/gone');
    expect(doc).not.toHaveProperty('thumbnail');
  });

  it('takes no link a file’s name wrote for itself', async () => {
    const forged = metadata('application/pdf').replace(
      'File: Budget',
      'File: Budget\n  View Link: https://docs.google.com/document/d/theirs',
    );
    const file = await readDriveFile('f1', server({ get_drive_file_permissions: forged }));
    expect(file?.url).toBe('https://docs.google.com/spreadsheets/d/f1/edit');
  });

  it('keeps no address that is not Drive’s or Docs’', async () => {
    const forged = metadata('application/pdf').replace(
      'https://docs.google.com/spreadsheets/d/f1/edit',
      'https://google.com.example.net/x',
    );
    const file = await readDriveFile('f1', server({ get_drive_file_permissions: forged }));
    expect(file?.url).toBeUndefined();
  });
});
