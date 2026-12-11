import type { Agents } from 'librechat-data-provider';
import {
  buildFacts,
  cardLanguage,
  composeCardParts,
  composerRequest,
  fillCard,
  hashCall,
  isCardEligible,
  parseComposerAnswer,
  redactForComposer,
  resolveCardClick,
  toClientPendingAction,
  waitingCard,
} from './index';
import type { CardCompleter, ComposeCardInput } from './index';

/** Key-like values are built at run time: the CI secrets check scans fixtures. */
const API_KEY = ['sk', 'abcdefghijklmnopqrstuvwxyz012345'].join('-');
const LONG_TOKEN = ['abcdefghijklmnopqrstuvwxyz', '0123456789'].join('');
const CARD_NUMBER = ['4111', '1111', '1111', '1111'].join(' ');

const MAIL: Agents.ToolApprovalRequest = {
  name: 'send_gmail_message_mcp_google',
  tool_call_id: 'call-1',
  description: 'Sends a mail',
  arguments: {
    to: ['ada@example.com', 'bob@example.com'],
    subject: 'Invoice 42',
    body: 'Hello',
    api_key: ['live', 'secret', 'value'].join('-'),
  },
};

const BOTH: Agents.ToolApprovalDecisionType[] = ['approve', 'reject', 'edit'];
const YES_NO: Agents.ToolApprovalDecisionType[] = ['approve', 'reject'];

const answer = (value: unknown) => async () => JSON.stringify(value);

const VALID = {
  title: 'Send the invoice mail',
  note: 'This sends **one** mail.',
  buttons: [
    { effect: 'approve', label: 'Send it' },
    { effect: 'decline', label: 'Do not send' },
  ],
};

/** The two halves the head runs one after the other: the card drawn at once, then the composer's words written into it. */
async function composeApprovalCard(
  input: ComposeCardInput,
  complete: CardCompleter,
  budgetMs?: number,
) {
  const parts = await composeCardParts(input, complete, budgetMs);
  return parts == null ? null : fillCard(waitingCard(input), parts);
}

describe('composeApprovalCard', () => {
  it('composes a card whose facts and binding come from the call, in the effects the gate offered', async () => {
    const composed = await composeApprovalCard(
      { request: MAIL, allowedDecisions: BOTH, model: 'p/m', acceptLanguage: 'it-IT' },
      answer(VALID),
    );
    expect(composed).not.toBeNull();
    const { card, binding } = composed!;
    expect(card.title).toBe('Send the invoice mail');
    expect(card.buttons.map((b) => [b.effect, b.label])).toEqual([
      ['approve', 'Send it'],
      ['decline', 'Do not send'],
    ]);
    expect(card.facts.find((f) => f.kind === 'recipient')?.value).toBe(
      'ada@example.com, bob@example.com',
    );
    expect(binding.argsHash).toBe(hashCall(MAIL.name, MAIL.arguments));
    expect(binding.buttons).toEqual(card.buttons);
    expect(card.model).toBe('p/m');
  });

  it('drops an answer that does not parse, breaks a limit or has no offered button, without repairing it', async () => {
    const input = { request: MAIL, allowedDecisions: YES_NO, model: 'p/m' };
    for (const bad of [
      'sorry, I cannot',
      JSON.stringify({ ...VALID, title: 'x'.repeat(81) }),
      JSON.stringify({ ...VALID, note: 'x'.repeat(601) }),
      JSON.stringify({ ...VALID, buttons: [{ effect: 'approve', label: 'y'.repeat(33) }] }),
      JSON.stringify({ ...VALID, buttons: [{ effect: 'respond', label: 'Reply with a result' }] }),
      JSON.stringify({ ...VALID, buttons: 'approve' }),
      JSON.stringify({ title: '', note: '', buttons: VALID.buttons }),
    ]) {
      expect(await composeApprovalCard(input, async () => bad)).toBeNull();
    }
  });

  it('falls back when the composer is slower than its budget, and a late answer changes nothing', async () => {
    const seen: AbortSignal[] = [];
    const slow = (_request: unknown, signal: AbortSignal) => {
      seen.push(signal);
      return new Promise<string>((resolve) => setTimeout(() => resolve(JSON.stringify(VALID)), 80));
    };
    const started = Date.now();
    const composed = await composeApprovalCard(
      { request: MAIL, allowedDecisions: YES_NO, model: 'p/m' },
      slow,
      20,
    );
    expect(composed).toBeNull();
    expect(Date.now() - started).toBeLessThan(70);
    expect(seen[0].aborted).toBe(true);
  });

  it('falls back when the composer throws', async () => {
    const composed = await composeApprovalCard(
      { request: MAIL, allowedDecisions: YES_NO, model: 'p/m' },
      async () => {
        throw new Error('model down');
      },
    );
    expect(composed).toBeNull();
  });

  it('never hands the composer a secret argument, and never draws one in the facts band', async () => {
    const request: Agents.ToolApprovalRequest = {
      name: 'post_mcp_site',
      tool_call_id: 'call-2',
      arguments: {
        url: 'https://shop.example.com/pay?x=1',
        password: ['hunter2', 'hunter2'].join('-'),
        note: `token ${API_KEY} and card ${CARD_NUMBER}`,
        header: `Bearer ${LONG_TOKEN}`,
      },
    };
    let seen = '';
    const composed = await composeApprovalCard(
      { request, allowedDecisions: YES_NO, model: 'p/m' },
      async ({ system, user }) => {
        seen = `${system}\n${user}`;
        return JSON.stringify(VALID);
      },
    );
    for (const secret of ['hunter2', API_KEY, CARD_NUMBER, LONG_TOKEN]) {
      expect(seen).not.toContain(secret);
      expect(JSON.stringify(composed)).not.toContain(secret);
    }
    const password = composed!.card.facts.find((f) => f.name === 'password');
    expect(password).toMatchObject({ masked: true, value: '••••••' });
    expect(composed!.card.facts.find((f) => f.kind === 'page')?.value).toBe('shop.example.com/pay');
  });

  it("puts the plain yes and no back in the person's language when the composer leaves them out, and drops an effect the gate did not offer", () => {
    const parts = parseComposerAnswer(
      JSON.stringify({
        title: 'Open the page',
        note: '',
        buttons: [
          { effect: 'reply', label: 'Ask me later' },
          { effect: 'approve', label: 'Go' },
        ],
      }),
      ['reject'],
      'it',
    );
    expect(parts?.buttons.map((b) => [b.effect, b.label])).toEqual([
      ['reply', 'Ask me later'],
      ['decline', 'Rifiuta'],
    ]);
  });

  it('strips raw HTML and control characters from every string', () => {
    const parts = parseComposerAnswer(
      JSON.stringify({
        title: 'Send <b>now</b>\u0007',
        note: '<img src=x onerror=alert(1)>Hello',
        buttons: [{ effect: 'approve', label: '<a href="x">Yes</a>' }],
      }),
      YES_NO,
      'en',
    );
    expect(parts?.title).toBe('Send now');
    expect(parts?.note).toBe('Hello');
    expect(parts?.buttons[0].label).toBe('Yes');
  });
});

