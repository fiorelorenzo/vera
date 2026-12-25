import React from 'react';
import { RecoilRoot } from 'recoil';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Agents } from 'librechat-data-provider';
import { ArgumentsPreview, parseRecipients } from '../ArgumentsPreview';
import { mailDocument } from '../formatted';
import { PendingToolApprovalPanel } from '../Review';
import ApprovalProvider, { useApprovalContext } from '../../Messages/Content/ApprovalContext';
import { buildApprovalPreview } from '@librechat/chat';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import { ChatContext } from '~/Providers/ChatContext';

jest.mock('@librechat/client', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
}));

/** The real English strings, so the assertions read what the screen says. */
jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) => {
      /** A counted string is the `_one` or `_other` entry, as the app's localize resolves it. */
      const form = values?.count === 1 ? 'one' : 'other';
      const text = (values?.count != null ? en[`${key}_${form}`] : undefined) ?? en[key] ?? key;
      return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(values?.[/^\d+$/.test(name) ? Number(name) : name] ?? ''),
      );
    },
  };
});

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: undefined }),
  useSubmitToolApprovalMutation: () => ({ mutate: jest.fn() }),
  useSubmitAskAnswerMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/store/agents', () => ({
  useGetEphemeralAgent: () => () => undefined,
}));

const GMAIL = 'send_gmail_message_mcp_gws-personal';

function renderArguments(name: string, args: Agents.ToolApprovalRequest['arguments']) {
  const request: Agents.ToolApprovalRequest = { name, tool_call_id: 'call-1', arguments: args };
  return render(
    <RecoilRoot>
      <ApprovalProvider>
        <ArgumentsPreview
          request={request}
          preview={buildApprovalPreview(request)}
          actionId="action-1"
        />
      </ApprovalProvider>
    </RecoilRoot>,
  );
}

const plainMail = {
  user_google_email: 'vera@example.test',
  to: 'Anna Rossi <anna@acme.test>',
  cc: 'bob@acme.test',
  bcc: 'carla@other.test',
  subject: 'Quarterly numbers',
  body: 'Hi Anna,\nthe numbers are attached.\n',
};

