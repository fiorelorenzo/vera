import React from 'react';
import { render, screen } from '@testing-library/react';
import type { TMessage } from 'librechat-data-provider';
import { MessageRow } from '@librechat/chat/components';
import { answerModelRef } from '../answerModel';
import '~/Providers/MessagesHostContext';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/components/Chat/Input/ModelChoice/useModelChoice', () => ({
  useModelGroups: () => ({
    choices: [{ ref: 'claude/claude-opus', label: 'Claude Opus' }],
    groups: [],
    rawGroups: undefined,
  }),
}));

const row = (modelRef?: string | null) =>
  render(
    <MessageRow
      label="Vera"
      icon={<span />}
      footer={null}
      isCreatedByUser={false}
      timestamp={null}
      message={
        {
          isCreatedByUser: false,
          metadata: modelRef ? { model: modelRef } : undefined,
        } as unknown as TMessage
      }
    >
      {/* eslint-disable-next-line i18next/no-literal-string */}
      <p>Answer</p>
    </MessageRow>,
  );

describe('the model an answer says wrote it', () => {
  it('names the model beside the voice, only on the answer that ran on it', () => {
    row('claude/claude-opus');
    expect(screen.getByTestId('answer-model')).toHaveTextContent('Claude Opus');
  });

  it('says nothing on an answer on its voice own model', () => {
    row(null);
    expect(screen.queryByTestId('answer-model')).toBeNull();
  });

  it('reads a model the person no longer lists by a name derived from its id', () => {
    row('claude/claude-haiku-5');
    expect(screen.getByTestId('answer-model').textContent).toMatch(/haiku/i);
  });

  it('reads the ref off an answer, never off the person own message', () => {
    const answer = {
      isCreatedByUser: false,
      metadata: { model: 'claude/claude-opus' },
    } as unknown as TMessage;
    expect(answerModelRef(answer)).toBe('claude/claude-opus');
    expect(answerModelRef({ ...answer, isCreatedByUser: true } as TMessage)).toBeNull();
    expect(answerModelRef({ isCreatedByUser: false } as unknown as TMessage)).toBeNull();
    expect(answerModelRef({ metadata: { model: '' } } as unknown as TMessage)).toBeNull();
  });
});
