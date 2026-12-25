import { MemoryRouter } from 'react-router-dom';
import { SquareCheck } from 'lucide-react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { InitiativeRow } from '../types';
import { SWIPE_CLOSE_PX } from '../RowSheet';
import { SETTLED_LINGER_MS } from '../Row';
import RowList from '../RowList';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('../localize.fixture').localize,
}));

const run = jest.fn<Promise<void>, [unknown]>();

const row = (id: string, over: Partial<InitiativeRow> = {}): InitiativeRow => ({
  id,
  kind: 'question',
  icon: SquareCheck,
  voice: 'Vera Code',
  title: `Title ${id}`,
  summary: `All of ${id}`,
  state: 'waiting',
  facts: [],
  links: [],
  actions: [{ id: 'yes', label: 'Merge', run }],
  opens: 'here',
  ...over,
});

const worded = row('w', {
  actions: [
    { id: 'say', label: 'Send', text: { label: 'Words', required: true, maxLength: 99 }, run },
  ],
});

function draw(rows: InitiativeRow[], focusId?: string) {
  return render(
    <MemoryRouter>
      <RowList rows={rows} label="Waiting" grouped sheet limit={2} focusId={focusId} />
    </MemoryRouter>,
  );
}

const sheet = () => screen.queryByTestId('row-sheet');
const lineOf = (id: string) => screen.getByRole('button', { name: new RegExp(`Title ${id}`) });
const openRow = (id: string) => {
  lineOf(id).focus();
  fireEvent.click(lineOf(id));
};
const pass = async (ms: number) => {
  for (let step = 0; step < 4; step += 1) {
    await act(async () => {
      jest.advanceTimersByTime(ms / 4);
    });
  }
};
const press = async (name: string) => {
  await act(async () => {
    fireEvent.click(within(sheet() as HTMLElement).getByRole('button', { name }));
  });
};

beforeEach(() => {
  jest.useFakeTimers();
  run.mockReset();
  run.mockResolvedValue(undefined);
  window.history.replaceState(null, '');
});
afterEach(() => jest.useRealTimers());

it('draws a row as a line, and opens the whole of it in a sheet that takes the focus and gives it back', async () => {
  draw([row('a'), row('b')]);
  expect(screen.queryByText('All of a')).toBeNull();

  openRow('a');

  const open = sheet() as HTMLElement;
  expect(within(open).getByText('All of a')).toBeTruthy();
  expect(within(open).getByText('1 of 2')).toBeTruthy();
  expect(document.activeElement?.textContent).toBe('Title a');

  await press('Close');
  await pass(100);

  expect(sheet()).toBeNull();
  expect(document.activeElement).toBe(lineOf('a'));
});

it('says an answer for a moment, shows the next one, and closes after the last', async () => {
  draw([row('a'), row('b'), row('c')]);
  openRow('b');
  expect(within(sheet() as HTMLElement).getByText('2 of 3')).toBeTruthy();

  await press('Merge');
  expect(within(sheet() as HTMLElement).getByRole('status').textContent).toBe('Answered: Merge');

  await pass(SETTLED_LINGER_MS);
  expect(within(sheet() as HTMLElement).getByText('All of c')).toBeTruthy();

  await press('Merge');
  await pass(SETTLED_LINGER_MS);
  expect(within(sheet() as HTMLElement).getByText('All of a')).toBeTruthy();

  await press('Merge');
  await pass(SETTLED_LINGER_MS);
  expect(sheet()).toBeNull();
  expect(screen.queryAllByTestId('row')).toHaveLength(0);
});

it('goes to the next one, around to the first, behind the line for the rest too', async () => {
  draw([row('a'), row('b'), row('c')]);
  openRow('b');

  await press('Next');
  expect(within(sheet() as HTMLElement).getByText('All of c')).toBeTruthy();
  await press('Next');
  expect(within(sheet() as HTMLElement).getByText('All of a')).toBeTruthy();
});

it('folds the line of a row answered in a sheet that was closed before it moved on', async () => {
  draw([row('a'), row('b')]);
  openRow('a');
  await press('Merge');
  await press('Close');

  expect(screen.getAllByTestId('row')[0].textContent).toContain('Answered: Merge');
  await pass(SETTLED_LINGER_MS + 2000);
  expect(screen.getAllByTestId('row')).toHaveLength(1);
});

it.each([
  ['Escape', () => fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })],
  [
    'the back button',
    () => {
      window.history.replaceState(null, '');
      fireEvent.popState(window);
    },
  ],
  [
    'a swipe down',
    () => {
      const open = sheet() as HTMLElement;
      const start = { clientX: 0, clientY: 100 };
      fireEvent.touchStart(open, { touches: [start], changedTouches: [start] });
      fireEvent.touchEnd(open, { changedTouches: [{ clientX: 0, clientY: 101 + SWIPE_CLOSE_PX }] });
    },
  ],
])('closes by %s', async (_how, close) => {
  draw([row('a')]);
  openRow('a');
  expect(window.history.state).toMatchObject({ rowSheet: true });

  await act(async () => {
    close();
  });

  expect(sheet()).toBeNull();
});

it('keeps the words half typed on a row whose sheet was closed', async () => {
  draw([worded]);
  openRow('w');
  fireEvent.change(screen.getByRole('textbox', { name: 'Words' }), {
    target: { value: 'Half a sen' },
  });
  await press('Close');
  await pass(100);

  openRow('w');

  expect((screen.getByRole('textbox', { name: 'Words' }) as HTMLTextAreaElement).value).toBe(
    'Half a sen',
  );
});

it('opens the sheet on the question a notification asked for, one behind the limit too', () => {
  draw([row('a'), row('b'), row('c')], 'c');

  expect(within(sheet() as HTMLElement).getByText('All of c')).toBeTruthy();
});