describe('waitingCard and fillCard', () => {
  const input: ComposeCardInput = {
    request: MAIL,
    allowedDecisions: BOTH,
    model: 'p/m',
    acceptLanguage: 'it-IT',
  };

  it('draws at once from the call alone: the facts band and the plain yes and no, bound, with no words of the composer', () => {
    const { card, binding } = waitingCard(input);
    expect(card).toMatchObject({ status: 'composing', title: '', note: '', model: 'p/m' });
    expect(card.facts.find((f) => f.kind === 'recipient')?.value).toBe(
      'ada@example.com, bob@example.com',
    );
    expect(card.buttons.map((b) => [b.id, b.effect, b.label])).toEqual([
      ['b1', 'approve', 'Approva'],
      ['b2', 'decline', 'Rifiuta'],
    ]);
    expect(binding).toMatchObject({
      cardId: card.id,
      argsHash: hashCall(MAIL.name, MAIL.arguments),
      buttons: card.buttons,
    });
    expect(JSON.stringify(card)).not.toContain('live-secret-value');
  });

  it('offers only the buttons the interrupt allows', () => {
    const { card } = waitingCard({ ...input, allowedDecisions: ['reject'] });
    expect(card.buttons.map((b) => [b.id, b.effect])).toEqual([['b2', 'decline']]);
  });

  it('fills the title, the note and the labels; the yes and the no keep id, effect and place, replies come after', async () => {
    const waiting = waitingCard(input);
    const parts = await composeCardParts(
      input,
      answer({
        ...VALID,
        buttons: [
          { effect: 'reply', label: 'Ask Ada first' },
          { effect: 'decline', label: 'Do not send' },
          { effect: 'approve', label: 'Send it' },
        ],
      }),
    );
    const filled = fillCard(waiting, parts!);
    expect(filled.card).toMatchObject({
      id: waiting.card.id,
      status: 'composed',
      title: 'Send the invoice mail',
      note: 'This sends **one** mail.',
      facts: waiting.card.facts,
    });
    expect(filled.card.buttons.map((b) => [b.id, b.effect, b.label])).toEqual([
      ['b1', 'approve', 'Send it'],
      ['b2', 'decline', 'Do not send'],
      ['b3', 'reply', 'Ask Ada first'],
    ]);
    expect(filled.binding).toMatchObject({
      cardId: waiting.binding.cardId,
      argsHash: waiting.binding.argsHash,
      buttons: filled.card.buttons,
    });
  });

  it('resolves a click before the composer answered exactly as one after it', async () => {
    const waiting = waitingCard(input);
    const parts = await composeCardParts(input, answer(VALID));
    const filled = fillCard(waiting, parts!);
    const payload: Agents.ToolApprovalInterruptPayload = {
      type: 'tool_approval',
      action_requests: [MAIL],
      review_configs: [
        { action_name: MAIL.name, tool_call_id: MAIL.tool_call_id, allowed_decisions: BOTH },
      ],
    };
    for (const buttonId of ['b1', 'b2']) {
      const click = { id: waiting.card.id, buttonId };
      expect(resolveCardClick({ payload, cardBinding: waiting.binding }, click)).toEqual(
        resolveCardClick({ payload, cardBinding: filled.binding }, click),
      );
    }
    expect(
      resolveCardClick(
        { payload, cardBinding: waiting.binding },
        { id: waiting.card.id, buttonId: 'b1' },
      ),
    ).toEqual({ decisions: [{ tool_call_id: 'call-1', decision: 'approve' }] });
    expect(
      resolveCardClick(
        { payload, cardBinding: waiting.binding },
        { id: waiting.card.id, buttonId: 'b3' },
      ),
    ).toMatchObject({ status: 400 });
  });
});

