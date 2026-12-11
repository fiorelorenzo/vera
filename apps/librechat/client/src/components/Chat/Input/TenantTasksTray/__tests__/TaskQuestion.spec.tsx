import React from 'react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { RecoilRoot } from 'recoil';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { TenantRun } from '~/hooks/useTenantRuns';
import { TenantRunActionError } from '~/hooks/useTenantRuns';
import TaskQuestion from '../TaskQuestion';

const mockAnswer = jest.fn();
const mockResolveGate = jest.fn();
const mockGateScreenProfile = jest.fn();

jest.mock('~/hooks', () => {
  // The real English strings, interpolated the way i18next does, so an assertion reads like the screen.
  const en = jest.requireActual('~/locales/en/translation.json') as Record<string, string>;
  return {
    useLocalize: () => (key: string, options?: Record<string, string>) =>
      (en[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_match, name: string) => options?.[name] ?? ''),
  };
});
jest.mock('~/hooks/useTenantRuns', () => ({
  ...jest.requireActual('~/hooks/useTenantRuns'),
  useTenantRunActions: () => ({
    answer: mockAnswer,
    resolveGate: mockResolveGate,
    gateScreenProfile: mockGateScreenProfile,
  }),
}));

const run = (overrides: Partial<TenantRun> & { identifier: string }): TenantRun => ({
  kind: 'task',
  repo: 'seaview',
  subject: null,
  status: 'running',
  waitingOn: null,
  report: null,
  conversationId: null,
  startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
  endedAt: null,
  exitCode: null,
  branch: null,
  usage: null,
  liveUsage: null,
  seen: false,
  ...overrides,
});

const questionRun = (overrides: Partial<TenantRun['waitingOn'] & object> = {}) =>
  run({
    identifier: 'LOR-1',
    subject: 'Fatture Twilio e Alibaba',
    status: 'waiting',
    waitingOn: {
      question: 'Which month?',
      options: ['September', 'October'],
      askedAt: new Date().toISOString(),
      kind: 'question',
      questionId: 'q1',
      gate: null,
      ...overrides,
    },
  });

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

const tree = (task: TenantRun) => (
  <RecoilRoot>
    <MemoryRouter initialEntries={['/c/abc']}>
      <TaskQuestion run={task} />
      <Where />
    </MemoryRouter>
  </RecoilRoot>
);

const open = (task: TenantRun) => {
  const user = userEvent.setup();
  const view = render(tree(task));
  return { user, ...view };
};

beforeEach(() => {
  mockAnswer.mockReset().mockResolvedValue(undefined);
  mockResolveGate.mockReset().mockResolvedValue(undefined);
  mockGateScreenProfile.mockReset().mockResolvedValue('outpost');
});

