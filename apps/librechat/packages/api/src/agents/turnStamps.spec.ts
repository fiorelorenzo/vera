/** TENANT-ONLY (LOR-1617): the time lines on the person's messages, as the model reads them. */
import { stampTurnTimes } from '~/agents/currentDateTime';

const asked = Date.UTC(2026, 11, 21, 9, 0);
const later = Date.UTC(2026, 11, 22, 17, 30);

function stamp(runAt: number) {
  const messages = [
    { content: 'file the invoices' },
    { content: 'Done.' },
    { content: [{ type: 'text', text: 'and the receipts' }] },
    { content: 'Here is the first' },
  ];
  stampTurnTimes({
    rows: [
      { isCreatedByUser: true, createdAt: new Date(asked) },
      { isCreatedByUser: false, createdAt: new Date(asked) },
      { isCreatedByUser: true, metadata: { sentAt: asked } },
      { isCreatedByUser: false },
    ],
    messages,
    runAt,
    requestTimezone: 'UTC',
  });
  return messages.map((message) => message.content);
}

describe('stampTurnTimes', () => {
  const sent = '[Sent Monday 21 December 2026, 09:00 (UTC, UTC+00:00)]';

  it('stamps only what the person wrote, with the time it was sent', () => {
    expect(stamp(asked)).toEqual([
      `${sent}\nfile the invoices`,
      'Done.',
      [
        { type: 'text', text: sent },
        { type: 'text', text: 'and the receipts' },
      ],
      'Here is the first',
    ]);
  });

  it('gives the newest message the time of a later run, and leaves the earlier ones', () => {
    const [first, , newest] = stamp(later);
    expect(first).toBe(`${sent}\nfile the invoices`);
    expect(newest).toEqual([
      { type: 'text', text: `${sent}\n[Now Tuesday 22 December 2026, 17:30 (UTC, UTC+00:00)]` },
      { type: 'text', text: 'and the receipts' },
    ]);
  });
});
