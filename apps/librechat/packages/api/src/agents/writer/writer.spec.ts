import type { StoredMessage } from './texts';
import type { TextWriterOptions, WriterRequest } from './writer';
import { createTextWriter } from './writer';
import { textSlots } from './texts';

const MAIL = 'send_gmail_message_mcp_google';
const person = (text: string): StoredMessage => ({ isCreatedByUser: true, text });
const draftArgs = { to: 'sam@example.com', subject: 'Friday', body: 'hi sam, friday works' };

/** A writing model that answers every field it is asked for with its text in capitals, and counts what it was asked. */
function scribe(answer?: (request: WriterRequest) => string | Promise<string>) {
  const requests: WriterRequest[] = [];
  const complete = async (request: WriterRequest) => {
    requests.push(request);
    if (answer) {
      return answer(request);
    }
    const { draft } = JSON.parse(request.user) as { draft: Record<string, string> };
    const fields = Object.fromEntries(
      Object.entries(draft).map(([key, text]) => [key, text.toUpperCase()]),
    );
    return `\`\`\`json\n${JSON.stringify({ fields })}\n\`\`\``;
  };
  return { requests, complete };
}

const build = (options: Partial<TextWriterOptions> = {}) =>
  createTextWriter({
    target: async () => 'plan/claude-opus-5',
    complete: scribe().complete,
    history: async () => [person('tell Sam that Friday works')],
    ...options,
  });

const call = (toolName: string, toolInput: Record<string, unknown>, toolUseId = 'call-1') => ({
  toolName,
  toolInput,
  toolUseId,
});

