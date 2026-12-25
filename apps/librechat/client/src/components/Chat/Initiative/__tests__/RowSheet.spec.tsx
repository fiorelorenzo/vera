import { BrowserRouter, MemoryRouter } from 'react-router-dom';
import { SquareCheck } from 'lucide-react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { InitiativeRow } from '../types';
import { SWIPE_CLOSE_PX } from '../RowSheet';
import { ARRIVAL_HOLD_MS, SETTLED_LINGER_MS } from '../Row';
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

  await pass(ARRIVAL_HOLD_MS);
  await press('Merge');
  await pass(SETTLED_LINGER_MS);
  expect(within(sheet() as HTMLElement).getByText('All of a')).toBeTruthy();

  await pass(ARRIVAL_HOLD_MS);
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

const list = (rows: InitiativeRow[], phone = true) => (
  <MemoryRouter>
    <RowList rows={rows} label="Waiting" grouped sheet={phone} limit={phone ? 2 : undefined} />
  </MemoryRouter>
);
const inSheet = () => within(sheet() as HTMLElement);

it('closes for a press that leaves for an address, which takes the history entry of the sheet', async () => {
  const there = row('a', {
    actions: [{ id: 'open', label: 'Open in chat', to: '/c/new?spec=v&matter=a', run: jest.fn() }],
  });
  render(
    <BrowserRouter>
      <RowList rows={[there]} label="Waiting" grouped sheet limit={2} />
    </BrowserRouter>,
  );
  openRow('a');
  const length = window.history.length;

  await act(async () => {
    fireEvent.click(inSheet().getByRole('link', { name: 'Open in chat' }));
  });

  expect(sheet()).toBeNull();
  expect(window.location.search).toBe('?spec=v&matter=a');
  expect(window.history.length).toBe(length);
  expect(window.history.state?.rowSheet).toBeUndefined();
});

it('stays on a row behind the line for the rest when its source drops it', async () => {
  const rows = [row('a'), row('b'), row('c')];
  const view = render(list(rows));
  openRow('a');
  await press('Next');
  await press('Next');

  view.rerender(list(rows.slice(0, 2)));

  expect(inSheet().getByText('All of c')).toBeTruthy();
  expect(inSheet().getByRole('status').textContent).toBe('No longer waiting.');
});

it('keeps an answer on its way by row: no second one goes, and a refusal is said on the line and in the sheet', async () => {
  let refuse: (error: Error) => void = () => {};
  run.mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        refuse = reject;
      }),
  );
  draw([row('s-a'), row('s-b')]);
  openRow('s-a');
  await press('Merge');
  await press('Close');
  expect(lineOf('s-a').textContent).toContain('Sending');

  openRow('s-a');
  await press('Merge');
  expect(run).toHaveBeenCalledTimes(1);
  await press('Next');

  await act(async () => {
    refuse(new Error('The service is away.'));
  });
  await press('Close');
  expect(lineOf('s-a').textContent).toContain('The service is away.');
  openRow('s-a');
  expect(inSheet().getByRole('alert').textContent).toBe('The service is away.');
});

it('closes the sheet for good when the window grows wide, and keeps the words typed last', async () => {
  const wide = row('wide', { actions: worded.actions });
  const view = render(list([wide]));
  openRow('wide');
  fireEvent.change(screen.getByRole('textbox', { name: 'Words' }), {
    target: { value: 'Typed on the phone' },
  });

  view.rerender(list([wide], false));

  expect(sheet()).toBeNull();
  await pass(100);
  expect(window.history.state?.rowSheet).toBeUndefined();
  fireEvent.click(lineOf('wide'));
  expect((screen.getByRole('textbox', { name: 'Words' }) as HTMLTextAreaElement).value).toBe(
    'Typed on the phone',
  );
  view.rerender(list([wide]));
  expect(sheet()).toBeNull();
});

it('gives the new title the focus on Next', async () => {
  draw([row('a'), row('b')]);
  openRow('a');
  const next = inSheet().getByRole('button', { name: 'Next' });
  next.focus();

  await press('Next');

  expect(document.activeElement?.textContent).toBe('Title b');
});

it('stays on a row that ended elsewhere', async () => {
  const rows = [row('e-a'), row('e-b')];
  const view = render(list(rows));
  openRow('e-a');

  view.rerender(list([{ ...rows[0], closed: 'Already answered.' }, rows[1]]));
  await pass(SETTLED_LINGER_MS * 2);

  expect(inSheet().getByText('All of e-a')).toBeTruthy();
  expect(inSheet().getByRole('status').textContent).toBe('Already answered.');
});

it('takes no press for a moment on a row that took the sheet by itself', async () => {
  draw([row('h-a'), row('h-b')]);
  openRow('h-a');
  await press('Merge');
  await pass(SETTLED_LINGER_MS);
  expect(inSheet().getByText('All of h-b')).toBeTruthy();

  await press('Merge');
  expect(run).toHaveBeenCalledTimes(1);

  await pass(ARRIVAL_HOLD_MS);
  await press('Merge');
  expect(run).toHaveBeenCalledTimes(2);
});
