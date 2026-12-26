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
import MessageSends from '../MessageSends';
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
});