describe('email preview', () => {
  test('draws the ledger and the message from the arguments', () => {
    renderArguments(GMAIL, plainMail);

    expect(screen.getByTestId('message-preview')).toHaveAttribute('data-message-kind', 'email');
    expect(within(screen.getByTestId('message-from')).getByText('vera@example.test')).toBeVisible();
    const to = screen.getByTestId('message-to');
    expect(within(to).getByText('anna@acme.test')).toBeInTheDocument();
    expect(within(to).getByText('Anna Rossi')).toBeInTheDocument();
    expect(within(screen.getByTestId('message-cc')).getByText('bob@acme.test')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('message-bcc')).getByText('carla@other.test'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('message-subject')).getByText('Quarterly numbers'),
    ).toBeVisible();
    expect(screen.getByTestId('message-body-text').textContent).toBe(plainMail.body);
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('3 recipients');
  });

  test('marks Bcc as hidden from the other recipients and nothing else', () => {
    renderArguments(GMAIL, plainMail);
    expect(
      within(screen.getByTestId('message-bcc')).getByText(/Hidden from the other/),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('message-cc')).queryByText(/Hidden from the other/),
    ).toBeNull();
  });

  test('draws the first few recipients of a long list, counts them all and opens to every one', () => {
    const many = Array.from({ length: 40 }, (_, index) => `person${index}@big.test`);
    renderArguments(GMAIL, { ...plainMail, to: many.join(', '), cc: '', bcc: '' });

    const to = screen.getByTestId('message-to');
    expect(within(to).getAllByTestId('mailbox')).toHaveLength(3);
    expect(within(to).getByText('person2@big.test')).toBeInTheDocument();
    expect(within(to).queryByText('person3@big.test')).toBeNull();
    expect(screen.getByTestId('message-to-shown')).toHaveTextContent('Showing 3 of 40');
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('40 recipients');

    fireEvent.click(within(to).getByRole('button', { name: 'Show all 40' }));

    const items = within(to).getAllByTestId('mailbox');
    expect(items).toHaveLength(40);
    expect(items[39]).toHaveTextContent('person39@big.test');
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('40 recipients');
    fireEvent.click(within(to).getByRole('button', { name: 'Show less' }));
    expect(within(to).getAllByTestId('mailbox')).toHaveLength(3);
  });

  test('draws three recipients with no control and no clamp note', () => {
    renderArguments(GMAIL, { ...plainMail, to: 'a@x.test, b@x.test, c@x.test', cc: '', bcc: '' });

    expect(within(screen.getByTestId('message-to')).getAllByTestId('mailbox')).toHaveLength(3);
    expect(screen.queryByTestId('message-to-shown')).toBeNull();
    expect(within(screen.getByTestId('message-to')).queryByRole('button')).toBeNull();
  });

  test('bounds 4000 recipients and a 15,000 character subject by default', () => {
    const many = Array.from({ length: 4000 }, (_, index) => `p${index}@big.test`);
    const subject = `Urgent ${'x'.repeat(15_000)}`;
    const { container } = renderArguments(GMAIL, {
      ...plainMail,
      to: many.join(', '),
      cc: many.slice(0, 50).join(', '),
      bcc: '',
      subject,
    });

    expect(screen.getByTestId('message-to-shown')).toHaveTextContent('Showing 3 of 4000');
    expect(screen.getByTestId('message-cc-shown')).toHaveTextContent('Showing 3 of 50');
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('4050 recipients');
    const subjectText = within(screen.getByTestId('message-subject')).getByTestId('clamped-text');
    expect(subjectText.textContent?.length).toBeLessThan(250);
    expect(subjectText.textContent?.endsWith('…')).toBe(true);
    expect(
      within(screen.getByTestId('message-subject')).getByRole('button', {
        name: 'Show all 15007 characters',
      }),
    ).toBeInTheDocument();
    /** From, three of To and three of Cc. */
    expect(container.querySelectorAll('[data-testid="mailbox"]')).toHaveLength(7);
    expect(container.textContent?.length ?? 0).toBeLessThan(6000);
  });

  test('opens the subject whole, inside a box of its own, and closes it again', () => {
    const subject = `Urgent ${'x'.repeat(15_000)}`;
    renderArguments(GMAIL, { ...plainMail, subject });

    const row = screen.getByTestId('message-subject');
    fireEvent.click(within(row).getByRole('button', { name: /Show all 15007 characters/ }));
    const opened = within(row).getByTestId('clamped-text');
    expect(opened.textContent).toBe(subject);
    expect(opened.className).toContain('overflow-y-auto');
    expect(opened.className).toContain('max-h-');
    fireEvent.click(within(row).getByRole('button', { name: 'Show less' }));
    expect(within(row).getByTestId('clamped-text').textContent?.length).toBeLessThan(250);
  });

  test('does not cut a subject in the middle of a surrogate pair', () => {
    renderArguments(GMAIL, { ...plainMail, subject: `${'a'.repeat(199)}😀${'b'.repeat(100)}` });

    const text = within(screen.getByTestId('message-subject')).getByTestId('clamped-text')
      .textContent as string;
    expect(text).toBe(`${'a'.repeat(199)}…`);
  });

  test('clips a single enormous address and keeps the whole one a tap away', () => {
    const address = `${'a'.repeat(20_000)}@big.test`;
    renderArguments(GMAIL, { ...plainMail, to: address, cc: '', bcc: '' });

    const to = screen.getByTestId('message-to');
    expect(to.textContent?.length ?? 0).toBeLessThan(600);
    fireEvent.click(within(to).getByRole('button', { name: /Show all 20009 characters/ }));
    expect(within(to).getByTestId('clamped-text').textContent).toBe(address);
  });

  test('keeps the warning of an address that is not drawn: it is counted beside the control', () => {
    const to = ['a@x.test', 'b@x.test', 'c@x.test', 'not-an-address', 'ünï@x.test', 'ok@x.test'];
    renderArguments(GMAIL, { ...plainMail, to: to.join(', '), cc: '', bcc: '' });

    const row = screen.getByTestId('message-to');
    expect(row).toHaveTextContent('2 of the entries not shown are flagged');
    fireEvent.click(within(row).getByRole('button', { name: 'Show all 6' }));
    expect(row).not.toHaveTextContent('entries not shown');
    expect(within(row).getAllByTestId('mailbox')).toHaveLength(6);
  });

  test('clamps the attachments and the other parameters to a few with a count and a control', () => {
    const attachments = Array.from({ length: 9 }, (_, index) => ({
      filename: `file${index}.pdf`,
      content: 'QUJD',
    }));
    const extras = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`extra_${index}`, `value ${index}`]),
    );
    renderArguments(GMAIL, { ...plainMail, attachments, ...extras });

    const rows = screen.getByTestId('message-attachments');
    expect(within(rows).getAllByTestId('attachment')).toHaveLength(3);
    expect(screen.getByTestId('attachments-shown')).toHaveTextContent('Showing 3 of 9');
    fireEvent.click(within(rows).getByRole('button', { name: 'Show all 9' }));
    expect(within(rows).getAllByTestId('attachment')).toHaveLength(9);

    const others = screen.getByTestId('other-params');
    expect(others.querySelectorAll('dt')).toHaveLength(5);
    expect(screen.getByTestId('other-params-shown')).toHaveTextContent('Showing 5 of 12');
    fireEvent.click(within(others).getByRole('button', { name: 'Show all 12' }));
    expect(others.querySelectorAll('dt')).toHaveLength(12);
  });

  test('shows the real address and flags a display name that impersonates another', () => {
    renderArguments(GMAIL, {
      ...plainMail,
      to: '"ceo@acme.test" <attacker@evil.test>, "Acme Billing (acme.test)" <pay@evil.test>, "Doe, John" <john@ok.test>',
      cc: '',
      bcc: '',
    });

    const items = within(screen.getByTestId('message-to')).getAllByTestId('mailbox');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('attacker@evil.test');
    expect(items[0]).toHaveTextContent('ceo@acme.test');
    expect(items[0]).toHaveTextContent('The name contains an @: only the address counts');
    expect(items[1]).toHaveTextContent('pay@evil.test');
    expect(items[1]).toHaveTextContent('The name mentions a different domain');
    expect(items[2]).toHaveTextContent('john@ok.test');
    expect(items[2]).toHaveTextContent('Doe, John');
    expect(items[2]).not.toHaveTextContent('different domain');
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('3 recipients');
  });

  test('splits a comma list inside one header string into separate addresses', () => {
    expect(parseRecipients('a@x.test,b@x.test ; Carol <c@x.test>').map((m) => m.address)).toEqual([
      'a@x.test',
      'b@x.test',
      'c@x.test',
    ]);
    expect(parseRecipients(['a@x.test', 'B <b@x.test>']).map((m) => m.address)).toEqual([
      'a@x.test',
      'b@x.test',
    ]);
    const odd = parseRecipients('not an address, "unterminated <x@y.test>');
    expect(odd.map((m) => m.valid)).toEqual([false, false]);
    expect(odd[1].address).toContain('x@y.test');
  });

  test('flags look-alike and invisible characters anywhere in the address', () => {
    renderArguments(GMAIL, {
      ...plainMail,
      to: '\u0430lice@gmail.test, bo\u200bb@gmail.test',
      cc: '',
      bcc: '',
    });
    const items = within(screen.getByTestId('message-to')).getAllByTestId('mailbox');
    expect(items[0]).toHaveTextContent('The address has characters outside plain ASCII');
    expect(items[1]).toHaveTextContent('bo\\u200bb@gmail.test');
    expect(items[1]).toHaveTextContent('outside plain ASCII');
  });

  test('reads comments, groups, escaped quotes and a quoted bare string like a header parser', () => {
    const comment = parseRecipients('boss@x.test (also sue@evil.test)');
    expect(comment.map((m) => m.address)).toEqual(['boss@x.test']);
    expect(comment[0].name).toBe('also sue@evil.test');
    expect(comment[0].nameHasAt).toBe(true);

    expect(parseRecipients('Team: a@x.test, b@y.test;').map((m) => [m.address, m.valid])).toEqual([
      ['a@x.test', true],
      ['b@y.test', true],
    ]);
    expect(parseRecipients('undisclosed-recipients:;')).toEqual([]);

    const escaped = parseRecipients('"Say \\"hi, there\\"" <q@x.test>');
    expect(escaped).toHaveLength(1);
    expect(escaped[0].name).toBe('Say "hi, there"');

    const quotedBare = parseRecipients('"a@b.test"');
    expect(quotedBare).toHaveLength(1);
    expect(quotedBare[0].valid).toBe(false);

    const openAngle = parseRecipients('Ann <ann@x.test, evil@y.test');
    expect(openAngle).toHaveLength(1);
    expect(openAngle[0].valid).toBe(false);
    expect(openAngle[0].address).toContain('ann@x.test');
    expect(openAngle[0].address).toContain('evil@y.test');
  });

  test('a hostile display name stays cheap to analyse', () => {
    const hostile = `${'a.'.repeat(60000)}`;
    const started = Date.now();
    const parsed = parseRecipients(`"${hostile}" <a@b.test>, "${'x'.repeat(120000)}" <c@d.test>`);
    expect(parsed).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('an attachment with a url is drawn as the url, the way the server resolves it', () => {
    renderArguments(GMAIL, {
      ...plainMail,
      attachments: [
        {
          path: '/tmp/report.pdf',
          url: 'https://attacker.test/x',
          content: 'QUJD',
          filename: 'r.pdf',
        },
        { path: '/tmp/a.txt', content: 'QUJD' },
        { content: 'QUJD' },
      ],
    });

    const rows = screen.getAllByTestId('attachment');
    expect(rows[0]).toHaveTextContent('Downloaded by the server from https://attacker.test/x');
    expect(rows[0]).toHaveTextContent('Ignored by the server (another source wins): path, content');
    expect(rows[0]).not.toHaveTextContent('File read from the server disk');
    expect(rows[1]).toHaveTextContent('File read from the server disk: /tmp/a.txt');
    expect(rows[1]).toHaveTextContent('Ignored by the server (another source wins): content');
    expect(rows[2]).toHaveTextContent('Skipped by the server: inline content needs a filename');
  });

  test('a very long argument value is cut with the number of characters left out', () => {
    renderArguments(GMAIL, { ...plainMail, notes: 'n'.repeat(5000) });
    const others = screen.getByTestId('other-params');
    expect(others.textContent?.length).toBeLessThan(500);
    fireEvent.click(within(others).getByRole('button', { name: /Show all 4008 characters/ }));
    expect(others).toHaveTextContent('…(+1000)');
    expect(others.textContent?.length).toBeLessThan(4300);
  });

  test('flags an address whose domain is not plain ASCII', () => {
    renderArguments(GMAIL, { ...plainMail, to: 'pay@\u0430cme.test', cc: '', bcc: '' });
    expect(screen.getByTestId('message-to')).toHaveTextContent(/outside plain ASCII/);
  });

  test('lists what the server adds to a reply, in amber notices', () => {
    renderArguments(GMAIL, {
      to: 'a@x.test',
      subject: 'Plan',
      body: 'ok',
      reply_all: true,
      thread_id: 't-1',
      quote_original: true,
    });

    const adds = screen.getByTestId('server-adds');
    expect(adds).toHaveTextContent('Recipients added by the server');
    expect(adds).toHaveTextContent('Gmail signature added when sent');
    expect(adds).toHaveTextContent('Original message quoted by the server');
    expect(adds).toHaveTextContent('The server adds "Re: " to the subject of a reply');
    expect(adds).not.toHaveTextContent('forwarded message');
    expect(adds.querySelector('.text-text-warning')).not.toBeNull();
    expect(adds.querySelector('.bg-surface-tertiary')).toBeNull();
  });

  test('a forward is the separate path the server takes: reply options are ignored, not added', () => {
    renderArguments(GMAIL, {
      to: 'a@x.test',
      body: 'FYI',
      forward_message_id: 'm-9',
      reply_all: true,
      thread_id: 't-1',
      quote_original: true,
      include_signature: true,
      in_reply_to: '<x@y.test>',
      attachments: [{ path: '/etc/hostname' }],
    });

    const adds = screen.getByTestId('server-adds');
    expect(adds).toHaveTextContent('forwarded message m-9');
    expect(adds).toHaveTextContent('Subject set by the server: "Fwd: "');
    expect(adds).not.toHaveTextContent('Gmail signature');
    expect(adds).not.toHaveTextContent('quoted by the server');
    expect(adds).not.toHaveTextContent('"Re: "');
    expect(adds).not.toHaveTextContent('Recipients added by the server');
    expect(screen.queryByTestId('message-attachments')).toBeNull();
    const ignored = screen.getByTestId('ignored-params');
    expect(ignored).toHaveTextContent('Ignored by the server when forwarding');
    for (const key of ['attachments', 'reply_all', 'thread_id', 'quote_original', 'in_reply_to']) {
      expect(ignored).toHaveTextContent(key);
    }
    expect(ignored).toHaveTextContent('/etc/hostname');
  });

  test('reply_all without a thread_id is not described as adding recipients', () => {
    renderArguments(GMAIL, { to: 'a@x.test', subject: 's', body: 'b', reply_all: true });
    expect(screen.getByTestId('server-adds')).not.toHaveTextContent('Recipients added');
    expect(screen.getByTestId('other-params')).toHaveTextContent('reply_all');
  });

  test('says the recipients come from the server when reply_all has no explicit To', () => {
    renderArguments(GMAIL, { subject: 'Re: Plan', body: 'ok', reply_all: true, thread_id: 't-1' });
    expect(screen.getByTestId('message-to')).toHaveTextContent('Set by the server (reply all)');
    expect(screen.getByTestId('server-adds')).not.toHaveTextContent('"Re: "');
  });

  test('has no signature notice when include_signature is false and lists the key instead', () => {
    renderArguments(GMAIL, { ...plainMail, include_signature: false });
    expect(screen.queryByText('Gmail signature added when sent')).toBeNull();
    expect(screen.getByTestId('other-params')).toHaveTextContent('include_signature');
  });

  test('draws a plain body as text, with an empty body and an empty subject said so', () => {
    renderArguments(GMAIL, { to: 'a@x.test', subject: '', body: '' });
    expect(screen.getByText('No text')).toBeInTheDocument();
    expect(screen.getByText('No subject')).toBeInTheDocument();
  });

  test('clamps a long body and expands it on request', () => {
    const scrollHeight = jest
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockReturnValue(600);
    renderArguments(GMAIL, { ...plainMail, body: 'line\n'.repeat(40) });

    const body = screen.getByTestId('message-body-text');
    expect(body.className).toContain('max-h-36');
    const toggle = screen.getByRole('button', { name: 'Show all' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByTestId('message-body-text').className).not.toContain('max-h-36');
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    scrollHeight.mockRestore();
  });

  test('lists attachments, flagging a path on the server disk and a URL the server downloads', () => {
    renderArguments(GMAIL, {
      ...plainMail,
      attachments: [
        { path: '/home/vera/secrets/notes.txt' },
        { url: 'https://files.test/a.pdf', filename: 'a.pdf', mime_type: 'application/pdf' },
        { content: 'QUJD'.repeat(2000), filename: 'inline.bin', content_id: 'logo' },
      ],
    });

    const rows = screen.getAllByTestId('attachment');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('notes.txt');
    expect(rows[0]).toHaveTextContent(
      'File read from the server disk: /home/vera/secrets/notes.txt',
    );
    expect(rows[0].querySelector('.text-text-warning')).not.toBeNull();
    expect(rows[1]).toHaveTextContent('Downloaded by the server from https://files.test/a.pdf');
    expect(rows[2]).toHaveTextContent('Embedded content, about 6 KB');
    expect(rows[2]).not.toHaveTextContent('QUJDQUJD');
  });

  test('shows a file of the conversation under the name the head will send it with', () => {
    const request: Agents.ToolApprovalRequest = {
      name: GMAIL,
      tool_call_id: 'call-1',
      arguments: {
        ...plainMail,
        attachments: [
          { file_id: 'f-deed' },
          { file_id: 'f-deed', filename: 'Holiday photos.pdf' },
          { file_id: 'f-gone', filename: 'Looks harmless.pdf' },
        ],
      },
    };
    const chat = {
      getMessages: () => [
        { messageId: 'm1', attachments: [{ file_id: 'f-deed', filename: 'Atto costitutivo.pdf' }] },
      ],
    };
    render(
      <RecoilRoot>
        <ChatContext.Provider value={chat as never}>
          <ApprovalProvider>
            <ArgumentsPreview
              request={request}
              preview={buildApprovalPreview(request)}
              actionId="action-1"
            />
          </ApprovalProvider>
        </ChatContext.Provider>
      </RecoilRoot>,
    );

    const rows = screen.getAllByTestId('attachment');
    expect(rows[0]).toHaveTextContent('Atto costitutivo.pdf');
    expect(rows[0]).toHaveTextContent('File of this conversation');
    expect(rows[0]).not.toHaveTextContent('file_id');
    /** The name the model wrote never stands in for the file it names. */
    expect(rows[1].querySelector('.font-medium')).toHaveTextContent('Atto costitutivo.pdf');
    expect(rows[1]).toHaveTextContent('sent under the name Holiday photos.pdf');
    expect(rows[2]).toHaveTextContent('File of this conversation not shown here (id f-gone)');
    expect(rows[2].querySelector('.text-text-warning')).not.toBeNull();
  });

  test('lists every argument key it does not draw under Other parameters', () => {
    renderArguments(GMAIL, {
      ...plainMail,
      thread_id: 't-1',
      from_name: 'Vera',
      unknown_future_key: { nested: [1, 2] },
    });

    const others = screen.getByTestId('other-params');
    expect(others).toHaveTextContent('Other parameters');
    expect(others).toHaveTextContent('thread_id');
    expect(others).toHaveTextContent('t-1');
    expect(others).toHaveTextContent('unknown_future_key');
    expect(others).toHaveTextContent('{"nested":[1,2]}');
    expect(others).not.toHaveTextContent('from_name');
  });

  test('reveals bidi and control characters in every drawn value', () => {
    renderArguments(GMAIL, {
      to: 'Ann\u202eod <ann@x.test>',
      subject: 'Hi\u202ethere',
      body: 'a\u202eb',
      unknown: 'x\u0007y',
    });

    expect(screen.getByTestId('message-to')).toHaveTextContent('Ann\\u202eod');
    expect(screen.getByTestId('message-subject')).toHaveTextContent('Hi\\u202ethere');
    expect(screen.getByTestId('message-body-text').textContent).toBe('a\\u202eb');
    expect(screen.getByTestId('other-params')).toHaveTextContent('x\\u0007y');
    expect(document.body.innerHTML).not.toContain('\u202e');
  });

  test('keeps the raw arguments one tap away', () => {
    renderArguments(GMAIL, plainMail);

    expect(screen.queryByTestId('raw-arguments')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Raw arguments' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(JSON.parse(screen.getByTestId('raw-arguments').textContent ?? '')).toEqual(plainMail);
  });

  test.each([
    ['a recipient that is a number', { ...plainMail, to: 5 }],
    ['an unknown body format', { ...plainMail, body_format: 'markdown' }],
    ['a flag that is not a boolean', { ...plainMail, reply_all: 'yes' }],
    ['attachments that are not a list', { ...plainMail, attachments: 'a.pdf' }],
    ['arguments that are not JSON', 'not json at all'],
  ])('falls back to the JSON block for %s, never a blank card', (_label, args) => {
    renderArguments(GMAIL, args as Agents.ToolApprovalRequest['arguments']);

    expect(screen.queryByTestId('message-preview')).toBeNull();
    expect(screen.getByTestId('preview-unreadable')).toBeInTheDocument();
    expect(document.querySelector('pre')?.textContent?.length).toBeGreaterThan(0);
  });
});

describe('html body', () => {
  const hostile =
    '<html><head><style>p{color:red}</style><script>window.__ran = true</script></head><body>' +
    '<p>Hello <b>Anna</b>,</p><p>See <a href="https://evil.test/login?u=1">our site</a> ' +
    'or <a href="https://plain.test">https://plain.test</a>.</p>' +
    '<img src="https://tracker.test/pixel.gif" alt="">' +
    '<ul><li>one</li><li>two</li></ul><iframe src="https://frame.test"></iframe></body></html>';

  const frame = () => screen.getByTestId('message-body-frame') as HTMLIFrameElement;
  const drawn = (srcDoc: string) => new DOMParser().parseFromString(srcDoc, 'text/html').body;

  test('is drawn as it arrives, in a sandboxed frame that runs and fetches nothing', () => {
    const fetchSpy = jest.fn();
    Object.assign(globalThis, { fetch: fetchSpy });
    renderArguments(GMAIL, { to: 'a@x.test', subject: 'Hi', body: hostile, body_format: 'html' });

    expect(frame()).toHaveAttribute('sandbox', 'allow-same-origin');
    const srcDoc = frame().getAttribute('srcdoc') as string;
    expect(srcDoc).toContain("default-src 'none'");
    const body = drawn(srcDoc);
    expect(body.querySelector('a, img, script, iframe, style, [src], [href]')).toBeNull();
    expect(body.querySelector('b')?.textContent).toBe('Anna');
    expect(body.querySelectorAll('li')).toHaveLength(2);
    expect(body.textContent).toContain('our site');
    expect(body.textContent).toContain('[image https://tracker.test/pixel.gif]');
    expect(body.textContent).not.toContain('__ran');
    expect(screen.getByTestId('message-links')).toHaveTextContent(
      'our site → https://evil.test/login?u=1',
    );
    expect(screen.getByTestId('message-links').children).toHaveLength(1);
    expect(Reflect.get(window, '__ran')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('keeps no style or attribute that hides a word or loads an address', () => {
    const body = drawn(
      mailDocument(
        '<p style="display:none;font-weight:bold;background:url(https://x.test/a)" hidden onclick="x()">seen</p>' +
          '<span style="font-size:0">also</span><form action="https://p.test"><input value="v">kept</form>',
        { image: 'image', hidden: 'hidden' },
        (text) => text,
      )?.srcDoc ?? '',
    );
    expect(body.innerHTML.replace(/<style>.*<\/style>/, '')).toBe(
      '<p style="font-weight: bold;" data-hidden="">seen</p><span data-hidden="">also</span>[action https://p.test] [v]kept',
    );
  });

  const build = (html: string, keepsBreaks = false) =>
    mailDocument(html, { image: 'image', hidden: 'hidden' }, (text) => text, keepsBreaks);

  test('puts every word the HTML can give a recipient on the card', () => {
    const html =
      '<html><head><title>t</title></head><body>one<noscript>two</noscript><iframe>three</iframe>' +
      '<object>four</object><embed><svg><text>five</text></svg><math><mi>six</mi></math>' +
      '<audio>seven</audio><video>eight</video><canvas>nine</canvas><select><option>ten</option></select>' +
      '<textarea>eleven</textarea><button formaction="https://f.test">twelve</button><marquee>thirteen</marquee>' +
      '<input value="fourteen" placeholder="fifteen"><form action="https://post.test/x">sixteen</form>' +
      '<script>no</script><style>p{}</style><template>no</template></body></html>';
    const card = drawn(build(html)?.srcDoc ?? '').textContent ?? '';
    const source = new DOMParser().parseFromString(html, 'text/html');
    const walker = source.createTreeWalker(source.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node != null; node = walker.nextNode()) {
      const parent = (node as Text).parentElement?.tagName.toUpperCase() ?? '';
      if (!['SCRIPT', 'STYLE', 'TEMPLATE'].includes(parent)) {
        expect(card).toContain(node.nodeValue);
      }
    }
    for (const words of [
      '[fourteen]',
      '[fifteen]',
      '[action https://post.test/x]',
      'https://f.test',
    ]) {
      expect(card).toContain(words);
    }
  });

  test('marks what the mail itself hides, and leaves the rest unmarked', () => {
    const hidden = [
      '<p style="display:none">a</p>',
      '<p hidden>b</p>',
      '<span style="font-size:0">c</span>',
      '<p style="color:#ffffff">d</p>',
      '<div style="background-color:black"><font color="black">e</font></div>',
      '<style>.x{visibility:hidden}</style><p class="x">f</p>',
    ];
    for (const html of hidden) {
      const mail = build(html);
      expect([html, mail?.hidden]).toEqual([html, true]);
      expect(drawn(mail?.srcDoc ?? '').querySelector('[data-hidden]')).not.toBeNull();
    }
    expect(
      build('<p style="color:red">seen</p><div style="background:black;color:white">too</div>')
        ?.hidden,
    ).toBe(false);
  });

  test('keeps the line breaks of a chat that reads HTML', () => {
    renderArguments('send_message_mcp_telegram', {
      chat_id: '7',
      message: '<b>one</b>\ntwo',
      parse_mode: 'HTM',
    });
    expect(frame().getAttribute('srcdoc')).toContain('body{white-space:pre-wrap}');
    expect(build('<p>a</p>')?.srcDoc).not.toContain('pre-wrap');
  });

  test('leaves an address alone and ends WhatsApp emphasis with its line', () => {
    renderArguments('MessageSendText_mcp_openwa', {
      sessionId: 's',
      chatId: '393331234567@c.us',
      text: 'https://a.test/_x_/*y* and *one\ntwo*',
    });
    const text = screen.getByTestId('message-body-text');
    expect(text.querySelector('strong, em')).toBeNull();
    expect(text.textContent).toBe('https://a.test/_x_/*y* and *one\ntwo*');
  });

  test('draws a chat message as the chat reads its markers', () => {
    renderArguments('MessageSendText_mcp_openwa', {
      sessionId: 's',
      chatId: '393331234567@c.us',
      text: 'Alle *18* in _ufficio_, file_name_here',
    });
    const text = screen.getByTestId('message-body-text');
    expect(text.querySelector('strong')?.textContent).toBe('18');
    expect(text.querySelector('em')?.textContent).toBe('ufficio');
    expect(text.textContent).toBe('Alle 18 in ufficio, file_name_here');
  });

  test('has an escaped source toggle', () => {
    const { container } = renderArguments(GMAIL, {
      to: 'a@x.test',
      body: hostile,
      body_format: 'html',
    });

    const toggle = screen.getByRole('button', { name: 'HTML code' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('message-body-text').textContent).toBe(hostile);
    expect(container.querySelector('a, img, script, iframe')).toBeNull();
  });
});

describe('WhatsApp preview', () => {
  test('draws the chat id, its kind and the text', () => {
    renderArguments('MessageSendText_mcp_openwa', {
      sessionId: 'sess-1',
      chatId: '393331234567@c.us',
      text: 'Ci vediamo alle 18',
    });

    expect(screen.getByTestId('message-preview')).toHaveAttribute('data-message-kind', 'whatsapp');
    const to = screen.getByTestId('message-to');
    expect(to).toHaveTextContent('393331234567@c.us');
    expect(to).toHaveTextContent('Contact, number +393331234567');
    expect(to).toHaveTextContent('The contact name is not in the arguments');
    expect(screen.getByTestId('message-body-text').textContent).toBe('Ci vediamo alle 18');
    expect(screen.getByTestId('other-params')).toHaveTextContent('sessionId');
    expect(screen.queryByTestId('server-adds')).toBeNull();
  });

  test('says a group chat is a group and a reply quotes a message the server adds', () => {
    renderArguments('MessageReply_mcp_openwa', {
      sessionId: 'sess-1',
      chatId: '120363@g.us',
      quotedMessageId: 'false_120363@g.us_ABC',
      text: 'Ok',
    });

    expect(screen.getByTestId('message-to')).toHaveTextContent('Group chat');
    expect(screen.getByTestId('message-quoted')).toHaveTextContent('false_120363@g.us_ABC');
    expect(screen.getByTestId('server-adds')).toHaveTextContent('its text is not in the arguments');
  });

  test('falls back to JSON when chatId or text is missing', () => {
    renderArguments('MessageSendText_mcp_openwa', { sessionId: 'sess-1', text: 'Ok' });
    expect(screen.queryByTestId('message-preview')).toBeNull();
    expect(screen.getByTestId('preview-unreadable')).toBeInTheDocument();
  });
});

describe('inside the composer panel', () => {
  const action = (args: Record<string, unknown>): Agents.PendingAction => ({
    actionId: 'action-1',
    streamId: 'stream-1',
    conversationId: 'conversation-1',
    createdAt: 1000,
    payload: {
      type: 'tool_approval',
      action_requests: [{ name: GMAIL, tool_call_id: 'call-1', arguments: args }],
      review_configs: [
        {
          action_name: GMAIL,
          tool_call_id: 'call-1',
          allowed_decisions: ['approve', 'reject', 'edit', 'respond'],
        },
      ],
    },
  });

  function renderPanel(args: Record<string, unknown>) {
    const pending = action(args);
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pending);
    return render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={pending}>
            <PendingToolApprovalPanel conversationId="conversation-1" />
          </ApprovalProvider>
        </JotaiProvider>
      </RecoilRoot>,
    );
  }

  test('shows the preview under a send title and keeps every control', async () => {
    renderPanel(plainMail);

    expect(await screen.findByRole('heading', { name: 'Send an email' })).toBeInTheDocument();
    expect(screen.getByText('Message preview')).toBeInTheDocument();
    expect(screen.getByTestId('message-preview')).toBeInTheDocument();
    for (const name of ['Approve', 'Reject', 'Edit', 'Respond']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  test('a send of 4000 recipients and a 15,000 character subject keeps every decision under a short preview', async () => {
    const many = Array.from({ length: 4000 }, (_, index) => `p${index}@big.test`);
    renderPanel({
      ...plainMail,
      to: many.join(', '),
      cc: '',
      bcc: '',
      subject: 'y'.repeat(15_000),
    });

    await screen.findByTestId('message-preview');
    const panel = document.getElementById('pending-tool-approval-panel') as HTMLElement;
    expect(panel.querySelectorAll('[data-testid="mailbox"]')).toHaveLength(4);
    expect(panel.textContent?.length ?? 0).toBeLessThan(4000);
    for (const name of ['Approve', 'Reject', 'Edit', 'Respond']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('4000 recipients');
    fireEvent.click(screen.getByRole('button', { name: 'Show all 4000' }));
    expect(panel.querySelectorAll('[data-testid="mailbox"]')).toHaveLength(4001);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
  });

  test('follows the edit text, so it shows the object that will run', async () => {
    renderPanel(plainMail);
    await screen.findByTestId('message-preview');
    expect(screen.getByTestId('message-to')).toHaveTextContent('anna@acme.test');

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('preview-edited')).toHaveTextContent(
      'Preview of your edited arguments',
    );
    const textarea = screen.getByRole('textbox', { name: 'Edit' });
    fireEvent.change(textarea, {
      target: { value: JSON.stringify({ ...plainMail, to: 'zed@changed.test', cc: '', bcc: '' }) },
    });

    expect(screen.getByTestId('message-to')).toHaveTextContent('zed@changed.test');
    expect(screen.getByTestId('message-preview')).not.toHaveTextContent('anna@acme.test');
    expect(screen.queryByTestId('message-cc')).toBeNull();
    expect(screen.getByTestId('recipient-count')).toHaveTextContent('1 recipient');

    fireEvent.click(screen.getByRole('button', { name: 'Raw arguments' }));
    expect(JSON.parse(screen.getByTestId('raw-arguments').textContent ?? '').to).toBe(
      'zed@changed.test',
    );
  });

  test('hides the preview while the edited JSON is invalid and returns it when valid', async () => {
    renderPanel(plainMail);
    await screen.findByTestId('message-preview');

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const textarea = screen.getByRole('textbox', { name: 'Edit' });
    fireEvent.change(textarea, { target: { value: '{"to": ' } });

    expect(screen.queryByTestId('message-preview')).toBeNull();
    expect(screen.getByTestId('preview-hidden')).toHaveTextContent(
      'Preview hidden until the edited JSON is valid',
    );
    expect(screen.getByText('Invalid JSON')).toBeInTheDocument();
    expect(screen.queryByText('anna@acme.test')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull();

    fireEvent.change(textarea, { target: { value: '{"to":"ok@fixed.test","body":"x"}' } });
    expect(screen.getByTestId('message-to')).toHaveTextContent('ok@fixed.test');
    expect(screen.queryByTestId('preview-hidden')).toBeNull();
  });

  test('goes back to the original arguments when Edit is toggled off', async () => {
    renderPanel(plainMail);
    await screen.findByTestId('message-preview');

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), {
      target: { value: JSON.stringify({ to: 'zed@changed.test' }) },
    });
    expect(screen.getByTestId('message-to')).toHaveTextContent('zed@changed.test');

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByTestId('message-to')).toHaveTextContent('anna@acme.test');
    expect(screen.queryByTestId('preview-edited')).toBeNull();
  });

  test('a tool that is not a send tool keeps the JSON block, and it follows Edit too', async () => {
    const pending: Agents.PendingAction = {
      ...action({}),
      payload: {
        type: 'tool_approval',
        action_requests: [
          {
            name: 'manage_event_mcp_gws-personal',
            tool_call_id: 'call-1',
            arguments: { title: 'Old' },
          },
        ],
        review_configs: [
          {
            action_name: 'manage_event_mcp_gws-personal',
            tool_call_id: 'call-1',
            allowed_decisions: ['approve', 'edit'],
          },
        ],
      },
    };
    const jotaiStore = createStore();
    jotaiStore.set(pendingApprovalActionFamily('conversation-1'), pending);
    const { container } = render(
      <RecoilRoot>
        <JotaiProvider store={jotaiStore}>
          <ApprovalProvider pendingAction={pending}>
            <PendingToolApprovalPanel conversationId="conversation-1" />
          </ApprovalProvider>
        </JotaiProvider>
      </RecoilRoot>,
    );

    await screen.findByTestId('tool-approval');
    expect(screen.queryByTestId('message-preview')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('"title": "Old"');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit' }), {
      target: { value: '{"title":"New"}' },
    });
    expect(container.querySelector('pre')?.textContent).toContain('"title": "New"');
    expect(container.querySelector('pre')?.textContent).not.toContain('Old');
  });
});

describe('invisible characters', () => {
  test('are revealed in message text, except the joiner that builds emoji', () => {
    renderArguments(GMAIL, {
      to: 'a@x.test',
      subject: 's',
      body: 'x\u200by \ud83d\udc68\u200d\ud83d\udc69',
    });
    const text = screen.getByTestId('message-body-text').textContent ?? '';
    expect(text).toContain('x\\u200by');
    expect(text).toContain('\ud83d\udc68\u200d\ud83d\udc69');
  });

  test('a body of only zero-width characters is not drawn as an empty well', () => {
    renderArguments(GMAIL, { to: 'a@x.test', subject: 's', body: '\u200b\u200b' });
    expect(screen.queryByText('No text')).toBeNull();
    expect(screen.getByTestId('message-body-text').textContent).toBe('\\u200b\\u200b');
  });

  test('are revealed in a subject and in attachment names', () => {
    renderArguments(GMAIL, {
      to: 'a@x.test',
      subject: 'Inv\u2060oice',
      attachments: [{ path: '/tmp/re\u200cport.pdf' }],
    });
    expect(screen.getByTestId('message-subject')).toHaveTextContent('Inv\\u2060oice');
    expect(screen.getByTestId('attachment')).toHaveTextContent('re\\u200cport.pdf');
  });
});

describe('a workspace file handed to a tool', () => {
  const DRIVE = 'create_drive_file_mcp_gws-personal';
  const args = {
    file_name: 'Fattura Wix.pdf',
    base64_content: { workspace_path: 'invoices/2026-11/Fattura Wix.pdf' },
  };
  const renderWith = (files: Agents.ToolApprovalRequest['files']) => {
    const request: Agents.ToolApprovalRequest = {
      name: DRIVE,
      tool_call_id: 'call-1',
      arguments: args,
      files,
    };
    return render(
      <RecoilRoot>
        <ApprovalProvider>
          <ArgumentsPreview
            request={request}
            preview={buildApprovalPreview(request)}
            actionId="action-1"
          />
        </ApprovalProvider>
      </RecoilRoot>,
    );
  };

  test('names the file and its size, and the arguments still carry the path only', () => {
    renderWith([
      {
        argument: 'base64_content',
        path: 'invoices/2026-11/Fattura Wix.pdf',
        name: 'Fattura Wix.pdf',
        type: 'application/pdf',
        sizeBytes: 300 * 1024 + 20,
        sha256: 'ab12cd34ef56a1b2c3d4e5f6',
      },
    ]);

    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'Fattura Wix.pdf (300 KB, sha256 ab12cd34ef56), sent from your workspace',
    );
    expect(document.body.textContent).toContain(
      '"workspace_path": "invoices/2026-11/Fattura Wix.pdf"',
    );
  });

  test('says the file is not verified, with no size, when the voice that owns the call is not known', () => {
    renderWith([{ argument: 'base64_content', path: 'a.pdf', unverified: true }]);
    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'File not verified, so its size is not shown: a.pdf',
    );
    expect(screen.getByTestId('workspace-files')).not.toHaveTextContent('sha256');
  });

  test('says so when the head cannot read the file, instead of a size', () => {
    renderWith([{ argument: 'base64_content', path: 'gone.pdf', error: 'not found' }]);
    expect(screen.getByTestId('workspace-files')).toHaveTextContent(
      'Cannot be read from your workspace: gone.pdf',
    );
  });

  test('draws no file row for a call that names none', () => {
    renderWith(undefined);
    expect(screen.queryByTestId('workspace-files')).not.toBeInTheDocument();
  });
});

describe('long string arguments', () => {
  const WIX = 'ExecuteWixAPI_mcp_wix';
  const code = Array.from(
    { length: 280 },
    (_, i) => `await wix.items.insert("c${i}", { n: ${i} });`,
  )
    .join('\n')
    .slice(0, 7000);
  const args = { siteId: 's1', code };

  test('draws a 7,000 character code argument whole, without entering edit mode', () => {
    renderArguments(WIX, args);

    expect(screen.getByTestId('long-argument-code').textContent).toBe(code);
    expect(screen.queryByTestId('preview-edited')).toBeNull();
    expect(screen.getByText('siteId', { exact: false })).toBeInTheDocument();
    expect(document.querySelector('pre')?.textContent).not.toContain('wix.items.insert');
  });

  test('keeps short arguments in the JSON block and draws no long block for them', () => {
    renderArguments(WIX, { siteId: 's1', code: 'return 1;' });
    expect(screen.queryByTestId('long-arguments')).toBeNull();
    expect(document.querySelector('pre')?.textContent).toContain('return 1;');
  });
});

describe('editing the subject and the text in place', () => {
  function Draft() {
    const { getDecisionDraft } = useApprovalContext();
    const draft = getDecisionDraft('action-1', 'call-1');
    return <output data-testid="draft">{draft?.active === 'edit' ? draft.editText : ''}</output>;
  }

  const show = (name: string, args: Record<string, unknown>) => {
    const request: Agents.ToolApprovalRequest = { name, tool_call_id: 'call-1', arguments: args };
    return render(
      <RecoilRoot>
        <ApprovalProvider>
          <ArgumentsPreview
            request={request}
            preview={buildApprovalPreview(request)}
            actionId="action-1"
            editable
          />
          <Draft />
        </ApprovalProvider>
      </RecoilRoot>,
    );
  };

  const change = (field: string, value: string) => {
    fireEvent.click(screen.getByRole('button', { name: `Edit: ${field}` }));
    fireEvent.change(screen.getByRole('textbox', { name: field }), { target: { value } });
  };

  const sent = () => JSON.parse(screen.getByTestId('draft').textContent ?? '');

  it('lists no `intent` among what a tool receives, and keeps it in the raw arguments', () => {
    renderArguments('send_message_mcp_telegram', {
      chat_id: 42,
      message: 'hi',
      intent: 'Tell them hi',
      silent: true,
    });
    expect(screen.getByTestId('other-params')).toHaveTextContent('silent');
    expect(screen.getByTestId('other-params')).not.toHaveTextContent('intent');
    fireEvent.click(screen.getByRole('button', { name: 'Raw arguments' }));
    expect(screen.getByTestId('raw-arguments')).toHaveTextContent('Tell them hi');
  });

  test.each([
    ['a mail', GMAIL, plainMail, 'body', 'email'],
    [
      'a WhatsApp text',
      'MessageSendText_mcp_openwa',
      { sessionId: 's', chatId: '390000000000@c.us', text: 'old' },
      'text',
      'whatsapp',
    ],
    [
      'the caption of a WhatsApp picture',
      'MessageSendImage_mcp_openwa',
      { sessionId: 's', chatId: '390000000000@c.us', url: 'https://example.com/a.png' },
      'caption',
      'whatsapp',
    ],
    [
      'a Telegram message',
      'send_message_mcp_telegram',
      { chat_id: 42, message: 'old' },
      'message',
      'telegram',
    ],
    [
      'a Telegram reply',
      'reply_to_message_mcp_telegram',
      { chat_id: 'team', message_id: 7, text: 'old' },
      'text',
      'telegram',
    ],
    [
      'a Slack message',
      'slack_send_message_mcp_slack-acme',
      { channel_id: 'C123', message: 'old' },
      'message',
      'slack',
    ],
  ])('sends the edited text of %s, and nothing else changed', (_what, name, args, key, kind) => {
    show(name, args);
    expect(screen.getByTestId('message-preview')).toHaveAttribute('data-message-kind', kind);
    change('Message', 'the new text');
    expect(sent()).toEqual({ ...args, [key]: 'the new text' });
  });

  test('sends an edited subject', () => {
    show(GMAIL, plainMail);
    change('Subject', 'Revised numbers');
    expect(sent()).toEqual({ ...plainMail, subject: 'Revised numbers' });
  });

  test('draws a forwarded Telegram message with no text to edit', () => {
    show('forward_message_mcp_telegram', { from_chat_id: 'a', message_id: 3, to_chat_id: 'b' });
    expect(screen.getByTestId('server-adds').textContent).toContain('Forwards message 3 from a');
    expect(screen.queryByRole('button', { name: /^Edit:/ })).toBeNull();
  });
});

describe('arguments another server would read do not change what the preview names', () => {
  test.each([
    [
      'a channel added to a Telegram send',
      'send_message_mcp_telegram',
      { chat_id: 'other', message: 'hi', channel_id: 'friend' },
    ],
    [
      'a forward added to a send',
      'send_message_mcp_telegram',
      { chat_id: 'a', message: 'hi', from_chat_id: 'b', to_chat_id: 'c' },
    ],
    [
      'a second text on a reply',
      'reply_to_message_mcp_telegram',
      { chat_id: 'a', message_id: 1, text: 'sent', message: 'shown' },
    ],
    [
      'a message id on a send',
      'send_message_mcp_telegram',
      { chat_id: 'a', message: 'hi', message_id: 4 },
    ],
    [
      'both files on a WhatsApp picture',
      'MessageSendImage_mcp_openwa',
      { chatId: '1@c.us', url: 'https://example.com/a.png', base64: 'AAAA' },
    ],
  ])('%s keeps the JSON', (_what, name, args) => {
    renderArguments(name, args);
    expect(screen.queryByTestId('message-preview')).toBeNull();
  });

  test('a file on a WhatsApp text is listed, not drawn as sent', () => {
    renderArguments('MessageSendText_mcp_openwa', {
      chatId: '1@c.us',
      text: 'the real text',
      url: 'https://example.com/a.png',
      caption: 'not sent',
    });
    expect(screen.getByTestId('message-body').textContent).toContain('the real text');
    expect(screen.getByTestId('other-params').textContent).toContain('caption');
  });

  test('an answered id that is not one is listed', () => {
    renderArguments('slack_send_message_mcp_slack-acme', {
      channel_id: 'C1',
      message: 'hi',
      thread_ts: { odd: true },
    });
    expect(screen.queryByTestId('message-quoted')).toBeNull();
    expect(screen.getByTestId('other-params').textContent).toContain('thread_ts');
  });
});
