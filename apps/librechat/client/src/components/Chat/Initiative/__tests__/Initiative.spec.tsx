import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import { SquareCheck } from 'lucide-react';
import type { InitiativeRow, InitiativeState } from '../types';
import Initiative from '../Initiative';

jest.mock('~/hooks', () => ({
  useLocalize: () => jest.requireActual('../localize.fixture').localize,
}));
let mockPhone = false;
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => mockPhone,
}));
let mockRows: InitiativeRow[] = [];
jest.mock('~/data-provider/Initiative/rows', () => ({ useInitiativeRows: () => mockRows }));

const row = (id: string, state: InitiativeState = 'waiting'): InitiativeRow => ({
  id,
  kind: state === 'done' ? 'filed' : 'question',
  icon: SquareCheck,
  title: `Title ${id}`,
  state,
  facts: [],
  links: [],
  actions: [],
  opens: 'here',
});

const draw = () =>
  render(
    <RecoilRoot>
      <Initiative fallback={<p data-testid="suggestions" />} />
    </RecoilRoot>,
  );
const titles = () => screen.queryAllByTestId('row').map((node) => node.getAttribute('data-row-id'));

beforeEach(() => {
  mockPhone = false;
  mockRows = [];
});

it('leaves the suggestions as they are while there is no row', () => {
  draw();
  expect(screen.getByTestId('suggestions')).toBeTruthy();
  expect(screen.queryByTestId('row-list')).toBeNull();
});

it('takes the place of the suggestions when something waits, what stops first and open', () => {
  mockRows = [row('a'), row('filed', 'done'), row('b', 'blocking')];
  draw();

  expect(screen.queryByTestId('suggestions')).toBeNull();
  expect(titles()).toEqual(['b', 'a', 'filed']);
  expect(screen.getByRole('button', { name: /Title b/ }).getAttribute('aria-expanded')).toBe(
    'true',
  );
  expect(screen.getByRole('button', { name: /Title a/ }).getAttribute('aria-expanded')).toBe(
    'false',
  );
});

it('keeps the suggestions under a line that only reports', () => {
  mockRows = [row('filed', 'done')];
  draw();

  expect(screen.getByTestId('suggestions')).toBeTruthy();
  expect(titles()).toEqual(['filed']);
});

it('shows two rows of each group on a phone and the rest behind one line', () => {
  mockPhone = true;
  mockRows = [
    row('a'),
    row('b'),
    row('c'),
    { ...row('m'), kind: 'matter' },
    { ...row('n'), kind: 'matter' },
    { ...row('o'), kind: 'matter' },
    row('filed', 'done'),
  ];
  draw();

  expect(titles()).toEqual(['a', 'b', 'm', 'n', 'filed']);
  expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
    'Waiting for you3',
    'Found for you3',
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Show all (6)' }));
  expect(titles()).toEqual(['a', 'b', 'c', 'm', 'n', 'o', 'filed']);
});

it('draws no group that has nothing', () => {
  mockRows = [{ ...row('m'), kind: 'matter' }];
  draw();

  expect(screen.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
    'Found for you1',
  ]);
});

it('says how many wait when the number grows, and nothing when it shrinks or only reports', () => {
  mockRows = [row('a'), row('filed', 'done')];
  const view = draw();
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('1 question is waiting for you');

  const show = (rows: InitiativeRow[]) => {
    mockRows = rows;
    view.rerender(
      <RecoilRoot>
        <Initiative fallback={<p data-testid="suggestions" />} />
      </RecoilRoot>,
    );
  };
  show([row('a'), row('b')]);
  expect(status.textContent).toBe('2 questions are waiting for you');
  show([row('a'), { ...row('b'), closed: 'Answered' }]);
  expect(status.textContent).toBe('');
});
