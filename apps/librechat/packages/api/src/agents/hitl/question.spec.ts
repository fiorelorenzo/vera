import type { Agents, TToolApprovalQuestions } from 'librechat-data-provider';
import type { QuestionSources } from './question';
import { describeQuestions } from './question';

const QUESTIONS: TToolApprovalQuestions = {
  templates: [
    {
      tool: ['delete_label'],
      it: {
        ask: 'Cancello l’etichetta "{id:name}"?',
        line: ['Da {team:name}.', 'Non si può annullare.'],
        yes: 'Cancella',
        done: 'Etichetta "{id:name}" cancellata',
      },
      en: {
        ask: 'Delete the label "{id:name}"?',
        line: ['From {team:name}.', 'This cannot be undone.'],
        yes: 'Delete',
        done: 'Deleted the label "{id:name}"',
      },
    },
    {
      tool: ['delete_label'],
      it: {
        ask: 'Cancello un’etichetta?',
        line: ['Non si può annullare.'],
        yes: 'Cancella',
        done: 'Etichetta cancellata',
      },
      en: {
        ask: 'Delete a label?',
        line: ['This cannot be undone.'],
        yes: 'Delete',
        done: 'Deleted a label',
      },
    },
    {
      tool: ['browser_click'],
      when: { class: '^purchase$' },
      it: {
        ask: 'Pago {amount} a {host}?',
        line: ['Premo "{label}".'],
        yes: 'Paga {amount}',
        done: 'Pagati {amount} a {host}',
      },
      en: {
        ask: 'Pay {amount} to {host}?',
        line: ['I press "{label}".'],
        yes: 'Pay {amount}',
        done: 'Paid {amount} to {host}',
      },
    },
  ],
};

