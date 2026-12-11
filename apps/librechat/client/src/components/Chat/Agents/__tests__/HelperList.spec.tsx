import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import HelperList from '../HelperList';
import { PlanGate, AskGate } from '../GateForms';
import type { HelperView } from '../transcriptModel';

const mockStop = jest.fn();
const mockMessage = jest.fn();
const mockForm = jest.fn();
const mockAnswer = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => {
    const table = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
    return (key: string, options?: Record<string, string>) =>
      (table[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => options?.[name] ?? '');
  },
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
jest.mock('~/hooks/useTenantRuns', () => ({
  ...jest.requireActual('~/hooks/useTenantRuns'),
  useTenantRunActions: () => ({
    subagentStop: (...a: unknown[]) => mockStop(...a),
    subagentMessage: (...a: unknown[]) => mockMessage(...a),
    gateForm: (...a: unknown[]) => mockForm(...a),
    answerForm: (...a: unknown[]) => mockAnswer(...a),
  }),
}));
jest.mock('~/components/Loading', () => ({ InlineMark: () => null }));
jest.mock('~/components/Chat/Messages/Content/MarkdownLite', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));

const helper = (over: Partial<HelperView>): HelperView => ({
  id: 'a',
  index: 0,
  agent: 'explore',
  status: 'running',
  description: 'Map the routes',
  task: null,
  doing: 'grep: router',
  toolCount: 3,
  costUsd: 0.01,
  durationMs: 4000,
  result: null,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockStop.mockResolvedValue(undefined);
  mockMessage.mockResolvedValue(undefined);
  mockAnswer.mockResolvedValue(undefined);
});

