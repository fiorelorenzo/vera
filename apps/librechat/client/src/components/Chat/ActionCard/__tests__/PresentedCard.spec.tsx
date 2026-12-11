import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PRESENT_CARD_QUESTION_ID } from 'librechat-data-provider';
import PresentedCardView from '../PresentedCard';
import PresentedToolCall from '../PresentedToolCall';
import { chosenButtonId, presentedFromArgs, presentedFromQuestions } from '../presented';

const mockSubmitAskAnswer = jest.fn();
const mockAsk = jest.fn();
const mockNavigate = jest.fn();
let mockAskStatus = 'idle';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string) => en[key] ?? key,
  };
});
jest.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
jest.mock('~/Providers', () => ({ useOptionalMessagesOperations: () => ({ ask: mockAsk }) }));
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => ({
  useResumeSubmit: () => ({ submitAskAnswer: mockSubmitAskAnswer }),
  useAskSubmitStatus: () => ({ getAskStatus: () => mockAskStatus }),
}));

const QUESTIONS = [
  {
    id: PRESENT_CARD_QUESTION_ID,
    header: 'Send the report?',
    question: 'It goes to **one** person.',
    kind: 'present_card',
    options: [
      {
        label: 'Send it',
        value: 'b1',
        effect: 'call_tool',
        target: 'send_mail',
        args: { to: 'a@example.test' },
      },
      { label: 'Open approvals', value: 'b2', effect: 'open', target: '/approvals' },
      { label: 'Not now', value: 'b3', effect: 'dismiss' },
    ],
  },
  { id: 'f1', question: 'A note for them' },
];

const pending = () => {
  const card = presentedFromQuestions(QUESTIONS);
  if (card == null) throw new Error('card did not parse');
  return card;
};

beforeEach(() => {
  mockAskStatus = 'idle';
  jest.clearAllMocks();
});
afterEach(cleanup);