describe('answering', () => {
  it('sends the position of the option he taps, never its text', async () => {
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'October' }));
    expect(mockAnswer).toHaveBeenCalledWith('LOR-1', { questionId: 'q1', optionIndex: 1 });
  });

  it('offers a free-text reply only when the question has no options', async () => {
    const { user } = open(questionRun({ options: null }));
    const send = screen.getByRole('button', { name: 'Send answer' });
    expect(send).toBeDisabled();
    await user.type(screen.getByRole('textbox', { name: 'Your answer' }), '  ottobre ');
    await user.click(send);
    expect(mockAnswer).toHaveBeenCalledWith('LOR-1', { questionId: 'q1', answer: 'ottobre' });
  });

  it('does not offer a free-text reply beside options', () => {
    open(questionRun());
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('resolves a gate by option position when the head may', async () => {
    const { user } = open(
      questionRun({
        kind: 'gate',
        questionId: null,
        options: null,
        gate: { id: 'g1', kind: 'gate', options: ['Sì, procedi', 'No'], headResolvable: true },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'No' }));
    expect(mockResolveGate).toHaveBeenCalledWith('LOR-1', 'g1', 1);
    expect(mockAnswer).not.toHaveBeenCalled();
  });

  it('draws a recognised yes as the green submit and a recognised no as an outlined red', () => {
    open(
      questionRun({
        kind: 'gate',
        questionId: null,
        options: null,
        gate: {
          id: 'g1',
          kind: 'gate',
          options: ['Sì, procedi', 'Aspetta', 'No'],
          headResolvable: true,
        },
      }),
    );
    expect(screen.getByRole('button', { name: 'Sì, procedi' })).toHaveClass('bg-surface-submit');
    expect(screen.getByRole('button', { name: 'Aspetta' })).not.toHaveClass('bg-surface-submit');
    expect(screen.getByRole('button', { name: 'Aspetta' })).not.toHaveClass(
      'text-text-destructive',
    );
    expect(screen.getByRole('button', { name: 'No' })).toHaveClass('text-text-destructive');
  });

  it('offers no button for a gate the head may not resolve', () => {
    open(
      questionRun({
        kind: 'gate',
        questionId: null,
        options: null,
        gate: { id: 'g1', kind: 'gate', options: ['Yes', 'No'], headResolvable: false },
      }),
    );
    const band = screen.getByTestId('tenant-task-question');
    expect(within(band).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByTestId('tenant-task-not-here')).toBeInTheDocument();
  });

  it("opens the browser panel on the handoff's profile in control mode, and finishes it with the handoff's own option (LOR-674)", async () => {
    const { user } = open(
      questionRun({
        kind: 'handoff',
        questionId: null,
        options: null,
        gate: { id: 'h1', kind: 'handoff', options: ['Ho fatto'], headResolvable: true },
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Open the screen' }));
    expect(mockGateScreenProfile).toHaveBeenCalledWith('LOR-1', 'h1');
    await waitFor(() =>
      expect(screen.getByTestId('where')).toHaveTextContent('/c/abc?browser=outpost&control=1'),
    );
    // Opening the screen leaves the question as it was: no settling, the option is still usable.
    expect(screen.getByRole('button', { name: 'Ho fatto' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Ho fatto' }));
    expect(mockResolveGate).toHaveBeenCalledWith('LOR-1', 'h1', 0);
  });

  it('offers nothing for a password request: it is typed in its own card', () => {
    open(
      questionRun({
        kind: 'password',
        questionId: null,
        options: null,
        gate: { id: 'p1', kind: 'password', options: null, headResolvable: false },
      }),
    );
    const band = screen.getByTestId('tenant-task-question');
    expect(within(band).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByTestId('tenant-task-not-here')).toBeInTheDocument();
    expect(mockGateScreenProfile).not.toHaveBeenCalled();
  });

  it('says why an answer was refused and leaves the buttons usable', async () => {
    mockAnswer.mockRejectedValueOnce(new TenantRunActionError('answered', 409, 'already answered'));
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'September' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That request is no longer open.');
    expect(screen.getByRole('button', { name: 'September' })).toBeEnabled();
  });

  it('draws a refused answer in the error colour with its triangle, like every other error in the head, not in the warning colour', async () => {
    mockAnswer.mockRejectedValueOnce(new TenantRunActionError('unreachable', 0, 'no route'));
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'September' }));
    const alert = await screen.findByRole('alert');
    expect(alert.className).toContain('text-status-error');
    expect(alert.className).not.toMatch(/warning/);
    expect(alert.querySelector('svg')).not.toBeNull();
  });

  it('says the server is unreachable in its own words', async () => {
    mockAnswer.mockRejectedValueOnce(new TenantRunActionError('unreachable', 0, 'no route'));
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'September' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the server");
  });

  it('disables the buttons while an answer is on its way and until the list has caught up', async () => {
    let settle: () => void = () => undefined;
    mockAnswer.mockReturnValueOnce(new Promise<void>((resolve) => (settle = resolve)));
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'September' }));
    expect(screen.getByRole('button', { name: 'October' })).toBeDisabled();
    await act(async () => settle());
    expect(screen.getByRole('button', { name: 'October' })).toBeDisabled();
    expect(mockAnswer).toHaveBeenCalledTimes(1);
  });

  it('keeps the buttons off after an answer landed, until the list has caught up', async () => {
    const { user } = open(questionRun());
    await user.click(screen.getByRole('button', { name: 'September' }));
    await waitFor(() => expect(mockAnswer).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'October' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'September' })).toBeDisabled();
  });

  it('starts the next question of the same run with an empty reply and no old error', async () => {
    mockAnswer.mockRejectedValueOnce(new TenantRunActionError('answered', 409, 'already'));
    const { user, rerender } = open(questionRun({ options: null }));
    await user.type(screen.getByRole('textbox', { name: 'Your answer' }), 'first');
    await user.click(screen.getByRole('button', { name: 'Send answer' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    rerender(tree(questionRun({ options: null, questionId: 'q2', question: 'And the day?' })));
    expect(await screen.findByText('And the day?')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says the head cannot answer a resolvable gate that has no option to offer', () => {
    open(
      questionRun({
        kind: 'gate',
        questionId: null,
        options: null,
        gate: { id: 'g1', kind: 'gate', options: [], headResolvable: true },
      }),
    );
    expect(screen.getByTestId('tenant-task-not-here')).toBeInTheDocument();
  });
});
