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

function Harness({
  asks,
  focusId,
  limit,
}: {
  asks: TenantAsk[];
  focusId?: string;
  limit?: number;
}) {
  const rows = useQuestionRows(asks, answer);
  return <RowList rows={rows} label="Questions" openBlocking focusId={focusId} limit={limit} />;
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

/** Past the linger of an ended row and the few steps of its fold: a paint, then the end of the movement. */
const wait = async () => {
  await act(async () => {
    jest.advanceTimersByTime(SETTLED_LINGER_MS);
  });
  for (let step = 0; step < 4; step += 1) {
    await act(async () => {
      jest.advanceTimersByTime(500);
    });
  }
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

it('sends the answer of the button pressed, says it, and folds the row only once the keyboard has left it', async () => {
  draw(<Harness asks={[merge()]} />);
  fireEvent.click(line(/Merge: Keep/));
  screen.getByRole('button', { name: 'Merge' }).focus();
  fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' });

  await press('Merge');

  expect(answer).toHaveBeenCalledWith('gate-merge', {
    action: 'accept',
    content: { answer: 'Merge' },
  });
  expect(screen.getByText('Answered: Merge')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Do not merge' })).toBeNull();
  expect(document.activeElement).toBe(line(/Merge: Keep/));

  await wait();
  expect(screen.getByTestId('row')).toBeTruthy();

  act(() => line(/Merge: Keep/).blur());
  await wait();
  expect(screen.queryByTestId('row')).toBeNull();
});

const rowIds = () => screen.queryAllByTestId('row').map((row) => row.getAttribute('data-row-id'));
const pass = async (ms: number) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
};
/** A tap: the finger goes down, the control takes the focus, the finger lifts. */
const answerByTouch = async (row: HTMLElement) => {
  const line = within(row).getByRole('button', { name: /Merge: Keep/ });
  if (line.getAttribute('aria-expanded') !== 'true') {
    fireEvent.click(line);
  }
  const yes = within(row).getByRole('button', { name: 'Merge' });
  fireEvent.pointerDown(yes);
  yes.focus();
  fireEvent.pointerUp(yes);
  await act(async () => {
    fireEvent.click(yes);
  });
};

it('says what was answered by touch for two seconds, folds with nothing else touched, and hands the focus to the next row', async () => {
  draw(
    <Harness asks={[merge({ id: 't-a' }), merge({ id: 't-b' }), merge({ id: 't-c' })]} limit={2} />,
  );
  await answerByTouch(screen.getAllByTestId('row')[0]);

  await pass(SETTLED_LINGER_MS - 100);
  expect(screen.getByText('Answered: Merge')).toBeTruthy();
  expect(rowIds()).toEqual(['t-a', 't-b']);

  await wait();
  /* The next one took the free place under the limit. */
  expect(rowIds()).toEqual(['t-b', 't-c']);
  expect(document.activeElement).toBe(
    within(screen.getAllByTestId('row')[0]).getByRole('button', { name: /Merge: Keep/ }),
  );
});

it('folds no row while another is pressed, and then one at a time', async () => {
  draw(<Harness asks={[merge({ id: 'p-a' }), merge({ id: 'p-b' }), merge({ id: 'p-c' })]} />);
  const [a, b, c] = screen.getAllByTestId('row');
  await answerByTouch(a);
  await answerByTouch(b);

  fireEvent.pointerDown(c);
  await wait();
  expect(rowIds()).toEqual(['p-a', 'p-b', 'p-c']);

  fireEvent.pointerUp(c);
  const folding = () =>
    screen.getAllByTestId('row-reveal').filter((node) => node.getAttribute('data-open') !== 'true');
  await pass(50);
  await pass(50);
  expect(folding()).toHaveLength(1);
  await wait();
  await wait();
  expect(rowIds()).toEqual(['p-c']);
});

it('keeps the words of a correction when the list that held the row is gone', async () => {
  const first = draw(<Harness asks={[merge({ id: 'gate-kept' })]} />);
  fireEvent.click(line(/Merge: Keep/));
  await press('Ask for a correction');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Rename it first' } });
  first.unmount();

  draw(<Harness asks={[merge({ id: 'gate-kept' })]} />);
  fireEvent.click(line(/Merge: Keep/));

  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Rename it first');
});

it('moves and opens nothing by itself: what arrives comes last and closed, also after an answer', async () => {
  const stopped = { ...choice, id: 'gate-later' };
  const seen = merge({ id: 'gate-first' });
  const view = draw(<Harness asks={[seen]} />);
  expect(line(/Merge: Keep/).getAttribute('aria-expanded')).toBe('false');

  view.rerender(
    <MemoryRouter>
      <Harness asks={[seen, stopped]} />
    </MemoryRouter>,
  );

  const order = () => screen.getAllByTestId('row').map((row) => row.getAttribute('data-row-id'));
  expect(order()).toEqual(['gate-first', 'gate-later']);
  expect(line(/Which currency/).getAttribute('aria-expanded')).toBe('false');

  fireEvent.click(line(/Merge: Keep/));
  await press('Merge');
  act(() => line(/Merge: Keep/).blur());
  await wait();

  expect(order()).toEqual(['gate-later']);
  expect(line(/Which currency/).getAttribute('aria-expanded')).toBe('false');
});

it('hides no row it has shown, however many arrive', () => {
  const asks = ['a', 'b'].map((id) => merge({ id }));
  const view = draw(<Harness asks={asks} limit={2} />);

  view.rerender(
    <MemoryRouter>
      <Harness asks={[{ ...choice, id: 'urgent' }, ...asks]} limit={2} />
    </MemoryRouter>,
  );

  expect(screen.getAllByTestId('row').map((row) => row.getAttribute('data-row-id'))).toEqual([
    'a',
    'b',
  ]);
  /* What waits behind the line stops a run, and the line says so. */
  expect(screen.getByRole('button', { name: '1 more question, a job is stopped' })).toBeTruthy();
});

it('says a question whose run stopped is no longer needed', () => {
  const view = draw(<Harness asks={[merge({ id: 'gate-stopped' })]} />);

  view.rerender(
    <MemoryRouter>
      <Harness asks={[merge({ id: 'gate-stopped', status: 'cancelled' })]} />
    </MemoryRouter>,
  );

  expect(screen.getByText('It is no longer needed.')).toBeTruthy();
});

it('keeps a question its list let go, saying so, for a moment', async () => {
  const view = draw(<Harness asks={[merge({ id: 'gate-let-go' })]} />);

  view.rerender(
    <MemoryRouter>
      <Harness asks={[]} />
    </MemoryRouter>,
  );

  expect(screen.getByText('No longer waiting.')).toBeTruthy();
  await wait();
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
  expect(screen.getByText('Already answered, on another device.')).toBeTruthy();

  draw(<Harness asks={[merge({ id: 'gate-old', status: 'answered' })]} />);
  expect(screen.getAllByTestId('row')).toHaveLength(1);
});

it('keeps an answered row under the keyboard while another is answered by it elsewhere, and folds it once the focus moves on', async () => {
  draw(<Harness asks={[merge({ id: 'gate-a' }), merge({ id: 'gate-b' })]} />);
  const [a, b] = screen.getAllByRole('button', { name: /Merge: Keep/ });
  fireEvent.click(a);
  a.focus();
  fireEvent.keyDown(a, { key: 'Enter' });
  await press('Merge');
  await wait();
  expect(rowIds()).toEqual(['gate-a', 'gate-b']);

  fireEvent.keyDown(a, { key: 'Tab' });
  act(() => b.focus());
  await wait();
  expect(rowIds()).toEqual(['gate-b']);
  expect(document.activeElement).toBe(b);
});

it('draws again an id that left, folded away and came back', async () => {
  const back = merge({ id: 'gate-back' });
  const view = draw(<Harness asks={[back]} />);
  const show = (asks: TenantAsk[]) =>
    view.rerender(
      <MemoryRouter>
        <Harness asks={asks} />
      </MemoryRouter>,
    );

  show([]);
  await wait();
  expect(screen.queryByTestId('row')).toBeNull();

  show([back]);

  expect(screen.getByTestId('row').getAttribute('data-row-id')).toBe('gate-back');
  expect(screen.queryByText('No longer waiting.')).toBeNull();
});

it.each([
  ['answered elsewhere', [merge({ id: 'c', status: 'answered' })]],
  ['withdrawn', [merge({ id: 'c', status: 'cancelled' })]],
  ['gone from its source', []],
])('drops at once a row never drawn that was %s, and the count with it', (_how, ended) => {
  const seen = [merge({ id: 'a' }), merge({ id: 'b' })];
  const view = draw(<Harness asks={[...seen, merge({ id: 'c' })]} limit={2} />);
  expect(screen.getByRole('button', { name: '1 more question' })).toBeTruthy();

  view.rerender(
    <MemoryRouter>
      <Harness asks={[...seen, ...ended]} limit={2} />
    </MemoryRouter>,
  );

  expect(screen.queryByRole('button', { name: /more question/ })).toBeNull();
  expect(screen.getAllByTestId('row')).toHaveLength(2);
});

it('says why a question is asked again: in few words on the closed line, first in the open row', () => {
  const about = merge().about!;
  const again = merge({
    id: 'gate-again',
    about: {
      ...about,
      facts: [{ type: 'again', code: 'conflict', base: 'main', yes: true }, ...about.facts],
    },
  });
  draw(<Harness asks={[again]} />);

  expect(screen.getByTestId('row').textContent).toContain('again: conflict solved');
  fireEvent.click(line(/Merge: Keep/));

  expect(screen.getByTestId('row-body').textContent).toMatch(
    /^You had already said yes\. Since then: a conflict with main was solved\. The model picked/,
  );
});
