import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { presentSurface } from 'librechat-data-provider';
import PresentedSurfaceCard, { PresentedToolCall, RetiredCard } from '../PresentedSurface';
import { presentedFromArgs, presentedFromQuestions } from '../presented';

const mockSubmitAskAnswer = jest.fn();
const mockAsk = jest.fn();
let mockAskStatus = 'idle';

jest.mock('~/hooks', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const en = require('~/locales/en/translation.json') as Record<string, string>;
  return { useLocalize: () => (key: string) => en[key] ?? key };
});
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => jest.fn(),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/Providers', () => ({ useOptionalMessagesOperations: () => ({ ask: mockAsk }) }));
jest.mock('~/components/Chat/Messages/Content/ApprovalContext', () => ({
  useResumeSubmit: () => ({ submitAskAnswer: mockSubmitAskAnswer }),
  useAskSubmitStatus: () => ({ getAskStatus: () => mockAskStatus }),
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/ToolResultCard', () => ({
  CardErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ToolResultCardView: () => null,
}));
jest.mock('~/components/Chat/Messages/Content/ToolResultCards/BrowserSessions', () => ({
  BrowserSessionOfProfile: () => null,
}));

const ARGS = {
  title: 'Which listing?',
  components: [
    { id: 'root', component: 'Column', children: ['pick', 'go', 'no'] },
    {
      id: 'pick',
      component: 'ChoicePicker',
      label: 'Listing',
      options: [
        { label: 'First', value: 'a' },
        { label: 'Second', value: 'b' },
      ],
      value: [],
    },
    { id: 'go', component: 'Button', child: 'goText', action: { event: { name: 'answer' } } },
    { id: 'goText', component: 'Text', text: 'Prepare the draft' },
    { id: 'no', component: 'Button', child: 'noText', action: { event: { name: 'dismiss' } } },
    { id: 'noText', component: 'Text', text: 'Not now' },
  ],
};

const live = () => {
  const presented = presentedFromQuestions([
    { id: 'card', kind: 'present', surface: presentSurface(ARGS)?.document },
    { id: 'form', question: 'form' },
  ]);
  if (presented == null) {
    throw new Error('the pause did not read back');
  }
  return presented;
};

beforeEach(() => {
  mockAskStatus = 'idle';
  jest.clearAllMocks();
});
afterEach(cleanup);

describe('a surface that waits', () => {
  it('answers the pause with the pressed button and what was chosen', () => {
    render(<PresentedSurfaceCard presented={live()} actionId="act-1" toolCallId="tc-1" />);
    fireEvent.click(screen.getByRole('radio', { name: 'Second' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the draft' }));
    expect(mockSubmitAskAnswer).toHaveBeenCalledWith('act-1', {
      card: 'go',
      form: JSON.stringify({ pick: ['b'] }),
    });
  });

  it('folds to the button that was pressed once the message records it', () => {
    render(
      <PresentedToolCall
        args={ARGS}
        output={JSON.stringify({ answers: { card: 'go', form: '{}' } })}
        isSubmitting={false}
        failed={false}
      />,
    );
    const line = screen.getByTestId('action-card-folded');
    expect(line).toHaveTextContent('Prepare the draft');
    /** The line is the only thing to press, and it opens to what the card held, who pressed and nothing to decide. */
    expect(screen.getAllByRole('button')).toEqual([line]);
    fireEvent.click(line);
    const record = screen.getByTestId('presented-surface-record');
    expect(record).toBeInTheDocument();
    expect(within(record).getByRole('button', { name: 'Prepare the draft' })).toBeDisabled();
  });

  it('draws nothing from the stored call while the run still waits on it', () => {
    const { container } = render(
      <PresentedToolCall args={ARGS} output="" isSubmitting failed={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('reads expired when the turn ended with no answer', () => {
    render(<PresentedToolCall args={ARGS} output="" isSubmitting={false} failed={false} />);
    expect(screen.getByTestId('action-card-folded')).toHaveTextContent('Expired');
  });
});

describe('a surface that does not wait', () => {
  const shown = JSON.stringify({ shown: true });

  it('is drawn only once the tool confirmed it, and a press sends the words and the choice', () => {
    const args = { ...ARGS, wait: false };
    const { container, rerender } = render(
      <PresentedToolCall args={args} output="" isSubmitting failed={false} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<PresentedToolCall args={args} output={shown} isSubmitting failed={false} />);
    fireEvent.click(screen.getByRole('radio', { name: 'First' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the draft' }));
    expect(mockAsk).toHaveBeenCalledWith({
      text: 'Prepare the draft\n\n```json\n{"pick":["a"]}\n```',
    });
    expect(mockSubmitAskAnswer).not.toHaveBeenCalled();
  });

  it('refused twice, shows its words and no button', () => {
    render(
      <PresentedToolCall
        args={{ ...ARGS, wait: false }}
        output={JSON.stringify({ shown: 'text' })}
        isSubmitting={false}
        failed={false}
      />,
    );
    expect(screen.getByTestId('surface-fallback')).toHaveTextContent('Prepare the draft');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('a chat saved with the card tool this replaced', () => {
  it.each([
    ['the model’s arguments', { title: 'Send it?', body: 'It goes to one person.' }],
    [
      'the paused batch',
      { questions: [{ id: 'card', header: 'Send it?', question: 'It goes to one person.' }] },
    ],
  ])('still shows its words, from %s', (_, args) => {
    render(<RetiredCard args={JSON.stringify(args)} />);
    expect(screen.getByRole('heading', { name: 'Send it?' })).toBeInTheDocument();
    expect(screen.getByTestId('surface-fallback')).toHaveTextContent('It goes to one person.');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is not read as a surface of the new tool', () => {
    expect(presentedFromArgs({ title: 'Send it?', buttons: [] })).toBeNull();
  });
});
