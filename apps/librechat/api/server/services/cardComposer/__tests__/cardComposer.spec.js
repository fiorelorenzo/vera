/** The head's half of the approval card composer: the card drawn at once, when it asks the model, what it writes back, and every way it leaves today's card. */
const { cardComposerModel, waitingCardFor, finishCard } = require('../index');

const PAYLOAD = {
  type: 'tool_approval',
  action_requests: [
    {
      name: 'create_note_mcp_double',
      tool_call_id: 'call-1',
      description: 'Creates a note',
      arguments: { title: 'standup' },
    },
  ],
  review_configs: [
    {
      action_name: 'create_note',
      tool_call_id: 'call-1',
      allowed_decisions: ['approve', 'reject'],
    },
  ],
};
const PERSON = { id: 'user-1', email: 'ada@example.test' };
const ANSWER = JSON.stringify({
  title: 'Create the note',
  note: 'One note.',
  buttons: [
    { effect: 'approve', label: 'Create it' },
    { effect: 'decline', label: 'Leave it' },
  ],
});

describe('cardComposer', () => {
  const original = process.env.TENANT_CARD_COMPOSER;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.TENANT_CARD_COMPOSER;
    } else {
      process.env.TENANT_CARD_COMPOSER = original;
    }
  });

  it('reads the card model from the tenant env, and is off without one', () => {
    delete process.env.TENANT_CARD_COMPOSER;
    expect(cardComposerModel()).toBeNull();
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    expect(cardComposerModel()).toBe('claude/haiku');
    process.env.TENANT_CARD_COMPOSER = '{"model":null}';
    expect(cardComposerModel()).toBeNull();
    process.env.TENANT_CARD_COMPOSER = 'not json';
    expect(cardComposerModel()).toBeNull();
  });

  /** The stored pause and the lifecycle's one guarded write on it, as the job store does it: a decision that won leaves it alone. */
  const pause = (language = 'en') => {
    const waiting = waitingCardFor({ payload: PAYLOAD, language });
    const state = {
      resolved: false,
      pending: {
        actionId: 'action-1',
        streamId: 'stream-1',
        payload: PAYLOAD,
        createdAt: 1,
        card: waiting.card,
        cardBinding: waiting.binding,
      },
    };
    const approvals = {
      amendPending: jest.fn(async (_streamId, actionId, next) => {
        if (state.resolved || actionId !== state.pending.actionId) {
          return null;
        }
        state.pending = next(state.pending);
        return state.pending;
      }),
    };
    const emitted = [];
    const emit = jest.fn(async (data) => {
      emitted.push(data);
    });
    const finish = (extra) =>
      finishCard({
        streamId: 'stream-1',
        pendingAction: state.pending,
        payload: PAYLOAD,
        person: PERSON,
        language,
        approvals,
        emit,
        ...extra,
      });
    return { waiting, state, approvals, emitted, emit, finish };
  };

  it('draws the card at once from the call alone, with no model call and no model needed to build it', () => {
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    const { waiting } = pause('it');
    expect(waiting.card).toMatchObject({ status: 'composing', title: '', model: 'claude/haiku' });
    expect(waiting.card.buttons.map((b) => [b.id, b.effect, b.label])).toEqual([
      ['b1', 'approve', 'Approva'],
      ['b2', 'decline', 'Rifiuta'],
    ]);
    expect(waiting.binding.buttons).toEqual(waiting.card.buttons);
  });

  it('fills the card once the model answers, under its own ledger row, and tells the clients without the binding', async () => {
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    const complete = jest.fn(async () => ({ text: ANSWER }));
    const { state, emitted, finish } = pause('it');
    expect(await finish({ complete })).toBe(true);
    expect(state.pending.card).toMatchObject({
      id: state.pending.cardBinding.cardId,
      status: 'composed',
      title: 'Create the note',
      note: 'One note.',
    });
    expect(state.pending.card.buttons.map((b) => [b.id, b.label])).toEqual([
      ['b1', 'Create it'],
      ['b2', 'Leave it'],
    ]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].card.title).toBe('Create the note');
    expect('cardBinding' in emitted[0]).toBe(false);
    const [request, person] = complete.mock.calls[0];
    expect(request).toMatchObject({ model: 'claude/haiku', context: 'approval-card' });
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.user).not.toContain('conversation');
    expect(person).toBe(PERSON);
  });

  it('leaves the plain approval card when the model fails, answers nonsense, or is slower than the budget', async () => {
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    let aborted = false;
    const slow = ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        setTimeout(() => resolve({ text: ANSWER }), 100);
      });
    const cases = [
      {
        complete: async () => {
          throw new Error('no account for this person');
        },
      },
      { complete: async () => ({ text: 'sure!' }) },
      { budgetMs: 20, complete: slow },
    ];
    for (const extra of cases) {
      const { state, emitted, finish } = pause();
      expect(await finish(extra)).toBe(true);
      expect(state.pending.card).toMatchObject({ status: 'composed', title: '', model: '' });
      expect(state.pending.card.buttons.map((button) => button.effect)).toEqual([
        'approve',
        'decline',
      ]);
      expect(state.pending.cardBinding).toBeDefined();
      expect(state.pending.payload).toBe(PAYLOAD);
      expect(emitted).toHaveLength(1);
      expect(emitted[0].card).toMatchObject({ status: 'composed' });
    }
    expect(aborted).toBe(true);
  });

  it('writes and tells nothing when a button was pressed before the composer answered', async () => {
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    const { state, emit, finish } = pause();
    const answered = finish({
      complete: async () => {
        state.resolved = true;
        return { text: ANSWER };
      },
    });
    expect(await answered).toBe(false);
    expect(state.pending.card.status).toBe('composing');
    expect(emit).not.toHaveBeenCalled();
  });

  it('never draws a card without a model set, or for a pause a card cannot word', () => {
    delete process.env.TENANT_CARD_COMPOSER;
    expect(waitingCardFor({ payload: PAYLOAD })).toBeNull();
    process.env.TENANT_CARD_COMPOSER = '{"model":"claude/haiku"}';
    const two = {
      ...PAYLOAD,
      action_requests: [
        ...PAYLOAD.action_requests,
        { ...PAYLOAD.action_requests[0], tool_call_id: 'call-2' },
      ],
    };
    expect(waitingCardFor({ payload: two })).toBeNull();
    expect(
      waitingCardFor({ payload: { type: 'ask_user_question', question: { question: 'x' } } }),
    ).toBeNull();
  });
});
