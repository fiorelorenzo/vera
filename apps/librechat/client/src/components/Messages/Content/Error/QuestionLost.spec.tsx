import { fireEvent, render, screen } from '@testing-library/react';
import { ChatContext } from '~/Providers/ChatContext';
import QuestionLost from './QuestionLost';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/Providers/MessagesViewContext', () => ({ useIsMessagesViewReadOnly: () => false }));

it('says the question was lost and asks for the step again', () => {
  const ask = jest.fn();
  render(
    <ChatContext.Provider value={{ ask, isSubmitting: false } as never}>
      <QuestionLost />
    </ChatContext.Provider>,
  );

  expect(screen.getByText('com_error_approval_question_lost')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_run_step_again' }));

  expect(ask).toHaveBeenCalledWith({ text: 'com_ui_run_step_again_request' });
});
