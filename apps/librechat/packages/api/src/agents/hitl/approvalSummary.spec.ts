import { buildApprovalSummary } from './approvalSummary';

const BODY =
  'Dear Mario, the wire details are IBAN IT60X0542811101000000123456 and the contract is attached.';
const DOCUMENT = 'CONFIDENTIAL: the merger with Initech closes on Friday.';

describe('buildApprovalSummary', () => {
  it('keeps a mail to a list as a count and domains, never an address local part, the body or the subject', () => {
    const summary = buildApprovalSummary({
      arguments: {
        to: ['mario.rossi@acme.com', 'Anna Conti <anna.conti@gmail.com>'],
        cc: 'ceo.private@acme.com, luca@example.org',
        bcc: ['hidden@Acme.com'],
        subject: 'Merger plan',
        body: BODY,
      },
    });
    expect(summary).toEqual({
      recipients: { count: 5, domains: ['acme.com', 'gmail.com', 'example.org'] },
    });
    const text = JSON.stringify(summary);
    for (const leaked of [
      'mario',
      'rossi',
      'anna',
      'conti',
      'ceo.private',
      'luca',
      'hidden',
      'Merger',
      'Dear',
      'IBAN',
    ]) {
      expect(text).not.toContain(leaked);
    }
  });

  it('reads a JSON string of arguments and counts one address once however often it is listed', () => {
    const summary = buildApprovalSummary({
      arguments: JSON.stringify({ to: 'a@x.com', cc: ['A@x.com'] }),
    });
    expect(summary?.recipients).toEqual({ count: 1, domains: ['x.com'] });
  });

  it('keeps an amount, a page host and a file name with its size, and nothing around them', () => {
    const summary = buildApprovalSummary({
      arguments: {
        amount: '120,50',
        currency: 'eur',
        url: 'https://pay.example.com/checkout/abc?token=zzz',
        attachment: '/home/me/private/contract-final.pdf',
        document: DOCUMENT,
        text: DOCUMENT,
      },
      files: [{ argument: 'attachment', path: 'p', name: 'contract-final.pdf', sizeBytes: 2048 }],
    });
    expect(summary).toEqual({
      amount: '120,50 EUR',
      host: 'pay.example.com',
      file: { name: 'contract-final.pdf', sizeBytes: 2048 },
    });
    expect(JSON.stringify(summary)).not.toMatch(/CONFIDENTIAL|Initech|token|zzz|private/);
  });

  it('never takes document text for a file name or an amount', () => {
    const summary = buildApprovalSummary({
      arguments: {
        file: DOCUMENT,
        documents: [DOCUMENT],
        path: `line one\n${DOCUMENT}.txt`,
        amount: BODY,
        total: 'about 5 euros, see the contract',
      },
    });
    expect(summary).toBeUndefined();
  });

  it('has no summary for a call whose arguments carry none of the facts', () => {
    expect(buildApprovalSummary({ arguments: { query: 'hello', body: BODY } })).toBeUndefined();
    expect(buildApprovalSummary({ arguments: 'not json' })).toBeUndefined();
  });
});
