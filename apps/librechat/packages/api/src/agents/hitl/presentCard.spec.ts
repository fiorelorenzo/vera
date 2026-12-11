import { PRESENT_CARD_LIMITS as L } from 'librechat-data-provider';
import {
  PRESENT_CARD_TOOL_NAME,
  PresentCardError,
  cardAsQuestions,
  cardOutcome,
  createPresentCardTool,
  normalizeCard,
  presentCardToolSchema,
} from './presentCard';
import { isAskToolName } from './askUserQuestionTool';

const button = (extra: Record<string, unknown> = {}) => ({
  effect: 'reply',
  label: 'Yes',
  ...extra,
});
const card = (extra: Record<string, unknown> = {}) => ({
  title: 'Send it?',
  buttons: [button()],
  ...extra,
});
const held = new Set(['send_mail', 'list_files']);

describe('present_card schema caps', () => {
  test('accepts a card at every cap', () => {
    const input = {
      title: 'x'.repeat(L.title),
      body: 'y'.repeat(L.body),
      buttons: Array.from({ length: L.buttons }, () => button({ label: 'z'.repeat(L.label) })),
      fields: Array.from({ length: L.fields }, () => ({ label: 'f'.repeat(L.fieldLabel) })),
      wait: false,
    };
    expect(presentCardToolSchema.safeParse(input).success).toBe(true);
  });

  test.each([
    ['an empty title', card({ title: '' })],
    ['a title over the cap', card({ title: 'x'.repeat(L.title + 1) })],
    ['a body over the cap', card({ body: 'y'.repeat(L.body + 1) })],
    ['no buttons', card({ buttons: [] })],
    ['too many buttons', card({ buttons: Array.from({ length: L.buttons + 1 }, () => button()) })],
    ['a label over the cap', card({ buttons: [button({ label: 'z'.repeat(L.label + 1) })] })],
    [
      'too many fields',
      card({ fields: Array.from({ length: L.fields + 1 }, () => ({ label: 'f' })) }),
    ],
    ['a field label over the cap', card({ fields: [{ label: 'f'.repeat(L.fieldLabel + 1) }] })],
    ['a field that carries a value', card({ fields: [{ label: 'f', value: 'preset' }] })],
    ['an unknown key on the card', card({ approve: true })],
    ['an unknown key on a button', card({ buttons: [button({ decision: 'approve' })] })],
  ])('rejects %s', (_name, input) => {
    expect(presentCardToolSchema.safeParse(input).success).toBe(false);
  });

  test.each(['approve', 'decline', 'approve_edit', 'respond', 'edit', 'run', ''])(
    'a button cannot carry the effect %j: a card never resolves an approval',
    (effect) => {
      expect(presentCardToolSchema.safeParse(card({ buttons: [button({ effect })] })).success).toBe(
        false,
      );
    },
  );
});

describe('normalizeCard', () => {
  const parse = (input: unknown) => presentCardToolSchema.parse(input);

  test('numbers the buttons and fields by position and waits by default', () => {
    const result = normalizeCard(
      parse(
        card({
          buttons: [button(), button({ effect: 'dismiss', label: 'No' })],
          fields: [{ label: 'Why' }],
        }),
      ),
      held,
    );
    expect(result.buttons.map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(result.fields).toEqual([{ id: 'f1', label: 'Why' }]);
    expect(result.wait).toBe(true);
  });

  test('keeps a call_tool for a held tool with the arguments it carries', () => {
    const result = normalizeCard(
      parse(
        card({
          buttons: [
            button({ effect: 'call_tool', tool: 'send_mail', arguments: { to: 'a@example.test' } }),
          ],
        }),
      ),
      held,
    );
    expect(result.buttons[0]).toMatchObject({
      target: 'send_mail',
      args: { to: 'a@example.test' },
    });
  });

  test('refuses a call_tool naming a tool the voice does not hold', () => {
    const input = parse(
      card({ buttons: [button({ effect: 'call_tool', tool: 'wire_money', arguments: {} })] }),
    );
    expect(() => normalizeCard(input, held)).toThrow(PresentCardError);
    expect(() => normalizeCard(input, held)).toThrow(/not a tool you hold/);
  });

  test('refuses a call_tool with no tool, with oversized arguments, and tool fields on another effect', () => {
    expect(() =>
      normalizeCard(parse(card({ buttons: [button({ effect: 'call_tool' })] })), held),
    ).toThrow(/needs the name/);
    expect(() =>
      normalizeCard(
        parse(
          card({
            buttons: [
              button({
                effect: 'call_tool',
                tool: 'send_mail',
                arguments: { body: 'x'.repeat(L.argsJson) },
              }),
            ],
          }),
        ),
        held,
      ),
    ).toThrow(/arguments are longer/);
    expect(() =>
      normalizeCard(parse(card({ buttons: [button({ tool: 'send_mail' })] })), held),
    ).toThrow(/only call_tool/);
  });

  test.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    'http://example.test/',
    '//example.test/',
    'https://user:pw@example.test/',
    '/settings',
  ])('refuses an open button that points to %j', (open) => {
    expect(() =>
      normalizeCard(parse(card({ buttons: [button({ effect: 'open', open })] })), held),
    ).toThrow(PresentCardError);
  });

  test('keeps an open button to an in-app path or an https link, and refuses a target on another effect', () => {
    const result = normalizeCard(
      parse(
        card({
          buttons: [
            button({ effect: 'open', open: '/approvals' }),
            button({ effect: 'open', open: 'https://example.test/x' }),
          ],
        }),
      ),
      held,
    );
    expect(result.buttons.map((b) => b.target)).toEqual(['/approvals', 'https://example.test/x']);
    expect(() =>
      normalizeCard(parse(card({ buttons: [button({ open: '/approvals' })] })), held),
    ).toThrow(/only open/);
  });
});

