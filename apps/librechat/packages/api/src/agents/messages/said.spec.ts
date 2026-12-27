import type { ApprovalMessage } from 'librechat-data-provider';
import { messagesLine, messagesSaid } from './said';

const chat: ApprovalMessage = {
  channel: 'whatsapp',
  label: 'WhatsApp',
  fields: { to: ['chatId'], text: 'text' },
  editable: ['text'],
  names: { a: 'Ada Rossi', b: 'Grace Bianchi' },
  self: ['me'],
};
const send = (chatId: string, message: ApprovalMessage = chat) => ({
  message,
  arguments: JSON.stringify({ chatId, text: 'secret words' }),
});
const line = (...requests: ReturnType<typeof send>[]) =>
  messagesLine(messagesSaid(requests)!, 'it');

describe('what a list says of messages', () => {
  test('names the one person or chat they all go to', () => {
    expect(line(send('a'))).toBe('Messaggio a Ada Rossi su WhatsApp');
    expect(line(send('a'), send('a'))).toBe('2 messaggi a Ada Rossi su WhatsApp');
    expect(line(send('me'))).toBe('Messaggio a te su WhatsApp');
  });

  test('counts them when they go to different people', () => {
    expect(line(send('a'), send('b'), send('a'))).toBe('3 messaggi su WhatsApp');
  });

  test('keeps no id, address or word of the message', () => {
    expect(messagesSaid([send('393330000001@c.us')])).toEqual({ channel: 'WhatsApp', count: 1 });
    const mail = { ...chat, label: 'Gmail', fields: { to: ['chatId'], subject: 's' } };
    expect(messagesSaid([send('Ada Rossi <ada@example.com>', mail)])).toEqual({
      channel: 'Gmail',
      count: 1,
      to: 'Ada Rossi',
    });
    expect(messagesSaid([send('ada@example.com', mail)])).toEqual({ channel: 'Gmail', count: 1 });
  });

  test('is silent of a call that is no message', () => {
    expect(messagesSaid([{ arguments: '{}' }])).toBeUndefined();
  });
});