const action = (
  name: string,
  args: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Agents.ToolApprovalRequest => ({
  tool_call_id: 'call_1',
  name,
  arguments: args,
  ...extra,
});

const ask = (request: Agents.ToolApprovalRequest, sources: Partial<QuestionSources> = {}) =>
  describeQuestions(
    { type: 'tool_approval', action_requests: [request], review_configs: [] },
    { questions: QUESTIONS, language: 'it', ...sources },
  )?.call_1;

describe('describeQuestions', () => {
  it('names an id from what the chat read, and only when the reads agree on one name', () => {
    const request = action('delete_label_mcp_linear', { id: 'lbl_a1b2c3d4' });
    const named = ask(request, {
      reads: () => [JSON.stringify({ id: 'lbl_a1b2c3d4', name: 'Vecchi ordini' })],
    });
    expect(named?.ask).toBe('Cancello l’etichetta "Vecchi ordini"?');
    expect(named?.line).toBe('Non si può annullare.');

    const torn = ask(request, {
      reads: () => [
        JSON.stringify([
          { id: 'lbl_a1b2c3d4', name: 'Vecchi ordini' },
          { id: 'lbl_a1b2c3d4', name: 'Nuovi ordini' },
        ]),
      ],
    });
    expect(torn?.ask).toBe('Cancello un’etichetta?');
    expect(ask(request)?.ask).toBe('Cancello un’etichetta?');
  });

  it('asks a payment with what the browser guard read of the page', () => {
    const question = ask(action('browser_click_mcp_browser', { ref: 'e12' }), {
      guardAsk: () => ({
        class: 'purchase',
        host: 'fatture.example',
        amount: '49 €',
        label: 'Paga ora',
      }),
    });
    expect(question).toMatchObject({
      ask: 'Pago 49 € a fatture.example?',
      line: 'Premo "Paga ora".',
      yes: 'Paga 49 €',
    });
  });

  it('says it does not know what a call no sentence fits changes', () => {
    const question = ask(action('archive_thing_mcp_acme', { name: 'Report trimestrale' }), {
      serverTitle: () => 'Acme',
    });
    expect(question?.ask).toContain('Acme');
    expect(question?.ask).toContain('Report trimestrale');
    expect(question?.line).toBe('Non so cosa cambia né se si può annullare.');
  });

  it.each([
    ['it', 'Non so cosa cambia né se si può annullare.'],
    ['en', 'I do not know what it changes or whether it can be undone.'],
  ] as const)('ends the sentence of a value once (%s)', (language, unknown) => {
    const line = (body: string) =>
      ask(action('do_it_mcp_linear', { note: body }), { language })?.line;
    expect(line('Consegna entro oggi.')).toBe(`Note: Consegna entro oggi. ${unknown}`);
    expect(line('Serve entro oggi?')).toBe(`Note: Serve entro oggi? ${unknown}`);
    expect(line('Così:')).toBe(`Note: Così. ${unknown}`);
    expect(line('Entro oggi.;')).toBe(`Note: Entro oggi. ${unknown}`);
    expect(line('Ha detto ‘oggi.’')).toBe(`Note: Ha detto ‘oggi.’ ${unknown}`);
    const two = ask(action('do_it_mcp_linear', { note: 'Entro oggi.', other: 'Con calma.' }), {
      language,
    })?.line;
    expect(two).toBe(`Note: Entro oggi, Other: Con calma. ${unknown}`);
    /* Cut right after a full stop: one ellipsis and nothing beside it. */
    const head = `${'abc '.repeat(11)}ab`;
    expect(line(`${head}. ${'abc '.repeat(10)}`)).toBe(`Note: ${head}… ${unknown}`);
  });

  it('never shows a secret, in the sentence or in the details', () => {
    const question = ask(
      action('connect_thing_mcp_acme', {
        name: 'sk-live-0123456789abcdefghij',
        password: 'hunter2',
      }),
    );
    const said = JSON.stringify(question);
    expect(said).not.toContain('hunter2');
    expect(said).not.toContain('sk-live-0123456789abcdefghij');
  });

  it('says a file it could not check was not checked', () => {
    const question = ask(
      action(
        'delete_label_mcp_linear',
        { id: 'x' },
        {
          files: [
            { argument: 'file', path: 'a/offerta.pdf', name: 'offerta.pdf', unverified: true },
          ],
        },
      ),
    );
    expect(question?.line).toContain('"offerta.pdf" non è stato controllato.');
  });

  it('asks nothing for a message, which its own card asks', () => {
    const pause: Agents.ToolApprovalInterruptPayload = {
      type: 'tool_approval',
      action_requests: [
        action('send_message_mcp_openwa', { text: 'ciao' }, { message: { channel: 'whatsapp' } }),
        { ...action('delete_label_mcp_linear', { id: 'x' }), tool_call_id: 'call_2' },
      ],
      review_configs: [],
    };
    const questions = describeQuestions(pause, { questions: QUESTIONS, language: 'it' });
    expect(Object.keys(questions ?? {})).toEqual(['call_2']);
  });

  it('tells a program that only reads from one it cannot read, and keeps an address readable', () => {
    const questions: TToolApprovalQuestions = {
      templates: ['^read$', '^$', '^delete$'].map((action) => {
        const words = { ask: action, line: [], yes: 'x', done: 'x' };
        return { tool: ['run'], when: { 'request.action': action }, it: words, en: words };
      }),
    };
    const run = (scriptRequests: QuestionSources['scriptRequests']) =>
      ask(action('run_mcp_site', { code: 'x' }), { questions, scriptRequests })?.ask;
    expect(run(() => [{ method: 'GET', url: 'https://api.example/posts' }])).toBe('^read$');
    expect(run(() => null)).toBe('^$');

    const url = 'https://api.example/email-marketing/v1/campaigns/abc/send';
    const facts = ask(action('call_mcp_site', { method: 'POST', url }))?.facts;
    expect(facts?.map((fact) => fact.value)).toContain(url);
  });

  it('names the gravest write of a script, and says when it is made for several', () => {
    const questions: TToolApprovalQuestions = {
      resources: { products: { en: 'a product', it: 'un prodotto' } },
      resourcesMany: { products: { en: 'several products', it: 'più prodotti' } },
      templates: ['delete', 'create'].map((action) => {
        const words = { ask: `${action} {request.resource}`, line: [], yes: 'x', done: 'x' };
        return { tool: ['run'], when: { 'request.action': action }, it: words, en: words };
      }),
    };
    const url = 'https://api.example/v1/products';
    const question = ask(action('run_mcp_site', { code: 'x' }), {
      questions,
      scriptRequests: () => [
        { method: 'POST', url },
        { method: 'DELETE', url: `${url}/1`, repeated: true },
      ],
    });
    expect(question?.ask).toBe('delete più prodotti');
    expect(question?.line).toContain("E un'altra modifica.");
  });

  it('keeps everything that runs readable: nested rows, a long path, an invisible mark', () => {
    const folder = 'Documenti/preventivi-clienti-studio-rossi-anno-2026/bozze';
    const facts = ask(
      action('append_mcp_sheet', { path: folder, rows: [{ total: 500 }], to: 'a\u202eb' }),
    )?.facts.map((fact) => fact.value);
    expect(facts).toEqual([folder, '[{"total":500}]', 'a\\u202eb']);
  });

  it('says plainly that it cannot tell what a tool given only codes does', () => {
    const question = ask(action('run_op_mcp_studio', { op: 'x7', ref: 'ref_8Hs72kLmQ9' }));
    expect(question?.ask).toBe('Non so dire cosa fa: chiedilo a Vera prima');
  });

  it('names nothing when any write of a script is made again', () => {
    const words = { ask: '{request.resource} {request.id}', line: [], yes: 'x', done: 'x' };
    const many = { ask: '{request.resource}', line: [], yes: 'x', done: 'x' };
    const questions: TToolApprovalQuestions = {
      resources: { products: { en: 'a product', it: 'un prodotto' } },
      resourcesMany: { products: { en: 'several products', it: 'più prodotti' } },
      templates: [words, many].map((each) => ({ tool: ['run'], it: each, en: each })),
    };
    const url = 'https://api.example/v1/products';
    const question = ask(action('run_mcp_site', { code: 'x' }), {
      questions,
      scriptRequests: () => [
        { method: 'DELETE', url: `${url}/first` },
        { method: 'POST', url, repeated: true },
      ],
    });
    expect(question?.ask).toBe('più prodotti');
  });
});