describe('cardOutcome reads the click against the stored card', () => {
  const stored = normalizeCard(
    presentCardToolSchema.parse(
      card({
        buttons: [
          button({
            effect: 'call_tool',
            label: 'Send it',
            tool: 'send_mail',
            arguments: { to: 'a@example.test' },
          }),
          button({ effect: 'dismiss', label: 'Close' }),
        ],
        fields: [{ label: 'Note' }],
      }),
    ),
    held,
  );

  test('a call_tool outcome carries the stored tool and arguments, and says the press is not the approval', () => {
    const outcome = JSON.parse(cardOutcome(stored, { card: 'b1', f1: 'hello' }));
    expect(outcome.chosen).toMatchObject({
      id: 'b1',
      effect: 'call_tool',
      tool: 'send_mail',
      arguments: { to: 'a@example.test' },
    });
    expect(outcome.fields).toEqual({ Note: 'hello' });
    expect(outcome.next).toMatch(/not that approval/);
  });

  test('an empty field is left out', () => {
    expect(JSON.parse(cardOutcome(stored, { card: 'b2', f1: '-' })).fields).toBeUndefined();
  });

  test.each(['b9', 'approve', 'call_tool', '{"effect":"approve"}', '', 'send_mail'])(
    'an answer that is not a button of the card (%j) chooses nothing',
    (answer) => {
      expect(JSON.parse(cardOutcome(stored, { card: answer })).chosen).toBeNull();
    },
  );
});

describe('the paused batch', () => {
  test('is an ask batch whose first question is the choice, with the effects on its options', () => {
    const stored = normalizeCard(
      presentCardToolSchema.parse(card({ body: 'Body', fields: [{ label: 'Why' }] })),
      held,
    );
    const { questions } = cardAsQuestions(stored);
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatchObject({
      id: 'card',
      header: 'Send it?',
      question: 'Body',
      kind: PRESENT_CARD_TOOL_NAME,
    });
    expect(questions[1]).toEqual({ id: 'f1', question: 'Why' });
  });
});

describe('the tool', () => {
  test('is named present_card and counts with ask_user_question for every pause stamp', () => {
    expect(createPresentCardTool(held).name).toBe(PRESENT_CARD_TOOL_NAME);
    expect(isAskToolName(PRESENT_CARD_TOOL_NAME)).toBe(true);
    expect(isAskToolName('ask_user_question')).toBe(true);
    expect(isAskToolName('send_mail')).toBe(false);
  });

  test('a card that does not wait answers at once and never interrupts', async () => {
    const result = await createPresentCardTool(held).invoke({
      id: 'tc',
      name: PRESENT_CARD_TOOL_NAME,
      type: 'tool_call',
      args: card({ wait: false }),
    });
    expect(JSON.parse(String(result.content ?? result))).toMatchObject({ shown: true });
  });
});
