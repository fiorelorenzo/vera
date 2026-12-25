import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TenantAskError } from '~/hooks/useTenantAsks';
import type { GateAsk, GateChoice, TenantAsk } from '~/hooks/useTenantAsks';
import { useQuestionRows } from '../../Asks/questionRows';
import { SETTLED_LINGER_MS } from '../Row';
import RowList from '../RowList';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('../localize.fixture').localize,
}));

const merge = (over: Partial<GateAsk> = {}): GateAsk => ({
  id: 'gate-merge',
  kind: 'gate',
  status: 'pending',
  createdAt: '2026-10-01T09:00:00Z',
  question: 'Keep the chosen model',
  options: ['Merge', 'Do not merge', 'Ask for a correction'],
  profile: null,
  run: null,
  about: {
    v: 1,
    kind: 'merge',
    title: 'Keep the chosen model',
    summary: 'The model picked in Settings is saved the way a run reads it.',
    card: 'DEMO-7',
    facts: [
      { type: 'size', files: 3, additions: 120, deletions: 4 },
      { type: 'checks', passed: 5, failed: 0 },
    ],
    links: [{ type: 'change', url: 'https://github.com/acme/app/pull/7' }],
    answers: [
      { value: 'Merge', label: 'Merge', consequence: 'merged' },
      { value: 'Do not merge', label: 'Do not merge', consequence: 'left-open' },
      {
        value: 'Ask for a correction',
        label: 'Ask for a correction',
        consequence: 'new-round',
        text: { name: 'text', label: 'What should change?', required: true, maxLength: 2000 },
      },
    ],
  },
  ...over,
});

const choice: GateAsk = {
  ...merge({ id: 'gate-choice' }),
  options: [],
  about: {
    v: 1,
    kind: 'choice',
    title: 'Price page',
    summary: 'Which currency for Swiss clients?',
    facts: [{ type: 'run-stopped' }],
    links: [],
    answers: [],
  },
};

const answer = jest.fn<Promise<void>, [string, GateChoice]>();

function Harness({ asks, focusId }: { asks: TenantAsk[]; focusId?: string }) {
  const rows = useQuestionRows(asks, answer);
  return <RowList rows={rows} label="Questions" openBlocking focusId={focusId} />;
}

function Updating({ first }: { first: TenantAsk[] }) {
  const [asks, setAsks] = useState(first);
  return (
    <>
      <button
        type="button"
        aria-label="elsewhere"
        onClick={() => setAsks([merge({ status: 'answered' })])}
      />
      <Harness asks={asks} />
    </>
  );
}

const draw = (node: React.ReactNode) => render(<MemoryRouter>{node}</MemoryRouter>);
const line = (name: RegExp) => screen.getByRole('button', { name });
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  answer.mockReset();
  answer.mockResolvedValue(undefined);
});
afterEach(() => jest.useRealTimers());