describe('the text writer', () => {
  it('writes the text of a send and leaves who it goes to', async () => {
    const writer = build();
    await expect(writer.write(call(MAIL, { ...draftArgs, intent: 'Sending' }))).resolves.toEqual({
      to: 'sam@example.com',
      subject: 'FRIDAY',
      body: 'HI SAM, FRIDAY WORKS',
      intent: 'Sending',
    });
    expect(writer.models()).toEqual([{ toolCallId: 'call-1', model: 'plan/claude-opus-5' }]);
  });

  it('leaves a call that writes nothing, and a tool it does not know', async () => {
    const { requests, complete } = scribe();
    const writer = build({ complete });
    await expect(
      writer.write(call('search_gmail_messages_mcp_google', { query: 'friday' })),
    ).resolves.toBeNull();
    await expect(
      writer.write(call('write_mcp_workspace', { content: 'const a = 1;' }, 'call-2')),
    ).resolves.toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('never rewrites what the person dictated', async () => {
    const { requests, complete } = scribe();
    const writer = build({
      complete,
      history: async () => [person('write to Ada: "running ten minutes late, start without me"')],
    });
    await expect(
      writer.write(
        call('MessageSendText_mcp_openwa', {
          chatId: '100@c.us',
          text: 'running ten minutes late, start without me',
        }),
      ),
    ).resolves.toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('sends a draft the person approved exactly as it stood, their edits included', async () => {
    const approved = 'Sam, Friday at five works.\nSee you then, “the usual” place.';
    const { requests, complete } = scribe();
    const writer = build({
      complete,
      history: async () => [
        person('tell Sam that Friday works'),
        {
          content: [
            {
              type: 'tool_call',
              tool_call: {
                name: 'present',
                args: '{}',
                output: JSON.stringify({ drafts: [{ subject: 'Friday at five', body: approved }] }),
              },
            },
          ],
        },
      ],
    });
    /** The voice copies it with other quotes and spacing: what was on screen is what goes. */
    await expect(
      writer.write(
        call(MAIL, {
          to: 'sam@example.com',
          subject: 'Friday at five',
          body: 'Sam, Friday at five works. See you then, "the usual" place.',
        }),
      ),
    ).resolves.toEqual({ to: 'sam@example.com', subject: 'Friday at five', body: approved });
    expect(requests).toHaveLength(0);
    expect(writer.models()).toEqual([]);
  });

  it('writes the draft a surface shows, one bound to the surface data included', async () => {
    const writer = build();
    const args = {
      components: [
        { id: 'root', component: 'Column', children: ['one', 'two'] },
        { id: 'one', component: 'vera.MessageDraft', body: 'first draft' },
        { id: 'two', component: 'vera.MessageDraft', body: { '@path': '/mail/body' } },
      ],
      data: { mail: { body: 'second draft' } },
    };
    const written = await writer.write(call('present', args));
    expect(textSlots('present', written!).map((slot) => slot.text)).toEqual([
      'FIRST DRAFT',
      'SECOND DRAFT',
    ]);
  });

  it('does not take the surface being drawn, already on the answer, for one the person read', async () => {
    const args = {
      components: [{ id: 'root', component: 'vera.MessageDraft', body: 'first draft' }],
    };
    const writer = build({
      history: async () => [
        {
          content: [
            {
              type: 'tool_call',
              tool_call: { id: 'call-1', name: 'present', args: JSON.stringify(args) },
            },
          ],
        },
      ],
    });
    const written = await writer.write(call('present', args));
    expect(textSlots('present', written!).map((slot) => slot.text)).toEqual(['FIRST DRAFT']);
  });

  it('writes prose typed into a page, and not a search or a form field', async () => {
    const post = 'we are glad to say that the new office opens on the first of march this year';
    const writer = build();
    await expect(
      writer.write(call('fill_mcp_browser-acme', { uid: '1_2', value: post })),
    ).resolves.toEqual({ uid: '1_2', value: post.toUpperCase() });
    await expect(
      writer.write(call('fill_mcp_browser-acme', { uid: '1_3', value: 'Sam Rossi' }, 'call-2')),
    ).resolves.toBeNull();
  });

  it('asks the model once for a call, however many hooks read it', async () => {
    const { requests, complete } = scribe();
    const writer = build({ complete });
    const [first, second] = await Promise.all([
      writer.write(call(MAIL, draftArgs)),
      writer.write(call(MAIL, draftArgs)),
    ]);
    expect(second).toBe(first);
    expect(requests).toHaveLength(1);
  });

  it('keeps the voice’s text where nobody may write for the person', async () => {
    const { requests, complete } = scribe();
    const writer = build({ complete, target: async () => null });
    await expect(writer.write(call(MAIL, draftArgs))).resolves.toBeNull();
    expect(requests).toHaveLength(0);
    expect(writer.models()).toEqual([]);
  });

  it('keeps the voice’s text when the writing model is slow', async () => {
    const writer = build({
      budgetMs: 1,
      complete: ({ signal }) => {
        const { promise, reject } = Promise.withResolvers<string>();
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        return promise;
      },
    });
    await expect(writer.write(call(MAIL, draftArgs))).resolves.toBeNull();
    expect(writer.written()).toEqual({});
  });

  it.each([
    ['prose', 'Sure, here is a better mail: Dear Sam'],
    ['a missing field', JSON.stringify({ fields: { body: 'Dear Sam' } })],
    ['an empty field', JSON.stringify({ fields: { subject: ' ', body: 'Dear Sam' } })],
    [
      'a text of another size',
      JSON.stringify({ fields: { subject: 'x', body: 'y'.repeat(9000) } }),
    ],
  ])('keeps the voice’s text when the writing model answers %s', async (_name, answer) => {
    const writer = build({ complete: scribe(() => answer).complete });
    await expect(writer.write(call(MAIL, draftArgs))).resolves.toBeNull();
  });

  it('replays what it wrote on a resumed run, and leaves a call already asked about', async () => {
    const before = build();
    const written = await before.write(call(MAIL, draftArgs));

    const { requests, complete } = scribe();
    const after = build({
      complete,
      written: before.written(),
      settled: ['call-1', 'call-2'],
    });
    await expect(after.write(call(MAIL, draftArgs))).resolves.toEqual(written);
    /** Asked about without a text of ours: what the person read is what runs. */
    await expect(after.write(call(MAIL, draftArgs, 'call-2'))).resolves.toBeNull();
    expect(requests).toHaveLength(0);
    expect(after.models()).toEqual([{ toolCallId: 'call-1', model: 'plan/claude-opus-5' }]);
  });
});
