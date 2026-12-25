import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { AnswerFace } from '../LiveFace';

let mockChat = 'new';
let mockSubmitting = true;

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => mockChat,
}));
jest.mock('jotai', () => ({ ...jest.requireActual('jotai'), useAtomValue: () => mockSubmitting }));
jest.mock('~/store', () => ({ conversationIdByIndex: () => null }));
jest.mock('~/hooks/Activity', () => ({
  useActivity: () => ({ activity: { kind: 'idle' } }),
}));
jest.mock('../useFaceExpression', () => ({
  useFaceExpression: () => (mockSubmitting ? 'thinking' : 'idle'),
}));
jest.mock('../useFace', () => ({ useVoiceLook: () => null }));
jest.mock('../rig', () => ({
  mountFace: () => ({ update: jest.fn(), poke: jest.fn(), dispose: jest.fn() }),
}));

const voice = { look: { character: 'bob' as const }, faceStyle: 'flat' as const, label: 'Vera' };
const answer = (branch: string) => <AnswerFace voice={voice} branch={branch} />;

describe('the answer face when its row is reused', () => {
  it('keeps running when a new chat gets its id, and is still in another chat or branch', () => {
    const view = render(answer('root:0'));
    const first = screen.getByTestId('face');
    mockChat = 'chat-1';
    view.rerender(answer('root:0'));
    expect(screen.getByTestId('face')).toBe(first);
    expect(first).toHaveAttribute('data-still', 'false');

    mockChat = 'chat-2';
    mockSubmitting = false;
    view.rerender(answer('other:0'));
    expect(screen.getByTestId('face')).toHaveAttribute('data-still', 'true');

    mockSubmitting = true;
    view.rerender(answer('other:0'));
    mockSubmitting = false;
    view.rerender(answer('other:1'));
    expect(screen.getByTestId('face')).toHaveAttribute('data-still', 'true');
  });

  it.each([
    ['the first message of a chat', 'new', 'chat-9'],
    ['a later message', 'chat-9', 'chat-9'],
  ])('is not rebuilt when the server renames the message it answers: %s', (_, before, after) => {
    mockChat = before;
    mockSubmitting = true;
    const view = render(answer('client-id:0'));
    const first = screen.getByTestId('face');
    mockChat = after;
    view.rerender(answer('server-id:0'));
    expect(screen.getByTestId('face')).toBe(first);
  });
});