it('says the question in one closed line and shows what it is about and its answers only once open', () => {
  draw(<Harness asks={[merge()]} />);

  const closed = line(/Merge: Keep the chosen model\?/);
  expect(closed.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Merge' })).toBeNull();

  fireEvent.click(closed);

  expect(closed.getAttribute('aria-expanded')).toBe('true');
  const body = screen.getByTestId('row-body');
  expect(body.textContent).toContain('saved the way a run reads it');
  expect(body.textContent).toContain('3 files, 120 lines added, 4 removed');
  expect(body.textContent).toContain('All passed');
  expect(within(body).getByRole('link', { name: 'See the change' }).getAttribute('href')).toBe(
    'https://github.com/acme/app/pull/7',
  );
  const yes = within(body).getByRole('button', { name: 'Merge' });
  expect(document.getElementById(yes.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
    'It goes into the main branch',
  );
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('sends the answer of the button pressed, says it, keeps the keyboard on the row and then folds it away', async () => {
  draw(<Harness asks={[merge()]} />);
  fireEvent.click(line(/Merge: Keep/));
  screen.getByRole('button', { name: 'Merge' }).focus();

  await press('Merge');

  expect(answer).toHaveBeenCalledWith('gate-merge', {
    action: 'accept',
    content: { answer: 'Merge' },
  });
  expect(screen.getByRole('status').textContent).toBe('Answered: Merge');
  expect(screen.queryByRole('button', { name: 'Do not merge' })).toBeNull();
  expect(document.activeElement).toBe(line(/Merge: Keep/));

  await act(async () => {
    jest.advanceTimersByTime(SETTLED_LINGER_MS);
  });
  /* The fold is its own few steps: a paint, then the end of the movement. */
  for (let step = 0; step < 4; step += 1) {
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
  }
  expect(screen.queryByTestId('row')).toBeNull();
});

it('opens the field for the answer that takes words, and never drops them on another button', async () => {
  draw(<Harness asks={[merge()]} />);
  fireEvent.click(line(/Merge: Keep/));

  await press('Ask for a correction');
  const field = screen.getByRole('textbox', { name: 'What should change?' });
  expect(document.activeElement).toBe(field);
  expect(answer).not.toHaveBeenCalled();

  await press('Ask for a correction');
  expect(screen.getByRole('alert').textContent).toBe('Write it in the field first.');

  fireEvent.change(field, { target: { value: 'Keep the old default' } });
  await press('Merge');
  expect(screen.getByRole('alert').textContent).toContain('only go with “Ask for a correction”');
  expect(answer).not.toHaveBeenCalled();

  await press('Ask for a correction');
  expect(answer).toHaveBeenCalledWith('gate-merge', {
    action: 'accept',
    content: { answer: 'Ask for a correction', text: 'Keep the old default' },
  });
});

it('says why a refused answer did not go and keeps the question open', async () => {
  answer.mockRejectedValue(new TenantAskError('invalid', 400, 'this answer takes no words'));
  draw(<Harness asks={[merge()]} />);
  fireEvent.click(line(/Merge: Keep/));

  await press('Merge');

  expect(screen.getByRole('alert').textContent).toBe(
    'That answer cannot be used. Pick one of the buttons or write something.',
  );
  expect(screen.getByRole('button', { name: 'Merge' })).toBeTruthy();
});

it('closes with Escape and gives the keyboard back to the line', () => {
  draw(<Harness asks={[merge()]} />);
  const closed = line(/Merge: Keep/);
  fireEvent.click(closed);
  const inside = screen.getByRole('button', { name: 'Merge' });
  inside.focus();

  fireEvent.keyDown(inside, { key: 'Escape' });

  expect(closed.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(closed);
});

it('puts a stopped run first and open, and answers a choice with no options with a line of text', async () => {
  draw(<Harness asks={[merge(), choice]} />);

  const [first, second] = screen.getAllByTestId('row');
  expect(first.getAttribute('data-row-id')).toBe('gate-choice');
  expect(second.getAttribute('data-row-id')).toBe('gate-merge');
  expect(line(/Which currency for Swiss clients\?/).getAttribute('aria-expanded')).toBe('true');
  expect(first.textContent).toContain('Stopped until you answer');

  fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
    target: { value: 'Swiss francs' },
  });
  await press('Send');

  expect(answer).toHaveBeenCalledWith('gate-choice', {
    action: 'accept',
    content: { answer: 'Swiss francs' },
  });
});

it('opens and focuses the question a notification asked for', () => {
  draw(<Harness asks={[merge()]} focusId="gate-merge" />);

  expect(line(/Merge: Keep/).getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(line(/Merge: Keep/));
});

it('says a question answered elsewhere was, and draws none that was already closed', () => {
  draw(<Updating first={[merge()]} />);
  fireEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
  expect(screen.getByRole('status').textContent).toBe('Already answered, on another device.');

  draw(<Harness asks={[merge({ id: 'gate-old', status: 'answered' })]} />);
  expect(screen.getAllByTestId('row')).toHaveLength(1);
});
