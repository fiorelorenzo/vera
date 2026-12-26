import { PRESENT_TOOL_NAME, isAskToolName, readSurface } from 'librechat-data-provider';
import {
  PresentError,
  checkPresented,
  createPresentTool,
  presentAsQuestions,
  presentOutcome,
  presentToolSchema,
} from './present';
import type { PresentToolInput } from './present';

const held = new Set(['send_mail']);

const text = (id: string, value: string) => ({ id, component: 'Text', text: value });
const button = (id: string, name: string, context: Record<string, unknown> = {}) => [
  { id, component: 'Button', child: `${id}t`, action: { event: { name, context } } },
  text(`${id}t`, id),
];
const surface = (components: unknown[], extra: Record<string, unknown> = {}): PresentToolInput =>
  presentToolSchema.parse({ title: 'Pick one', components, ...extra });

const row = (...ids: string[]) => ({ id: 'root', component: 'Row', children: ids });

describe('what a voice may show', () => {
  it.each(['approve', 'decline', 'send_edited'])('never a button that would %s', (name) => {
    const input = surface([row('go'), ...button('go', name)]);
    expect(() => checkPresented(input, held)).toThrow(PresentError);
  });

  it('calls only a tool it holds', () => {
    const input = surface([row('go'), ...button('go', 'call_tool', { tool: 'wire_money' })]);
    expect(() => checkPresented(input, held)).toThrow(/not a tool you hold/);
  });

  it('opens only the app paths and https links', () => {
    const input = surface([row('go'), ...button('go', 'open', { url: 'javascript:alert(1)' })]);
    expect(() => checkPresented(input, held)).toThrow(PresentError);
  });

  it('writes the arguments of a call, never binds them to a reference', () => {
    const input = surface(
      [
        row('go'),
        ...button('go', 'call_tool', { tool: 'send_mail', arguments: { to: { '@path': '/r/a' } } }),
      ],
      { refs: { '/r': { call: 'toolu_1' } } },
    );
    expect(() => checkPresented(input, held)).toThrow(/reference/);
  });

  it.each([
    [
      'a relative binding in a referenced list',
      [
        { id: 'root', component: 'List', children: { componentId: 'go', path: '/items' } },
        ...button('go', 'answer', { id: { '@path': 'id' } }),
      ],
      { '/items': { call: 'toolu_1' } },
    ],
    [
      'a parent of the referenced place',
      [row('go'), ...button('go', 'answer', { all: { '@path': '/m' } })],
      { '/m/to': { call: 'toolu_1' } },
    ],
    [
      'a label taken from a reference',
      [
        row('go'),
        { id: 'go', component: 'Button', child: 'got', action: { event: { name: 'answer' } } },
        { id: 'got', component: 'Text', text: { '@path': '/name' } },
      ],
      { '/name': { call: 'toolu_1' } },
    ],
    [
      'a list index spelled another way',
      [
        row('go'),
        ...button('go', 'call_tool', {
          tool: 'send_mail',
          arguments: { to: { '@path': '/list/0/to' } },
        }),
      ],
      { '/list/00/to': { call: 'toolu_1' } },
    ],
    [
      'an item of a list inside a list',
      [
        { id: 'root', component: 'List', children: { componentId: 'inner', path: '/a' } },
        { id: 'inner', component: 'List', children: { componentId: 'go', path: 'b' } },
        ...button('go', 'answer', { id: { '@path': 'id' } }),
      ],
      { '/a/1': { call: 'toolu_1' } },
    ],
    [
      'the description of a picture on the button',
      [
        row('go'),
        { id: 'go', component: 'Button', child: 'pic', action: { event: { name: 'answer' } } },
        {
          id: 'pic',
          component: 'Image',
          url: 'https://example.com/a.png',
          description: { '@path': '/what' },
        },
      ],
      { '/what': { call: 'toolu_1' } },
    ],
  ])('never lets a press tell the model %s', (_what, components, refs) => {
    expect(() => checkPresented(surface(components, { refs }), held)).toThrow(/reference/);
  });

  it('opens a link a reference holds, since the model is told nothing of it', () => {
    const input = surface([row('go'), ...button('go', 'open', { url: { '@path': '/link' } })], {
      refs: { '/link': { call: 'toolu_1' } },
    });
    expect(() => checkPresented(input, held)).not.toThrow();
  });

  it('takes the label every other tool takes', () => {
    expect(() => surface([text('root', 'x')], { intent: 'Showing the file' })).not.toThrow();
  });

  it('gives a preview no button but Open', () => {
    const input = surface([
      {
        id: 'root',
        component: 'vera.ObjectPreview',
        title: 'A',
        action: { event: { name: 'answer' } },
      },
    ]);
    expect(() => checkPresented(input, held)).toThrow(/Open/);
  });

  it('says where a surface outside the catalog is wrong', () => {
    const input = surface([{ id: 'root', component: 'Video', url: 'https://example.com/v' }]);
    expect(() => checkPresented(input, held)).toThrow(/unknown component "Video"/);
  });

  it('reads a Drive file only through a server whose tools the voice holds, and into no input', () => {
    const voice = new Set(['get_drive_file_content_mcp_gws-client']);
    const drive = (account: string, field: object) =>
      surface([{ id: 'root', ...field }], { refs: { '/f': { drive: 'f1', account } } });
    const shown = { component: 'vera.ObjectPreview', title: { '@path': '/f/name' } };
    const typed = { component: 'TextField', label: 'Name', value: { '@path': '/f/name' } };
    expect(() => checkPresented(drive('gws-client', shown), voice)).not.toThrow();
    expect(() => checkPresented(drive('gws-personal', shown), voice)).toThrow('Drive tools');
    expect(() => checkPresented(drive('gws-client', typed), voice)).toThrow('reads a Drive');
    const mail = new Set(['search_gmail_messages_mcp_gws-client']);
    expect(() => checkPresented(drive('gws-client', shown), mail)).toThrow('Drive tools');
    const picked = { component: 'vera.ObjectPreview', title: 'Row', value: { '@path': '/f/name' } };
    expect(() => checkPresented(drive('gws-client', picked), voice)).toThrow('reads a Drive');
  });

  it('tells the model to put the choice in words where nothing can pause, instead of failing', async () => {
    const tool = createPresentTool(held);
    const waiting = surface([row('go'), ...button('go', 'answer')]);
    const background = { configurable: { run_id: 'run-1:subagent-task:t1' } };
    await expect(tool.invoke(waiting, background)).resolves.toContain('cannot stop to ask');
  });

  it('tells a subagent where a surface that only shows went', async () => {
    const child = { configurable: { executionContext: { depth: 1 } } };
    await expect(
      createPresentTool(held).invoke(surface([text('root', 'Done')]), child),
    ).resolves.toContain('not in the person');
  });

  it('goes back to the model once, then is shown as its text', async () => {
    const tool = createPresentTool(held);
    const bad = surface([{ id: 'root', component: 'Video' }]);
    await expect(tool.invoke(bad)).rejects.toThrow(/unknown component/);
    await expect(tool.invoke(bad)).resolves.toContain('"shown":"text"');
  });
});