describe('the helpers of an assignment', () => {
  const three = [
    helper({ id: 'a' }),
    helper({ id: 'b', index: 1, description: 'Rewrite the parser', agent: 'task' }),
    helper({
      id: 'c',
      index: 2,
      status: 'completed',
      doing: null,
      description: 'Review the diff',
      result: 'No findings.',
    }),
  ];

  it('shows every helper with what it does, its cost and its state, and a count', () => {
    render(<HelperList runId="task-1" helpers={three} live />);
    expect(screen.getAllByTestId('helper-row')).toHaveLength(3);
    expect(screen.getByTestId('helpers-summary').textContent).toBe('2 working of 3');
    expect(screen.getAllByTestId('helper-doing')[0].textContent).toBe('grep: router');
    expect(screen.getAllByTestId('helper-meta')[0].textContent).toContain('$0.01');
  });

  it('stops one helper and leaves the others as they are; an ended one has no controls', async () => {
    render(<HelperList runId="task-1" helpers={three} live />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop Rewrite the parser' }));
    await waitFor(() => expect(mockStop).toHaveBeenCalledWith('task-1', 'b'));
    expect(mockStop).toHaveBeenCalledTimes(1);
    const rows = screen.getAllByTestId('helper-row');
    expect(rows[2].querySelector('[data-testid="helper-actions"]')).toBeNull();
    expect(rows[0].querySelector('[data-testid="helper-actions"]')).not.toBeNull();
  });

  it('writes to one helper', async () => {
    render(<HelperList runId="task-1" helpers={[helper({})]} live />);
    fireEvent.click(screen.getByRole('button', { name: 'Write' }));
    fireEvent.change(screen.getByLabelText('Your message to this helper'), {
      target: { value: 'keep the signature' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send the message' }));
    await waitFor(() =>
      expect(mockMessage).toHaveBeenCalledWith('task-1', 'a', 'keep the signature'),
    );
  });

  it('offers no controls once the assignment is over, and shows the result when asked', () => {
    render(<HelperList runId="task-1" helpers={three} live={false} />);
    expect(screen.queryByTestId('helper-actions')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Result' }));
    expect(screen.getByTestId('helper-result').textContent).toBe('No findings.');
  });

  it('says why a stop did not go through', async () => {
    mockStop.mockRejectedValue(Object.assign(new Error('x'), { code: 'refused' }));
    const { TenantRunActionError } = jest.requireActual('~/hooks/useTenantRuns');
    mockStop.mockRejectedValue(new TenantRunActionError('refused', 409, 'x'));
    render(<HelperList runId="task-1" helpers={[helper({})]} live />);
    fireEvent.click(screen.getByRole('button', { name: /^Stop/ }));
    expect((await screen.findByTestId('helper-error')).textContent).toBe(
      'It is not working any more.',
    );
  });

  it('draws nothing for an assignment with no helpers', () => {
    const { container } = render(<HelperList runId="task-1" helpers={[]} live />);
    expect(container.firstChild).toBeNull();
  });
});

describe("the agent's plan and question in the panel", () => {
  it('approves a plan it has read', async () => {
    mockForm.mockResolvedValue({
      kind: 'plan',
      question: 'q',
      form: { title: 'split', plan: '# Plan' },
    });
    render(<PlanGate run={{ identifier: 'task-1' }} gateId="gate_1" />);
    expect((await screen.findByTestId('plan-text')).textContent).toBe('# Plan');
    fireEvent.click(screen.getByRole('button', { name: 'Approve the plan' }));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith('task-1', 'gate_1', { action: 'approve' }),
    );
  });

  it('refines a plan with the words typed, and sends nothing for an empty change', async () => {
    mockForm.mockResolvedValue({
      kind: 'plan',
      question: 'q',
      form: { title: 'split', plan: '# Plan' },
    });
    render(<PlanGate run={{ identifier: 'task-1' }} gateId="gate_1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for changes' }));
    expect(
      (screen.getByRole('button', { name: 'Send the changes' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(screen.getByLabelText('What should change in the plan?'), {
      target: { value: 'tests first' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send the changes' }));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith('task-1', 'gate_1', {
        action: 'refine',
        feedback: 'tests first',
      }),
    );
  });

  const FORM =
    '<form><fieldset><legend>Session store</legend><label><input type="radio" name="store" value="sqlite" checked> SQLite</label><label><input type="radio" name="store" value="redis"> Redis</label></fieldset><label>Days <input type="number" name="ttl" value="30" required></label></form>';

  it('answers a question with several options and a free-text answer', async () => {
    mockForm.mockResolvedValue({ kind: 'ask', question: 'q', form: { html: FORM } });
    render(<AskGate run={{ identifier: 'task-1' }} gateId="gate_2" />);
    await screen.findByTestId('ask-gate');
    fireEvent.change(screen.getByPlaceholderText('Your own answer'), {
      target: { value: 'DuckDB' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send the answers' }));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith('task-1', 'gate_2', {
        data: { store: 'DuckDB', ttl: 30 },
      }),
    );
  });

  it('picks an option, and does not send an answer that breaks the form', async () => {
    mockForm.mockResolvedValue({ kind: 'ask', question: 'q', form: { html: FORM } });
    render(<AskGate run={{ identifier: 'task-1' }} gateId="gate_2" />);
    await screen.findByTestId('ask-gate');
    fireEvent.click(screen.getByLabelText('Redis'));
    fireEvent.change(screen.getByLabelText('Days'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send the answers' }));
    expect(await screen.findByText('Answer this one.')).toBeTruthy();
    expect(mockAnswer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Days'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send the answers' }));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith('task-1', 'gate_2', {
        data: { store: 'redis', ttl: 7 },
      }),
    );
  });

  it('skips a question', async () => {
    mockForm.mockResolvedValue({ kind: 'ask', question: 'q', form: { html: FORM } });
    render(<AskGate run={{ identifier: 'task-1' }} gateId="gate_2" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Skip the question' }));
    await waitFor(() =>
      expect(mockAnswer).toHaveBeenCalledWith('task-1', 'gate_2', { cancel: true }),
    );
  });
});
