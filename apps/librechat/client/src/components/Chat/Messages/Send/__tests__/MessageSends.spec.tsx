/**
 * The message card against a channel nobody has heard of: it is drawn from the call's description alone, and what is pressed
 * or typed reaches the resume route as the decisions the engine reads.
 */
import React from 'react';
import { renderHook } from '@testing-library/react';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { pendingApprovalActionFamily } from '@librechat/chat/react';
import type { Agents, ApprovalMessage } from 'librechat-data-provider';
import MessageSends, { LooseSends } from '../MessageSends';
import { useTypedSend } from '../useTypedSend';
import type { SendCall } from '../model';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, values?: Record<string | number, string | number>) =>
      en[key]?.replace(/\{\{(\w+)\}\}/g, (_match: string, name: string) =>
        String(values?.[name] ?? values?.[Number(name)] ?? ''),
      ) ?? key,
  };
});
jest.mock('~/hooks/MCP/useMCPConnectors', () => ({
  useMCPConnectors: () => new Map(),
  resolveConnector: (_connectors: unknown, server: string) => ({
    name: server,
    title: server,
    logo: null,
  }),
}));
jest.mock('~/components/Logo/logo', () => ({ useLogo: () => null }));
jest.mock('~/components/Chat/Reveal', () => ({
  Reveal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('~/Providers/ChatContext', () => ({
  ChatContext: jest.requireActual('react').createContext(null),
}));
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => ({
  useChatApprovalHost: () => ({ readFields: () => ({ conversationId: 'new' }) }),
}));
const mockMutate = jest.fn();
jest.mock('~/data-provider', () => ({
  useSubmitToolApprovalMutation: () => ({ mutate: mockMutate }),
}));

const PIGEON: ApprovalMessage = {
  channel: 'pigeon',
  label: 'Pigeon post',
  fields: { to: ['loft'], text: 'note' },
  editable: ['note'],
  names: { 'loft-7': 'Ada' },
};

const call = (id: string, note: string, extra: Partial<SendCall> = {}): SendCall => ({
  id,
  name: 'release_mcp_pigeon',
  args: { loft: 'loft-7', note, ring: 'blue' },
  message: PIGEON,
  ...extra,
});

const pause = (
  calls: SendCall[],
  actionId = 'action-1',
  message: ApprovalMessage = PIGEON,
): Agents.PendingAction => ({
  actionId,
  streamId: 'stream-1',
  conversationId: 'new',
  createdAt: 1000,
  payload: {
    type: 'tool_approval',
    action_requests: calls.map((each) => ({
      name: each.name,
      tool_call_id: each.id,
      arguments: each.args,
      message,
    })),
    review_configs: calls.map((each) => ({
      action_name: each.name,
      tool_call_id: each.id,
      allowed_decisions: ['approve', 'edit', 'reject'],
    })),
  },
});

function draw(calls: SendCall[], action: Agents.PendingAction | null, live = true) {
  const store = createStore();
  store.set(pendingApprovalActionFamily('new'), action);
  const view = render(
    <JotaiProvider store={store}>
      <MessageSends calls={calls} messageId="reply-1" live={live} />
    </JotaiProvider>,
  );
  const update = (next: SendCall[], nextLive = live) =>
    view.rerender(
      <JotaiProvider store={store}>
        <MessageSends calls={next} messageId="reply-1" live={nextLive} />
      </JotaiProvider>,
    );
  return { store, update };
}

const posted = () => mockMutate.mock.calls[0][0];
const three = [call('a', 'one'), call('b', 'two'), call('c', 'three')];

beforeEach(() => mockMutate.mockReset());
afterEach(cleanup);

describe('the message card', () => {
  test('draws who, where it really goes and each text, with no argument names', () => {
    draw(three, pause(three));
    const card = screen.getByTestId('send-card');
    expect(screen.getByTestId('send-header')).toHaveTextContent('Ada');
    expect(screen.getByTestId('send-header')).toHaveTextContent('loft-7');
    expect(screen.getByRole('img', { name: 'Pigeon post' })).toBeInTheDocument();
    expect(screen.getByLabelText('Message 2')).toHaveValue('two');
    expect(screen.getByTestId('send-all')).toHaveTextContent('Send all 3');
    expect(card).not.toHaveTextContent('loft:');
    expect(card).not.toHaveTextContent('ring');
    expect(card).not.toHaveTextContent('blue');
  });

  test('one press sends all in order, with the words the person changed', () => {
    draw(three, pause(three));
    fireEvent.change(screen.getByLabelText('Message 2'), { target: { value: 'deux' } });
    fireEvent.click(screen.getByTestId('send-all'));
    expect(posted().decisions).toEqual([
      { tool_call_id: 'a', decision: 'approve' },
      {
        tool_call_id: 'b',
        decision: 'edit',
        editedArguments: { loft: 'loft-7', note: 'deux', ring: 'blue' },
      },
      { tool_call_id: 'c', decision: 'approve' },
    ]);
    expect(posted()).not.toHaveProperty('partial');
    expect(screen.getByTestId('send-all')).toBeDisabled();
  });

  test('the arrow sends that message alone and leaves the others waiting', () => {
    draw(three, pause(three));
    fireEvent.click(screen.getByRole('button', { name: 'Send only message 2' }));
    expect(posted()).toMatchObject({
      partial: true,
      decisions: [{ tool_call_id: 'b', decision: 'approve' }],
    });
  });

  test('a message emptied leaves the card and is rejected with what is sent', () => {
    draw(three, pause(three));
    const second = screen.getByLabelText('Message 2');
    fireEvent.change(second, { target: { value: '' } });
    fireEvent.blur(second);
    expect(screen.queryByDisplayValue('two')).not.toBeInTheDocument();
    expect(screen.getByTestId('send-all')).toHaveTextContent('Send both');
    fireEvent.click(screen.getByTestId('send-all'));
    expect(posted().decisions.map((each: { decision: string }) => each.decision)).toEqual([
      'approve',
      'reject',
      'approve',
    ]);
  });

  test('never mind rejects every message', () => {
    draw(three, pause(three));
    fireEvent.click(screen.getByTestId('send-discard'));
    expect(posted().decisions.map((each: { decision: string }) => each.decision)).toEqual([
      'reject',
      'reject',
      'reject',
    ]);
  });

  test('a refused post says so and lets the person try again', () => {
    mockMutate.mockImplementation((_body, callbacks) => callbacks.onError(new Error('down')));
    draw(three, pause(three));
    fireEvent.click(screen.getByTestId('send-all'));
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing was sent');
    expect(screen.getByTestId('send-all')).toBeEnabled();
  });

  test('a failure says which did not leave and offers to retry it and those held back', () => {
    const failed: Agents.PendingAction = pause([three[1], three[2]], 'action-2');
    const [first, second] = (failed.payload as Agents.ToolApprovalInterruptPayload).action_requests;
    first.message = { ...PIGEON, failed: 'the loft is shut' };
    second.message = { ...PIGEON, stopped: true };
    const done = { ...three[0], output: 'gone', closedAt: 1_700_000_000_000 };
    draw([done, three[1], three[2]], failed);
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent: the loft is shut');
    expect(screen.getByTestId('send-card')).toHaveTextContent('the one before did not leave');
    expect(screen.getByTestId('send-all')).toHaveTextContent('Retry');
    fireEvent.click(screen.getByTestId('send-all'));
    expect(posted().decisions.map((each: { tool_call_id: string }) => each.tool_call_id)).toEqual([
      'b',
      'c',
    ]);
  });

  test('once all left it folds to one line that opens to what was sent', async () => {
    const done = three.map((each) => ({
      ...each,
      output: 'ok',
      closedAt: new Date(2026, 11, 26, 10, 54).getTime(),
    }));
    draw(done, null, false);
    const line = screen.getByTestId('action-card-folded');
    expect(line).toHaveTextContent('3 messages sent to Ada');
    expect(line).toHaveTextContent('10:54');
    expect(screen.queryByTestId('send-all')).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(line);
    });
    expect(screen.getAllByTestId('send-message')).toHaveLength(3);
    expect(screen.getByTestId('send-card')).toHaveTextContent('three');
  });

  test('a name that claims another domain than the address is said', () => {
    const mail: ApprovalMessage = {
      channel: 'mail',
      label: 'Mail',
      fields: { to: ['to'], text: 'body', subject: 'subject' },
      editable: ['body', 'subject'],
    };
    const calls = [
      call('a', '', {
        args: { to: 'bank.example <eve@evil.test>', body: 'Hello', subject: 'Bill' },
        message: mail,
      }),
    ];
    draw(calls, pause(calls, 'action-1', mail));
    expect(screen.getByTestId('send-warning')).toHaveTextContent(
      'Name and address do not match: bank.example · eve@evil.test',
    );
    expect(screen.getByDisplayValue('Bill')).toBeInTheDocument();
  });

  test('words typed while it waits go with what the card shows', () => {
    const store = createStore();
    store.set(pendingApprovalActionFamily('new'), pause(three));
    const { result } = renderHook(() => useTypedSend('new'), {
      wrapper: ({ children }) => <JotaiProvider store={store}>{children}</JotaiProvider>,
    });
    let taken = false;
    act(() => {
      taken = result.current('manda', jest.fn());
    });
    expect(taken).toBe(true);
    expect(posted()).toMatchObject({ typed: 'manda' });
    expect(posted().decisions).toHaveLength(3);
  });

  test('one that may have left is in no plain send and goes only by the button that says it may arrive twice', () => {
    const lost: ApprovalMessage = { ...PIGEON, unknown: 'the loft did not answer' };
    const action = pause([three[0], three[1]], 'action-2');
    (action.payload as Agents.ToolApprovalInterruptPayload).action_requests[0].message = lost;
    draw([three[0], three[1]], action);
    expect(screen.getByTestId('send-card')).toHaveTextContent('It may have left. Check the chat');
    expect(screen.queryByRole('button', { name: 'Send only message 1' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('send-all'));
    expect(posted()).toMatchObject({
      partial: true,
      decisions: [{ tool_call_id: 'b', decision: 'approve' }],
    });
    expect(posted().decisions).toHaveLength(1);
  });

  test('the second try says so to the head', () => {
    const lost: ApprovalMessage = { ...PIGEON, unknown: 'no answer' };
    draw([three[0]], pause([three[0]], 'action-2', lost));
    expect(screen.queryByTestId('send-all')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send again, it may arrive twice' }));
    expect(posted().decisions).toEqual([{ tool_call_id: 'a', decision: 'approve', twice: true }]);
  });

  test('a written go-ahead leaves out the one that may have left', () => {
    const store = createStore();
    const action = pause([three[0], three[1]], 'action-2');
    (action.payload as Agents.ToolApprovalInterruptPayload).action_requests[0].message = {
      ...PIGEON,
      unknown: 'no answer',
    };
    store.set(pendingApprovalActionFamily('new'), action);
    const { result } = renderHook(() => useTypedSend('new'), {
      wrapper: ({ children }) => <JotaiProvider store={store}>{children}</JotaiProvider>,
    });
    act(() => {
      result.current('manda', jest.fn());
    });
    expect(posted()).toMatchObject({
      partial: true,
      decisions: [{ tool_call_id: 'b', decision: 'approve' }],
    });
    expect(posted().decisions).toHaveLength(1);
  });

  test('shows everything else that leaves, and when a scheduled one does', () => {
    const scheduled: ApprovalMessage = {
      ...PIGEON,
      fields: {
        to: ['loft'],
        text: 'note',
        at: 'post_at',
        details: ['reply_all', 'mentions', 'silent'],
        hidden: ['retryKey'],
      },
      labels: { mentions: 'Menzioni' },
    };
    const at = new Date(2026, 11, 28, 9, 30).getTime() / 1000;
    const calls = [
      call('a', 'one', {
        args: {
          loft: 'loft-7',
          note: 'one',
          post_at: at,
          reply_all: true,
          mentions: ['ada', 'bo'],
          retryKey: 'k-123',
        },
        message: scheduled,
      }),
    ];
    draw(calls, pause(calls, 'action-1', scheduled));
    const card = screen.getByTestId('send-card');
    expect(screen.getByTestId('send-at')).toHaveTextContent('09:30');
    expect(card).toHaveTextContent('Reply all:Yes');
    /** The connector's words where it has them, the argument's own name where not. */
    expect(card).toHaveTextContent('Menzioni:ada, bo');
    expect(card).not.toHaveTextContent('Silent');
    expect(card).not.toHaveTextContent('k-123');
  });

  test('one that comes back after a failure shows what was sent, not the older draft', () => {
    mockMutate.mockImplementation((_body, callbacks) => callbacks.onSuccess());
    const { store } = draw([three[0]], pause([three[0]]));
    fireEvent.change(screen.getByLabelText('Message 1'), { target: { value: 'uno' } });
    fireEvent.click(screen.getByTestId('send-all'));
    const back = call('a', 'uno', { message: { ...PIGEON, failed: 'the loft is shut' } });
    act(() => {
      store.set(
        pendingApprovalActionFamily('new'),
        pause([back], 'action-2', { ...PIGEON, failed: 'the loft is shut' }),
      );
    });
    expect(screen.getByLabelText('Message 1')).toHaveValue('uno');
    fireEvent.click(screen.getByTestId('send-all'));
    expect(mockMutate.mock.calls[1][0].decisions).toEqual([
      { tool_call_id: 'a', decision: 'approve' },
    ]);
  });
});

describe('what a review found', () => {
  test('a question already closed never says nothing left, and typed words are ordinary again', () => {
    mockMutate.mockImplementation((_body, callbacks) =>
      callbacks.onError({ response: { status: 409 } }),
    );
    const { store } = draw(three, pause(three));
    fireEvent.click(screen.getByTestId('send-all'));
    expect(screen.getByRole('alert')).toHaveTextContent('already closed. Check the chat');
    expect(screen.getByTestId('send-card')).not.toHaveTextContent('Nothing was sent');
    expect(screen.queryByTestId('send-all')).not.toBeInTheDocument();
    expect(store.get(pendingApprovalActionFamily('new'))).toBeNull();
  });

  test('the keyboard stays with the card while sending and lands on the folded line', () => {
    const { update } = draw(three, pause(three));
    const all = screen.getByTestId('send-all');
    all.focus();
    fireEvent.click(all);
    expect(document.activeElement).not.toBe(document.body);
    update(
      three.map((each) => ({ ...each, output: 'ok' })),
      false,
    );
    expect(document.activeElement).toBe(screen.getByTestId('action-card-folded'));
  });

  test('the last bubble stays when emptied, so the card is never empty', () => {
    draw([three[0]], pause([three[0]]));
    const box = screen.getByLabelText('Message 1');
    fireEvent.change(box, { target: { value: '' } });
    fireEvent.blur(box);
    expect(screen.getByLabelText('Message 1')).toBeInTheDocument();
    expect(screen.getByTestId('send-all')).toBeDisabled();
    expect(screen.getByTestId('send-discard')).toBeEnabled();
  });

  test('a draft never stands for what another device sent', () => {
    const { store, update } = draw([three[0]], pause([three[0]]));
    fireEvent.change(screen.getByLabelText('Message 1'), { target: { value: 'never left' } });
    act(() => {
      store.set(pendingApprovalActionFamily('new'), null);
    });
    update([{ ...three[0], output: 'ok' }], false);
    fireEvent.click(screen.getByTestId('action-card-folded'));
    expect(screen.getByTestId('send-card')).not.toHaveTextContent('never left');
    expect(screen.getByTestId('send-card')).toHaveTextContent('one');
  });

  /* A stop mid-send, a delegated voice's restart and a send that had no pause all leave a part with no result. */
  test('one with no result after the run is over may have left', () => {
    draw([three[0]], null, false);
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Check');
    expect(screen.getByTestId('action-card-folded')).not.toHaveTextContent('Not sent');
  });

  test('one the head marked as never tried says so', () => {
    draw(
      [{ ...three[0], output: '[message not sent] Not sent: the question expired.' }],
      null,
      false,
    );
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Not sent');
  });

  test('a draft is not shown as sent once another device had answered', () => {
    mockMutate.mockImplementation((_body, callbacks) =>
      callbacks.onError({ response: { status: 409 } }),
    );
    const { update } = draw([three[0]], pause([three[0]]));
    fireEvent.change(screen.getByLabelText('Message 1'), { target: { value: 'never left' } });
    fireEvent.click(screen.getByTestId('send-all'));
    update([{ ...three[0], output: 'ok' }], false);
    fireEvent.click(screen.getByTestId('action-card-folded'));
    expect(screen.getByTestId('send-card')).not.toHaveTextContent('never left');
    expect(screen.getByTestId('send-card')).toHaveTextContent('one');
  });

  test('a text the policy does not let change is not written in', () => {
    const action = pause([three[0]]);
    (action.payload as Agents.ToolApprovalInterruptPayload).review_configs[0].allowed_decisions = [
      'approve',
      'reject',
    ];
    draw([three[0]], action);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  test('a phone number is spaced and an attachment keeps its own caption', () => {
    const album: ApprovalMessage = {
      ...PIGEON,
      fields: { to: ['loft'], attachments: ['images'] },
      names: {},
    };
    const images = [{ url: 'https://x.test/a.png', caption: 'Il mare' }];
    const calls = [call('a', '', { args: { loft: '393330000000@c.us', images }, message: album })];
    draw(calls, pause(calls, 'action-1', album));
    expect(screen.getByTestId('send-header')).toHaveTextContent('+39 333 000 0000');
    expect(screen.getByTestId('send-card')).toHaveTextContent('Caption: Il mare');
  });
});

describe("a delegated voice's messages", () => {
  const nested = (content: unknown[]) => {
    const store = createStore();
    store.set(pendingApprovalActionFamily('new'), pause(three));
    render(
      <JotaiProvider store={store}>
        <LooseSends content={content as never} messageId="reply-1" isLatest live />
      </JotaiProvider>,
    );
  };

  test('are drawn from the pause while no part of the reply holds them', () => {
    nested([]);
    expect(screen.getAllByTestId('send-card')).toHaveLength(1);
    expect(screen.getByTestId('send-all')).toHaveTextContent('Send all 3');
    fireEvent.click(screen.getByTestId('send-all'));
    expect(posted().decisions).toHaveLength(3);
  });

  test("are not drawn a second time once the subagent's part holds them", () => {
    nested([
      {
        type: 'tool_call',
        tool_call: {
          id: 'run',
          name: 'subagent',
          subagent_content: three.map((each) => ({
            type: 'tool_call',
            tool_call: { id: each.id, name: each.name, args: each.args, message: PIGEON },
          })),
        },
      },
    ]);
    expect(screen.queryByTestId('send-card')).not.toBeInTheDocument();
  });
});

describe('who a card names', () => {
  const to = (loft: string, extra: Partial<ApprovalMessage>) => {
    const message = { ...PIGEON, names: undefined, ...extra };
    const calls = [call('a', 'one', { args: { loft, note: 'one' }, message })];
    draw(calls, pause(calls, 'action-1', message));
    return screen.getByTestId('send-header');
  };

  test("says the person's own number as You", () => {
    expect(to('393330000001@c.us', { self: ['393330000001@c.us'] })).toHaveTextContent(
      'You+39 333 000 0001',
    );
  });

  test('says the sender by name and spaced number', () => {
    expect(to('loft-7', { account: 'Grace · +393330000001' })).toHaveTextContent(
      'From Grace · +39 333 000 0001',
    );
  });

  test('says a number nobody named is not a contact, and no sender', () => {
    const header = to('393330000003@c.us', { strangers: ['393330000003@c.us'] });
    expect(header).toHaveTextContent('+39 333 000 0003Not in your contacts');
    expect(header).not.toHaveTextContent('From');
  });

  test.each([
    ['100000000000001@lid', { kind: 'hidden' as const }, 'Number hidden by Pigeon post'],
    ['100000000000001-1@g.us', { kind: 'group' as const, members: 12 }, 'Group, 12 people'],
    ['C0000000001', { kind: 'group' as const }, 'Group'],
    ['U0000000001', { kind: 'person' as const }, 'Pigeon post contact'],
  ])('says words for %s, and cautions with the id when nothing names it', (id, kind, words) => {
    expect(to(id, { ids: { [id]: kind } })).toHaveTextContent(words);
    expect(screen.getByTestId('send-warning')).toHaveTextContent(
      kind.kind === 'group'
        ? `I cannot say which channel this is${id}`
        : `I cannot say who this is${id}`,
    );
  });

  test('shows no id once a name says where it goes', () => {
    const id = 'C0000000001';
    const header = to(id, { names: { [id]: '#general' }, ids: { [id]: { kind: 'group' } } });
    expect(header).toHaveTextContent('#general');
    expect(header).not.toHaveTextContent(id);
    expect(screen.queryByTestId('send-warning')).not.toBeInTheDocument();
  });

  test('shows the number the head read behind an id', () => {
    const id = '100000000000001@lid';
    const header = to(id, {
      names: { [id]: 'Ada' },
      addresses: { [id]: '+393330000002' },
      ids: { [id]: { kind: 'hidden' } },
    });
    expect(header).toHaveTextContent('Ada+39 333 000 0002');
  });

  test('says what a stranger calls themselves under the number', () => {
    const chat = '393330000003@c.us';
    expect(to(chat, { strangers: [chat], aliases: { [chat]: 'Mamma' } })).toHaveTextContent(
      '+39 333 000 0003Not in your contactsCalls themselves Mamma',
    );
  });
});