describe('a card that waits', () => {
  test('a press answers the pause with the button id and every field, an empty one as a dash', () => {
    render(<PresentedCardView card={pending()} actionId="act-1" toolCallId="tc-1" />);
    expect(screen.getByRole('heading', { name: 'Send the report?' })).toBeInTheDocument();
    expect(screen.getByTestId('action-card-effect-call_tool')).toHaveTextContent(
      'Asks the assistant to run this tool · send_mail',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
    expect(mockSubmitAskAnswer).toHaveBeenCalledWith('act-1', { card: 'b1', f1: '-' });
  });

  test('what the person typed travels with the press', () => {
    render(<PresentedCardView card={pending()} actionId="act-1" toolCallId="tc-1" />);
    fireEvent.change(screen.getByLabelText('A note for them'), { target: { value: ' thanks ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(mockSubmitAskAnswer).toHaveBeenCalledWith('act-1', { card: 'b3', f1: 'thanks' });
  });

  test('an open button goes to its page and leaves the pause unanswered', () => {
    render(<PresentedCardView card={pending()} actionId="act-1" toolCallId="tc-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open approvals' }));
    expect(mockNavigate).toHaveBeenCalledWith('/approvals');
    expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
  });

  test('the call the button would make is readable before it is pressed', () => {
    render(<PresentedCardView card={pending()} actionId="act-1" toolCallId="tc-1" />);
    fireEvent.click(screen.getByTestId('action-card-details-toggle'));
    expect(screen.getByTestId('present-card-calls')).toHaveTextContent('send_mail');
    expect(screen.getByTestId('present-card-calls')).toHaveTextContent('a@example.test');
  });

  test('draws no approve or decline button whatever the card holds', () => {
    render(<PresentedCardView card={pending()} actionId="act-1" toolCallId="tc-1" />);
    expect(screen.queryByTestId('action-card-button-approve')).not.toBeInTheDocument();
    expect(screen.queryByTestId('action-card-button-decline')).not.toBeInTheDocument();
  });
});

describe('a reload of an answered card', () => {
  const stored = JSON.stringify({ questions: QUESTIONS });
  test('folds to the title and the button that was chosen, from the stamped answer', () => {
    render(
      <PresentedToolCall
        args={stored}
        output={JSON.stringify({ answers: { card: 'b1', f1: '-' } })}
        toolCallId="tc-1"
        isSubmitting={false}
        failed={false}
      />,
    );
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Send the report?');
    expect(screen.getByTestId('action-card-outcome')).toHaveTextContent('Send it');
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Answered');
  });

  test("reads the tool's own result the same way", () => {
    expect(chosenButtonId(JSON.stringify({ chosen: { id: 'b3' } }))).toBe('b3');
    expect(chosenButtonId(JSON.stringify({ answers: { card: 'b2' } }))).toBe('b2');
    expect(chosenButtonId('not json')).toBeUndefined();
  });

  test("a card nobody answered before the turn ended reads expired, and a live one is the pause's to draw", () => {
    const { rerender } = render(
      <PresentedToolCall args={stored} output="" isSubmitting={false} failed={false} />,
    );
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Expired');
    rerender(<PresentedToolCall args={stored} output="" isSubmitting failed={false} />);
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
  });
});

describe('a card that does not wait', () => {
  const input = JSON.stringify({
    title: 'Next steps',
    wait: false,
    buttons: [
      { effect: 'reply', label: 'Summarise' },
      {
        effect: 'call_tool',
        label: 'Send it',
        tool: 'send_mail',
        arguments: { to: 'a@example.test' },
      },
      { effect: 'dismiss', label: 'Close' },
    ],
  });

  test('is drawn only once the tool said it showed it', () => {
    const { rerender } = render(
      <PresentedToolCall args={input} output="" isSubmitting failed={false} />,
    );
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    rerender(
      <PresentedToolCall
        args={input}
        output={JSON.stringify({ shown: true })}
        isSubmitting={false}
        failed={false}
      />,
    );
    expect(screen.getByTestId('action-card')).toBeInTheDocument();
  });

  test('a reply sends its label as a message and a call_tool sends a request the model answers with an ordinary call', () => {
    const card = presentedFromArgs(input);
    if (card == null) throw new Error('card did not parse');
    render(<PresentedCardView card={card} toolCallId="tc-9" />);
    fireEvent.click(screen.getByRole('button', { name: 'Summarise' }));
    expect(mockAsk).toHaveBeenCalledWith({ text: 'Summarise' });
    expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
    cleanup();
    render(<PresentedCardView card={card} toolCallId="tc-9b" />);
    fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
    expect(String(mockAsk.mock.calls[1][0].text)).toContain('Call the tool `send_mail`');
    expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
  });

  test('a dismiss takes the card away without a message', () => {
    const card = presentedFromArgs(input);
    if (card == null) throw new Error('card did not parse');
    render(<PresentedCardView card={card} toolCallId="tc-9" />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByTestId('action-card')).not.toBeInTheDocument();
    expect(mockAsk).not.toHaveBeenCalled();
  });
});

describe('a card the model wrote with a link it must not open', () => {
  test.each([
    'javascript:alert(1)',
    'data:text/html,1',
    'http://example.test/',
    '//example.test/',
    'https://u:p@example.test/',
    '/settings',
  ])('draws no button for %j', (open) => {
    const input = JSON.stringify({
      title: 'Look',
      wait: false,
      buttons: [{ effect: 'open', label: 'Go', open }],
    });
    expect(presentedFromArgs(input)).toBeNull();
  });

  test("an https link opens in a new tab without a referrer, the head's own path navigates", () => {
    const opened = jest.spyOn(window, 'open').mockImplementation(() => null);
    const card = presentedFromArgs(
      JSON.stringify({
        title: 'Look',
        wait: false,
        buttons: [
          { effect: 'open', label: 'Docs', open: 'https://example.test/docs' },
          { effect: 'open', label: 'Approvals', open: '/approvals' },
        ],
      }),
    );
    if (card == null) throw new Error('card did not parse');
    render(<PresentedCardView card={card} toolCallId="tc-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Docs' }));
    expect(opened).toHaveBeenCalledWith(
      'https://example.test/docs',
      '_blank',
      'noopener,noreferrer',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Approvals' }));
    expect(mockNavigate).toHaveBeenCalledWith('/approvals');
    opened.mockRestore();
  });

  test('a card whose buttons carry an approval effect has no buttons to draw', () => {
    expect(
      presentedFromArgs(
        JSON.stringify({
          title: 'Approve',
          wait: false,
          buttons: [{ effect: 'approve', label: 'Approve the send' }],
        }),
      ),
    ).toBeNull();
    expect(
      presentedFromQuestions([
        {
          id: 'card',
          kind: 'present_card',
          question: 'x',
          options: [{ label: 'Approve', value: 'b1', effect: 'approve' }],
        },
      ]),
    ).toBeNull();
  });
});