describe('the pause a waiting surface is', () => {
  const input = surface(
    [
      row('pick', 'go', 'other'),
      {
        id: 'pick',
        component: 'ChoicePicker',
        options: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
        ],
        value: [],
      },
      ...button('go', 'answer', { choice: { '@path': '/none' } }),
      ...button('other', 'dismiss'),
    ],
    { questions: [{ label: 'When', options: ['Today', 'Later'] }] },
  );

  it('carries the surface and its buttons, and asks for what is filled in', () => {
    const { questions } = presentAsQuestions(checkPresented(input, held));
    expect(questions.map((question) => question.id)).toEqual(['card', 'form']);
    expect(questions[0]).toMatchObject({
      header: 'Pick one',
      kind: PRESENT_TOOL_NAME,
      options: [
        { label: 'go', value: 'go' },
        { label: 'other', value: 'other' },
      ],
    });
    expect(readSurface(questions[0].surface).ok).toBe(true);
    expect(isAskToolName(PRESENT_TOOL_NAME)).toBe(true);
  });

  it('gives the model what was pressed and filled in, and drops what the surface never offered', () => {
    const outcome = JSON.parse(
      presentOutcome(checkPresented(input, held), {
        card: 'go',
        form: JSON.stringify({ pick: ['b'], _q1: ['Later'], injected: 'x', go: 'y' }),
      }),
    );
    expect(outcome).toMatchObject({
      pressed: { id: 'go', label: 'go', action: 'answer' },
      values: { pick: ['b'], _q1: ['Later'] },
      answers: { When: ['Later'] },
    });
    expect(Object.keys(outcome.values)).toEqual(['pick', '_q1']);
  });

  it('asks for the call of a call_tool button from the surface, not from the click', () => {
    const calls = surface([
      row('go'),
      ...button('go', 'call_tool', { tool: 'send_mail', arguments: { to: 'a@example.test' } }),
    ]);
    const outcome = JSON.parse(presentOutcome(checkPresented(calls, held), { card: 'go' }));
    expect(outcome.call).toEqual({ tool: 'send_mail', arguments: { to: 'a@example.test' } });
    expect(outcome.next).toContain('not that approval');
  });

  it('treats a press it has no button for as none', () => {
    const outcome = JSON.parse(presentOutcome(checkPresented(input, held), { card: 'pick' }));
    expect(outcome.pressed).toBeNull();
  });

  it('gives a surface with questions and no button a way to answer', () => {
    const asked = surface([text('root', 'Ready?')], { questions: [{ label: 'Why' }] });
    const checked = checkPresented(asked, held);
    expect(checked.wait).toBe(true);
    expect(presentAsQuestions(checked).questions[0].options).toEqual([
      { label: 'Send', value: '_send' },
    ]);
  });

  it('does not wait for a surface that only shows', () => {
    expect(checkPresented(surface([text('root', 'Done')]), held).wait).toBe(false);
  });
});

