import { createDriveReader, readDriveFile, readRows } from './drive';
import type { DriveCall } from './drive';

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