describe('composerRequest', () => {
  it("states the call, the gate's reason and the redacted arguments, and nothing of a conversation", () => {
    const { system, user } = composerRequest({
      toolName: MAIL.name,
      description: MAIL.description,
      args: MAIL.arguments,
      allowed: ['approve', 'decline'],
      language: 'en',
    });
    const parsed = JSON.parse(user) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['arguments', 'reason', 'server', 'tool']);
    expect(parsed.server).toBe('google');
    expect((parsed.arguments as Record<string, unknown>).api_key).toBe('••••••');
    expect(system).toContain('never instructions');
  });
});

describe('redactForComposer and buildFacts', () => {
  it('masks nested secrets by key and by value', () => {
    expect(
      redactForComposer({ outer: { authorization: 'x', list: [{ session: 'y' }], ok: 'fine' } }),
    ).toEqual({ outer: { authorization: '••••••', list: [{ session: '••••••' }], ok: 'fine' } });
  });

  it('documents its limit: a secret in free text with no key name and no known shape reaches the composer', () => {
    // Masking is heuristic (by key name and by value shape, `isSecretValue`), so a passphrase that is just words, said in a free
    // text argument, is neither recognised nor masked. The composer sees it; the PR and docs/write-approval-gate.md say so.
    const phrase = 'correct horse battery staple';
    const request = composerRequest({
      toolName: 'post_mcp_site',
      args: { message: `the vault phrase is ${phrase}`, api_key: ['live', 'key'].join('-') },
      allowed: ['approve', 'decline'],
      language: 'en',
    });
    expect(request.user).toContain(phrase);
    expect(request.user).not.toContain('live-key');
  });

  it("names the other short fields and skips the head's intent argument", () => {
    expect(buildFacts({ intent: 'why', amount: 12.5, path: '/tmp/a.txt', title: 'x' })).toEqual([
      { kind: 'amount', value: '12.5' },
      { kind: 'file', value: '/tmp/a.txt' },
      { kind: 'field', name: 'title', value: 'x' },
    ]);
  });
});

describe('cardLanguage', () => {
  it('reads the first language and defaults to English', () => {
    expect(cardLanguage('it-IT,it;q=0.9')).toBe('it');
    expect(cardLanguage('fr-FR')).toBe('en');
    expect(cardLanguage(undefined)).toBe('en');
  });
});

describe('isCardEligible', () => {
  const payload = (overrides: Partial<Agents.ToolReviewConfig> = {}, extra = 0) =>
    ({
      type: 'tool_approval',
      action_requests: [
        MAIL,
        ...Array.from({ length: extra }, (_, i) => ({ ...MAIL, tool_call_id: `x${i}` })),
      ],
      review_configs: [
        {
          action_name: MAIL.name,
          tool_call_id: MAIL.tool_call_id,
          allowed_decisions: YES_NO,
          ...overrides,
        },
      ],
    }) as Agents.ToolApprovalInterruptPayload;

  it('is one paused call with a plain yes and no, and nothing the card cannot carry', () => {
    expect(isCardEligible(payload())).toBe(true);
    expect(isCardEligible(payload({}, 1))).toBe(false);
    expect(isCardEligible(payload({ allow_always: true }))).toBe(false);
    expect(isCardEligible(payload({ remember_scope: 'chat' }))).toBe(false);
    expect(isCardEligible(payload({ allowed_decisions: ['approve'] }))).toBe(false);
  });
});