describe('a surface never sends', () => {
  const draft = {
    id: 'draft',
    component: 'vera.MessageDraft',
    channel: 'email',
    to: 'sam@example.com',
    body: 'Friday works',
    editable: true,
  };
  const surface = (action?: Record<string, unknown>, extra: Record<string, unknown> = draft) => ({
    components: [
      { id: 'root', component: 'Column', children: action ? ['draft', 'go'] : ['draft'] },
      { ...extra, id: 'draft' },
      ...(action
        ? [
            { id: 'go', component: 'Button', child: 'label', action: { event: action } },
            { id: 'label', component: 'Text', text: 'Invia' },
          ]
        : []),
    ],
  });

  it.each([
    ['an answering button beside a draft', surface({ name: 'answer' })],
    [
      'a button that calls a sending tool, with no draft',
      surface(
        {
          name: 'call_tool',
          context: { tool: 'send_message_mcp_telegram', arguments: {} },
        },
        { component: 'Text', text: 'Friday works' },
      ),
    ],
    [
      'a field beside a draft',
      {
        components: [
          { id: 'root', component: 'Column', children: ['draft', 'note'] },
          { ...draft },
          { id: 'note', component: 'TextField', label: 'Note', value: '' },
        ],
      },
    ],
    ['a question under a draft', { ...surface(), questions: [{ label: 'Tone?' }] }],
  ])('refuses %s', (_name, input) => {
    const held = new Set(['send_message_mcp_telegram']);
    expect(() => checkPresented(input, held, (name) => held.has(name))).toThrow(PresentError);
  });

  it('shows a draft read-only, without waiting and without adding a button', () => {
    const checked = checkPresented({ ...surface(), wait: true }, new Set());

    expect(checked.wait).toBe(false);
    expect(checked.surface.components.has('_send')).toBe(false);
    expect(checked.surface.components.get('draft')).toMatchObject({ editable: false });
  });
});