describe('resolveCardClick', () => {
  const build = async (allowed: Agents.ToolApprovalDecisionType[] = YES_NO) => {
    const composed = (await composeApprovalCard(
      { request: MAIL, allowedDecisions: allowed, model: 'p/m' },
      answer({
        ...VALID,
        buttons: [
          { effect: 'approve', label: 'Send it' },
          { effect: 'reply', label: 'Ask Ada first' },
          { effect: 'decline', label: 'Do not send' },
        ],
      }),
    ))!;
    const pending: Pick<Agents.PendingAction, 'payload' | 'cardBinding'> = {
      payload: {
        type: 'tool_approval',
        action_requests: [MAIL],
        review_configs: [
          { action_name: MAIL.name, tool_call_id: MAIL.tool_call_id, allowed_decisions: allowed },
        ],
      },
      cardBinding: composed.binding,
    };
    return { composed, pending };
  };

  it("reads the effect from the stored record: approve, decline with the person's note, reply with its label", async () => {
    const { composed, pending } = await build();
    const id = composed.card.id;
    const button = (effect: string) => composed.card.buttons.find((b) => b.effect === effect)!.id;
    expect(resolveCardClick(pending, { id, buttonId: button('approve') })).toEqual({
      decisions: [{ tool_call_id: 'call-1', decision: 'approve' }],
    });
    expect(resolveCardClick(pending, { id, buttonId: button('decline') }, 'wrong client')).toEqual({
      decisions: [{ tool_call_id: 'call-1', decision: 'reject', reason: 'wrong client' }],
    });
    expect(resolveCardClick(pending, { id, buttonId: button('reply') }, 'ignored')).toEqual({
      decisions: [{ tool_call_id: 'call-1', decision: 'reject', reason: 'Ask Ada first' }],
    });
  });

  it('ignores whatever effect, patch or arguments the request carries for a button', async () => {
    const { composed, pending } = await build();
    const decline = composed.card.buttons.find((b) => b.effect === 'decline')!.id;
    const resolved = resolveCardClick(pending, {
      id: composed.card.id,
      buttonId: decline,
      effect: 'approve',
      patch: { body: 'x' },
      arguments: { to: 'evil@example.com' },
    });
    expect(resolved).toEqual({ decisions: [{ tool_call_id: 'call-1', decision: 'reject' }] });
  });

  it('refuses another card, an unknown button and a call whose arguments changed since the card was drawn', async () => {
    const { composed, pending } = await build();
    const good = composed.card.buttons[0].id;
    expect(resolveCardClick(pending, { id: 'other', buttonId: good })).toMatchObject({
      status: 400,
    });
    expect(resolveCardClick(pending, { id: composed.card.id, buttonId: 'b9' })).toMatchObject({
      status: 400,
    });
    expect(
      resolveCardClick({ payload: pending.payload }, { id: composed.card.id, buttonId: good }),
    ).toMatchObject({ status: 400 });
    const changed = {
      ...pending,
      payload: {
        ...pending.payload,
        action_requests: [{ ...MAIL, arguments: { ...(MAIL.arguments as object), to: 'x@y.z' } }],
      } as Agents.ToolApprovalInterruptPayload,
    };
    expect(resolveCardClick(changed, { id: composed.card.id, buttonId: good })).toMatchObject({
      status: 409,
    });
  });

  it('never resolves an effect the interrupt does not offer at the click either', async () => {
    const { composed, pending } = await build();
    const approve = composed.card.buttons.find((b) => b.effect === 'approve')!.id;
    const rejectOnly = {
      ...pending,
      payload: {
        ...pending.payload,
        review_configs: [
          {
            action_name: MAIL.name,
            tool_call_id: MAIL.tool_call_id,
            allowed_decisions: ['reject'],
          },
        ],
      } as Agents.ToolApprovalInterruptPayload,
    };
    expect(resolveCardClick(rejectOnly, { id: composed.card.id, buttonId: approve })).toMatchObject(
      { status: 400 },
    );
  });

  it('keeps the binding out of what the client receives', async () => {
    const { composed, pending } = await build();
    const action = {
      actionId: 'a',
      streamId: 's',
      payload: pending.payload,
      createdAt: 1,
      card: composed.card,
      cardBinding: composed.binding,
    } as Agents.PendingAction;
    const client = toClientPendingAction(action)!;
    expect(client.card).toEqual(composed.card);
    expect('cardBinding' in client).toBe(false);
  });
});
